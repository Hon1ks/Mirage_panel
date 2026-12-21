import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  costOfDeepSeekUsage,
  createDeepSeekSpendService,
  isDeepSeekPeak,
} from '@/modules/deepseek/services/deepseek-spend.service.js';

const close = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} ≈ ${expected}`);

function reply(id: string, model: string, timestamp: string, usage: Record<string, number>): string {
  return `${JSON.stringify({ type: 'assistant', timestamp, message: { id, model, usage } })}\n`;
}

test('prices: flash and pro per 1M tokens, cached input cheap, peak hours double', () => {
  // Sunday: never peak.
  const offPeak = new Date('2026-12-20T12:00:00Z');
  close(costOfDeepSeekUsage('deepseek-flash', { input_tokens: 1_000_000 }, offPeak), 0.15);
  close(costOfDeepSeekUsage('deepseek-flash[1m]', { cache_read_input_tokens: 1_000_000, output_tokens: 1_000_000 }, offPeak), 0.603);
  close(costOfDeepSeekUsage('deepseek-v4-pro', { input_tokens: 500_000, cache_creation_input_tokens: 500_000 }, offPeak), 0.66);
  // Monday 07:30 UTC: peak.
  const peak = new Date('2026-12-21T07:30:00Z');
  assert.equal(isDeepSeekPeak(peak), true);
  assert.equal(isDeepSeekPeak(new Date('2026-12-21T05:00:00Z')), false);
  close(costOfDeepSeekUsage('deepseek-flash', { output_tokens: 1_000_000 }, peak), 1.2);
});

test('spend: a dialog with its subagents, today and the month; a rewritten reply counts once; appends are picked up', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'deepseek-spend-'));
  try {
    const project = path.join(root, '-root');
    await mkdir(path.join(project, 'dlg-1', 'subagents'), { recursive: true });
    const dialog = path.join(project, 'dlg-1.jsonl');
    const usage = { input_tokens: 1_000_000 };
    await writeFile(dialog, [
      reply('m1', 'deepseek-flash', '2026-12-20T12:00:00Z', { input_tokens: 10 }),
      // The same reply streamed again with its final usage: only this one counts.
      reply('m1', 'deepseek-flash', '2026-12-20T12:00:01Z', usage),
      `${JSON.stringify({ type: 'assistant', timestamp: '2026-12-20T12:01:00Z', message: { id: 'c1', model: 'claude-opus-5-5', usage } })}\n`,
    ].join(''));
    await writeFile(path.join(project, 'dlg-1', 'subagents', 'agent-a.jsonl'), reply('s1', 'deepseek-flash', '2026-12-20T13:00:00Z', usage));
    await writeFile(path.join(project, 'other.jsonl'), reply('o1', 'deepseek-flash', '2026-12-02T12:00:00Z', usage));

    const service = createDeepSeekSpendService({
      projectsDir: () => root,
      timeZone: () => 'UTC',
      now: () => new Date('2026-12-20T20:00:00Z'),
      jsonlPathOfSession: (id) => (id === 'app-1' ? dialog : null),
    });
    const first = await service.getSpend('app-1');
    close(first.session ?? -1, 0.30);
    close(first.today, 0.30);
    close(first.month, 0.45);
    assert.equal((await service.getSpend(null)).session, null);

    // A new reply appended to the dialog after the first reading.
    await appendFile(dialog, reply('m2', 'deepseek-flash', '2026-12-20T19:00:00Z', usage));
    const second = await service.getSpend('app-1');
    close(second.session ?? -1, 0.45);
    close(second.today, 0.45);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
