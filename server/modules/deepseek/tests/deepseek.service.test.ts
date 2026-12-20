import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  createDeepSeekService,
  isDeepSeekModel,
  toClaudeCodeDeepSeekModel,
} from '@/modules/deepseek/services/deepseek.service.js';

const MODELS_BODY = {
  object: 'list',
  data: [
    { id: 'deepseek-flash', context_window: 1048576, input_modalities: ['text', 'image'] },
    { id: 'deepseek-v4-pro', context_window: 1048576, input_modalities: ['text'] },
  ],
};

async function withService(
  run: (service: ReturnType<typeof createDeepSeekService>, keyFile: string, calls: Array<{ url: string; auth: string }>) => Promise<void>,
  { env = {}, status = 200 }: { env?: NodeJS.ProcessEnv; status?: number } = {},
) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'deepseek-'));
  const keyFile = path.join(dir, 'deepseek.key');
  const calls: Array<{ url: string; auth: string }> = [];
  const clock = { now: 1_000_000 };
  const service = createDeepSeekService({
    env,
    keyFilePath: () => keyFile,
    readText: (filePath) => readFileSync(filePath, 'utf8'),
    fetchApi: async (url, init) => {
      calls.push({ url, auth: (init.headers as Record<string, string>).Authorization });
      return new Response(JSON.stringify(MODELS_BODY), { status });
    },
    now: () => clock.now,
  });
  try {
    await run(service, keyFile, calls);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('a deepseek-* model runs on DeepSeek; Claude models do not', () => {
  assert.equal(isDeepSeekModel('deepseek-flash'), true);
  assert.equal(isDeepSeekModel('deepseek-v4-pro[1m]'), true);
  assert.equal(isDeepSeekModel('opus'), false);
  assert.equal(isDeepSeekModel('claude-opus-5-5'), false);
  assert.equal(isDeepSeekModel(undefined), false);
  assert.equal(toClaudeCodeDeepSeekModel('deepseek-v4-pro'), 'deepseek-v4-pro[1m]');
  assert.equal(toClaudeCodeDeepSeekModel('deepseek-flash[1m]'), 'deepseek-flash[1m]');
});

test('the key is checked against DeepSeek, saved with mode 600 and shown only by its last four characters', async () => {
  await withService(async (service, keyFile, calls) => {
    assert.deepEqual(service.getStatus(), { configured: false, keyHint: null, fromEnv: false });
    const saved = await service.saveKey('  sk-test-1234567890abcd  ');
    assert.equal(calls[0].url, 'https://api.deepseek.com/models');
    assert.equal(calls[0].auth, 'Bearer sk-test-1234567890abcd');
    assert.equal(saved.keyHint, 'abcd');
    assert.deepEqual(saved.models.map((model) => [model.id, model.vision]), [['deepseek-flash', true], ['deepseek-v4-pro', false]]);
    assert.equal((await readFile(keyFile, 'utf8')).trim(), 'sk-test-1234567890abcd');
    assert.equal((await stat(keyFile)).mode & 0o777, 0o600);
    assert.deepEqual(service.getStatus(), { configured: true, keyHint: 'abcd', fromEnv: false });
    await service.removeKey();
    assert.equal(service.getStatus().configured, false);
  });
});

test('a key DeepSeek refuses is not saved', async () => {
  await withService(async (service, keyFile) => {
    await assert.rejects(service.saveKey('sk-wrong-1234567890abcd'), { code: 'DEEPSEEK_KEY_REJECTED' });
    await assert.rejects(stat(keyFile));
  }, { status: 401 });
});

test('the Claude Code environment points every model slot at DeepSeek and drops an Anthropic key', async () => {
  await withService(async (service) => {
    assert.throws(() => service.buildClaudeEnv({}, 'deepseek-flash[1m]'), { code: 'DEEPSEEK_KEY_MISSING' });
    await service.saveKey('sk-test-1234567890abcd');
    const env = service.buildClaudeEnv({ ANTHROPIC_API_KEY: 'sk-ant-secret', PATH: '/usr/bin' }, 'deepseek-v4-pro[1m]');
    assert.equal(env.ANTHROPIC_API_KEY, undefined, 'the Anthropic key never reaches DeepSeek');
    assert.equal(env.PATH, '/usr/bin');
    assert.equal(env.ANTHROPIC_BASE_URL, 'https://api.deepseek.com/anthropic');
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'sk-test-1234567890abcd');
    assert.equal(env.ANTHROPIC_MODEL, 'deepseek-v4-pro[1m]');
    assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, 'deepseek-v4-pro[1m]');
    assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, 'deepseek-v4-pro[1m]');
    assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'deepseek-flash');
    assert.equal(env.CLAUDE_CODE_SUBAGENT_MODEL, 'deepseek-flash');
    assert.equal(env.CLAUDE_CODE_INLINE_TOOLS, 'false', 'no tool_definition blocks, which DeepSeek refuses with 422');
  });
});

test('DEEPSEEK_API_KEY in the environment wins over the saved file', async () => {
  await withService(async (service) => {
    assert.deepEqual(service.getStatus(), { configured: true, keyHint: 'wxyz', fromEnv: true });
    assert.equal(service.buildClaudeEnv({}, 'deepseek-flash[1m]').ANTHROPIC_AUTH_TOKEN, 'sk-env-0000000000wxyz');
  }, { env: { DEEPSEEK_API_KEY: 'sk-env-0000000000wxyz' } });
});

test('the chat menu gets no DeepSeek models without a key, the cached list with one, a fallback when DeepSeek is down', async () => {
  await withService(async (service, _keyFile, calls) => {
    assert.deepEqual(await service.listCatalogModels(), []);
    assert.equal(calls.length, 0, 'nothing is asked without a key');
    await service.saveKey('sk-test-1234567890abcd');
    const models = await service.listCatalogModels();
    assert.deepEqual(models.map((model) => model.id), ['deepseek-flash', 'deepseek-v4-pro']);
    await service.listCatalogModels();
    assert.equal(calls.length, 1, 'the list the key check fetched is reused');
  });
  const down = createDeepSeekService({
    env: { DEEPSEEK_API_KEY: 'sk-env-0000000000wxyz' },
    keyFilePath: () => '/nonexistent/deepseek.key',
    readText: () => { throw new Error('no file'); },
    fetchApi: async () => { throw new TypeError('fetch failed'); },
    now: () => 0,
  });
  assert.deepEqual((await down.listCatalogModels()).map((model) => model.id), ['deepseek-v4-pro', 'deepseek-flash']);
});
