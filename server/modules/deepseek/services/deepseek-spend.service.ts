import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { sessionsDb } from '@/modules/database/index.js';
import { getPanelTimeZone } from '@/shared/utils.js';

/**
 * What DeepSeek turns cost, read from Claude Code's own transcripts: every assistant row of a
 * `deepseek-*` model carries its token usage, priced here at DeepSeek's list prices (USD per
 * 1M tokens, December 2026; peak hours cost double). An estimate — the bill on
 * platform.deepseek.com is the truth — but the same tokens, so it lands within cents.
 *
 * The transcripts of a month run to hundreds of megabytes, so each file is read once and
 * afterwards only from where it stopped (they are append-only); the totals live in memory.
 */

type Prices = { hit: number; miss: number; output: number };

// Off-peak prices; the peak ones are twice these (api-docs.deepseek.com, «Models & Pricing»).
const OFF_PEAK_PRICES: Record<string, Prices> = {
  'deepseek-flash': { hit: 0.003, miss: 0.15, output: 0.6 },
  'deepseek-v4-pro': { hit: 0.022, miss: 0.66, output: 1.98 },
};
// A model the table does not know yet is priced as the dearer one, so a total never reads low.
const UNKNOWN_MODEL_PRICES = OFF_PEAK_PRICES['deepseek-v4-pro'];

type Usage = {
  input_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  output_tokens?: number;
};

/** Peak: 01:00–04:00 and 06:00–10:00 UTC, Monday to Friday (Chinese holidays are not tracked). */
export function isDeepSeekPeak(at: Date): boolean {
  const day = at.getUTCDay();
  if (day === 0 || day === 6) return false;
  const hour = at.getUTCHours();
  return (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10);
}

/** The cost of one reply in USD: cached input at the hit price, the rest of the input at the miss price. */
export function costOfDeepSeekUsage(model: string, usage: Usage, at: Date): number {
  const id = model.replace(/\[[^\]]*\]$/, '').toLowerCase();
  const prices = OFF_PEAK_PRICES[id] ?? UNKNOWN_MODEL_PRICES;
  const factor = isDeepSeekPeak(at) ? 2 : 1;
  const miss = (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
  const hit = usage.cache_read_input_tokens ?? 0;
  const output = usage.output_tokens ?? 0;
  return ((miss * prices.miss) + (hit * prices.hit) + (output * prices.output)) * factor / 1_000_000;
}

/** One transcript's DeepSeek replies so far: the cost of each (by message id) and the day it fell on. */
type FileTally = {
  size: number;
  /** Bytes read so far; a line cut at the end is read again next time. */
  offset: number;
  replies: Map<string, { day: string; cost: number }>;
};

type SpendDependencies = {
  projectsDir(): string;
  timeZone(): string;
  now(): Date;
  jsonlPathOfSession(sessionId: string): string | null;
};

const MODEL_MARK = '"model":"deepseek-';
const MODEL_MARK_BYTES = Buffer.from(MODEL_MARK);
const NEWLINE = 0x0a;
const DAY_MS = 24 * 60 * 60_000;

/** Creates the service; tests point it at a temporary projects folder. */
export function createDeepSeekSpendService(dependencies: SpendDependencies) {
  const tallies = new Map<string, FileTally>();
  // One refresh at a time: two screens asking at once share it.
  let refreshing: Promise<void> | null = null;

  const dayOf = (at: Date): string => new Intl.DateTimeFormat('en-CA', {
    timeZone: dependencies.timeZone(), year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(at);

  /** Every transcript under the projects folder, subagents' included. */
  const listTranscripts = async (dir: string, found: string[] = []): Promise<string[]> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return found;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await listTranscripts(full, found);
      else if (entry.name.endsWith('.jsonl')) found.push(full);
    }
    return found;
  };

  const readLine = (line: string, tally: FileTally): void => {
    if (!line.includes(MODEL_MARK)) return;
    try {
      const row = JSON.parse(line) as { type?: string; timestamp?: string; message?: { id?: string; model?: string; usage?: Usage } };
      const message = row.message;
      if (row.type !== 'assistant' || !message?.usage || !message.model?.startsWith('deepseek-')) return;
      const at = new Date(row.timestamp ?? Date.now());
      // A streamed reply is written several times with the same id; the last usage is the reply's.
      tally.replies.set(message.id ?? `${row.timestamp}`, { day: dayOf(at), cost: costOfDeepSeekUsage(message.model, message.usage, at) });
    } catch {
      // A line the CLI was still writing: read again with the next refresh.
    }
  };

  /**
   * Reads what was appended to `file` since the last time. The bytes are searched for the
   * model mark and only the lines holding it are decoded and parsed: almost every line of a
   * transcript is someone else's (Claude's replies, tool output), and decoding hundreds of
   * megabytes took a minute where the byte search takes seconds.
   */
  const readNewPart = (file: string, size: number, tally: FileTally): Promise<void> => new Promise((resolve) => {
    let carry: Buffer = Buffer.alloc(0);
    // File position of carry[0].
    let carryAt = tally.offset;
    const stream = createReadStream(file, { start: tally.offset, end: size - 1 });
    stream.on('data', (chunk: string | Buffer) => {
      const data: Buffer = carry.length ? Buffer.concat([carry, chunk as Buffer]) : chunk as Buffer;
      // Only whole lines now; the tail waits for the next chunk (or the next refresh).
      const lastNewline = data.lastIndexOf(NEWLINE);
      if (lastNewline < 0) {
        carry = data;
        return;
      }
      let from = 0;
      for (;;) {
        const mark = data.indexOf(MODEL_MARK_BYTES, from);
        if (mark < 0 || mark > lastNewline) break;
        const lineStart = data.lastIndexOf(NEWLINE, mark) + 1;
        const lineEnd = data.indexOf(NEWLINE, mark);
        readLine(data.toString('utf8', lineStart, lineEnd), tally);
        from = lineEnd + 1;
      }
      carry = data.subarray(lastNewline + 1);
      carryAt += lastNewline + 1;
    });
    stream.on('error', () => resolve());
    stream.on('end', () => {
      tally.offset = carryAt;
      tally.size = size;
      resolve();
    });
  });

  /**
   * Catches up with every transcript written this month (older ones hold no spend of this
   * month or day), and with `alwaysRead` — the open dialog's files, whatever their age.
   */
  const refresh = async (alwaysRead: (file: string) => boolean): Promise<void> => {
    const files = await listTranscripts(dependencies.projectsDir());
    const monthStart = new Date(`${dayOf(dependencies.now()).slice(0, 7)}-01T00:00:00Z`).getTime() - DAY_MS;
    for (const file of files) {
      let size: number;
      try {
        const info = await stat(file);
        if (info.mtimeMs < monthStart && !tallies.has(file) && !alwaysRead(file)) continue;
        size = info.size;
      } catch {
        continue;
      }
      let tally = tallies.get(file);
      // A file that shrank was rewritten (a moved session): count it again from the start.
      if (!tally || size < tally.size) {
        tally = { size: 0, offset: 0, replies: new Map() };
        tallies.set(file, tally);
      }
      if (size > tally.offset) await readNewPart(file, size, tally);
    }
  };

  const ensureFresh = async (alwaysRead: (file: string) => boolean = () => false): Promise<void> => {
    // A refresh already running may have skipped this dialog's old files: wait, then catch up.
    if (refreshing) await refreshing;
    refreshing = refresh(alwaysRead).finally(() => {
      refreshing = null;
    });
    await refreshing;
  };

  const sumWhere = (keep: (file: string, day: string) => boolean): number => {
    let total = 0;
    for (const [file, tally] of tallies) {
      for (const reply of tally.replies.values()) {
        if (keep(file, reply.day)) total += reply.cost;
      }
    }
    return total;
  };

  return {
    /**
     * USD spent on DeepSeek: in one dialog (its transcript and its subagents'), today and this
     * month in the panel's time zone. `session` is null without a dialog or a transcript.
     */
    async getSpend(sessionId: string | null): Promise<{ session: number | null; today: number; month: number }> {
      const jsonl = sessionId ? dependencies.jsonlPathOfSession(sessionId) : null;
      // The dialog's subagents write under `<project>/<session id>/subagents/`.
      const subagentsDir = jsonl ? `${jsonl.replace(/\.jsonl$/, '')}${path.sep}` : null;
      const ofDialog = (file: string) => Boolean(jsonl) && (file === jsonl || (subagentsDir !== null && file.startsWith(subagentsDir)));
      await ensureFresh(ofDialog);
      const today = dayOf(dependencies.now());
      const month = today.slice(0, 7);
      return {
        session: jsonl ? sumWhere(ofDialog) : null,
        today: sumWhere((_file, day) => day === today),
        month: sumWhere((_file, day) => day.startsWith(month)),
      };
    },
  };
}

/** Used by the deepseek routes: the HUD's «ДИАЛОГ / ДЕНЬ» and the settings' month. */
export const deepSeekSpendService = createDeepSeekSpendService({
  projectsDir: () => path.join(process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), '.claude'), 'projects'),
  timeZone: () => getPanelTimeZone(),
  now: () => new Date(),
  jsonlPathOfSession: (sessionId) => sessionsDb.getSessionById(sessionId)?.jsonl_path ?? null,
});

/**
 * Server start-up: reads the month's transcripts once in the background (half a minute after
 * start, when the panel is up), so the first HUD of a DeepSeek dialog does not wait for it.
 * Nothing happens without a DeepSeek key.
 */
export function warmUpDeepSeekSpend(hasKey: () => boolean): void {
  const timer = setTimeout(() => {
    if (hasKey()) void deepSeekSpendService.getSpend(null).catch(() => undefined);
  }, 30_000);
  timer.unref();
}
