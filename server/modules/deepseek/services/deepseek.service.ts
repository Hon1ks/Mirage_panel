import { readFileSync } from 'node:fs';
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { AppError, getMirageDataDir } from '@/shared/utils.js';

/**
 * DeepSeek as the LLM behind Claude Code. The harness stays the same (tools, MCP,
 * skills, transcripts); a turn whose model is `deepseek-*` runs the CLI against
 * DeepSeek's Anthropic-compatible endpoint with the key saved from the settings
 * screen. The key lives in `<data dir>/deepseek.key` (mode 600) or `DEEPSEEK_API_KEY`;
 * it is never logged and never sent back to the browser — only its last four characters.
 */

const ANTHROPIC_BASE_URL = 'https://api.deepseek.com/anthropic';
const API_BASE_URL = 'https://api.deepseek.com';
const KEY_FILE_NAME = 'deepseek.key';
// Background work (titles, subagents) goes to the fast model, as DeepSeek's Claude Code guide sets it up.
const FAST_MODEL = 'deepseek-flash';
// Both models have a 1M window; DeepSeek's guide compacts at 3/4 of it.
const AUTO_COMPACT_WINDOW = '786432';
const REQUEST_TIMEOUT_MS = 15_000;
// The chat's model menu asks for the catalog on every screen; DeepSeek's list changes rarely.
const CATALOG_TTL_MS = 10 * 60_000;
// The chat's HUD asks for the balance every minute or so; DeepSeek is asked at most that often.
const BALANCE_TTL_MS = 60_000;
// What the menu shows while DeepSeek cannot be reached (the models of December 2026).
const FALLBACK_MODELS: ReadonlyArray<DeepSeekModel> = [
  { id: 'deepseek-v4-pro', contextWindow: 1_048_576, vision: false },
  { id: 'deepseek-flash', contextWindow: 1_048_576, vision: true },
];

/** One model of the DeepSeek catalog, as the model picker shows it. */
type DeepSeekModel = {
  id: string;
  contextWindow: number | null;
  /** The model reads attached images (screenshots); without it they reach the model as «[Unsupported Image]». */
  vision: boolean;
};

type DeepSeekBalance = { available: boolean; currency: string; total: string } | null;

type DeepSeekDependencies = {
  env: NodeJS.ProcessEnv;
  keyFilePath(): string;
  readText(filePath: string): string;
  fetchApi(url: string, init: RequestInit): Promise<Response>;
  now(): number;
};

/** True for a model id served by DeepSeek (`deepseek-flash`, `deepseek-v4-pro[1m]`…). */
export function isDeepSeekModel(model: unknown): boolean {
  return typeof model === 'string' && /^deepseek-/i.test(model.trim());
}

function readNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/** Creates the service; tests inject the environment, the key file and the network. */
export function createDeepSeekService(dependencies: DeepSeekDependencies) {
  const readKey = (): string | null => {
    const fromEnv = dependencies.env.DEEPSEEK_API_KEY?.trim();
    if (fromEnv) return fromEnv;
    try {
      return dependencies.readText(dependencies.keyFilePath()).split(/\r?\n/)[0].trim() || null;
    } catch {
      return null;
    }
  };

  const callApi = async (apiPath: string, key: string): Promise<Response> => {
    try {
      return await dependencies.fetchApi(`${API_BASE_URL}${apiPath}`, {
        headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new AppError('DeepSeek не отвечает — проверьте связь сервера с api.deepseek.com.', { code: 'DEEPSEEK_UNREACHABLE', statusCode: 502 });
    }
  };

  const fetchModels = async (key: string): Promise<DeepSeekModel[]> => {
    const response = await callApi('/models', key);
    if (response.status === 401 || response.status === 403) {
      throw new AppError('DeepSeek не принял ключ — проверьте его в личном кабинете platform.deepseek.com.', { code: 'DEEPSEEK_KEY_REJECTED', statusCode: 400 });
    }
    if (!response.ok) {
      throw new AppError(`DeepSeek ответил ошибкой (${response.status}).`, { code: 'DEEPSEEK_ERROR', statusCode: 502 });
    }
    const body = await response.json().catch(() => ({})) as { data?: unknown };
    const entries = Array.isArray(body.data) ? body.data : [];
    return entries.flatMap((entry): DeepSeekModel[] => {
      if (!entry || typeof entry !== 'object' || typeof (entry as { id?: unknown }).id !== 'string') return [];
      const model = entry as { id: string; context_window?: unknown; input_modalities?: unknown };
      return [{
        id: model.id,
        contextWindow: readNumber(model.context_window),
        vision: Array.isArray(model.input_modalities) && model.input_modalities.includes('image'),
      }];
    });
  };

  // The last list DeepSeek gave, for the chat's model menu; dropped when the key changes.
  let catalog: { models: DeepSeekModel[]; at: number } | null = null;
  // The last balance DeepSeek gave; dropped when the key changes.
  let balanceCache: { balance: DeepSeekBalance; at: number } | null = null;

  return {
    /**
     * The models for the chat's model menu: none without a key, DeepSeek's list cached for
     * CATALOG_TTL_MS, or FALLBACK_MODELS while DeepSeek cannot be reached (never an error,
     * so the Claude models still load).
     */
    async listCatalogModels(): Promise<DeepSeekModel[]> {
      const key = readKey();
      if (!key) return [];
      if (catalog && dependencies.now() - catalog.at < CATALOG_TTL_MS) return catalog.models;
      try {
        const models = await fetchModels(key);
        catalog = { models, at: dependencies.now() };
        return models;
      } catch {
        return catalog?.models ?? [...FALLBACK_MODELS];
      }
    },

    /** Whether a key is set, and its last four characters for «ключ …a1b2». */
    getStatus(): { configured: boolean; keyHint: string | null; fromEnv: boolean } {
      const key = readKey();
      return {
        configured: Boolean(key),
        keyHint: key ? key.slice(-4) : null,
        fromEnv: Boolean(dependencies.env.DEEPSEEK_API_KEY?.trim()),
      };
    },

    /** Checks the key against DeepSeek (GET /models) and saves it only when it is accepted. */
    async saveKey(rawKey: string): Promise<{ configured: true; keyHint: string; models: DeepSeekModel[] }> {
      const key = rawKey.trim();
      if (!/^[\x21-\x7e]{16,200}$/.test(key)) {
        throw new AppError('Ключ DeepSeek — строка вида sk-… без пробелов.', { code: 'DEEPSEEK_KEY_INVALID', statusCode: 400 });
      }
      const models = await fetchModels(key);
      const filePath = dependencies.keyFilePath();
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, `${key}\n`, { mode: 0o600 });
      // `mode` applies only to a new file; an existing one keeps its old rights otherwise.
      await chmod(filePath, 0o600);
      catalog = { models, at: dependencies.now() };
      balanceCache = null;
      return { configured: true, keyHint: key.slice(-4), models };
    },

    async removeKey(): Promise<void> {
      await rm(dependencies.keyFilePath(), { force: true });
      catalog = null;
      balanceCache = null;
    },

    /** The models this key may use, straight from DeepSeek, so new ones appear without a release. */
    async listModels(): Promise<DeepSeekModel[]> {
      const key = readKey();
      if (!key) return [];
      return fetchModels(key);
    },

    /** The account balance for the settings screen; null when DeepSeek does not say. */
    async getBalance(): Promise<DeepSeekBalance> {
      const key = readKey();
      if (!key) return null;
      if (balanceCache && dependencies.now() - balanceCache.at < BALANCE_TTL_MS) return balanceCache.balance;
      const response = await callApi('/user/balance', key);
      if (!response.ok) return null;
      const body = await response.json().catch(() => ({})) as { is_available?: unknown; balance_infos?: unknown };
      const first = Array.isArray(body.balance_infos) ? body.balance_infos[0] as { currency?: unknown; total_balance?: unknown } | undefined : undefined;
      if (!first || typeof first.currency !== 'string' || typeof first.total_balance !== 'string') return null;
      const balance = { available: body.is_available === true, currency: first.currency, total: first.total_balance };
      balanceCache = { balance, at: dependencies.now() };
      return balance;
    },

    /**
     * The environment for a Claude Code process that talks to DeepSeek with `model`:
     * the endpoint, the key, and every model slot (main, opus/sonnet aliases, haiku,
     * subagents) pointed at DeepSeek, so nothing falls back to an Anthropic model id.
     * An Anthropic API key in the host environment is dropped — it must never reach
     * another provider. Throws DEEPSEEK_KEY_MISSING when no key is saved.
     */
    buildClaudeEnv(hostEnv: NodeJS.ProcessEnv, model: string): NodeJS.ProcessEnv {
      const key = readKey();
      if (!key) {
        throw new AppError('Ключ DeepSeek не задан — добавьте его в Настройках → DeepSeek.', { code: 'DEEPSEEK_KEY_MISSING', statusCode: 400 });
      }
      const { ANTHROPIC_API_KEY: _dropped, ...rest } = hostEnv;
      return {
        ...rest,
        ANTHROPIC_BASE_URL,
        ANTHROPIC_AUTH_TOKEN: key,
        ANTHROPIC_MODEL: model,
        ANTHROPIC_DEFAULT_OPUS_MODEL: model,
        ANTHROPIC_DEFAULT_SONNET_MODEL: model,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: FAST_MODEL,
        CLAUDE_CODE_SUBAGENT_MODEL: FAST_MODEL,
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: AUTO_COMPACT_WINDOW,
        // Tools that join mid-dialog (MCP servers connecting late) would go into the history as
        // `tool_definition` blocks, which DeepSeek refuses (422) from the second turn on; off,
        // the CLI declares them in `tools` and refers to them by name, which DeepSeek reads.
        CLAUDE_CODE_INLINE_TOOLS: 'false',
      };
    },
  };
}

/**
 * The id Claude Code is given for a DeepSeek model: `[1m]` tells the CLI the window is
 * 1M tokens (it strips the suffix before the request), as DeepSeek's guide writes it.
 */
export function toClaudeCodeDeepSeekModel(model: string): string {
  const id = model.trim();
  return /\[[^\]]*\]$/.test(id) ? id : `${id}[1m]`;
}

/** Used by the deepseek routes (settings screen) and the Claude runtime (turns on a DeepSeek model). */
export const deepSeekService = createDeepSeekService({
  env: process.env,
  keyFilePath: () => path.join(getMirageDataDir(), KEY_FILE_NAME),
  readText: (filePath) => readFileSync(filePath, 'utf8'),
  fetchApi: (url, init) => fetch(url, init),
  now: () => Date.now(),
});
