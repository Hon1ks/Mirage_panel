import assert from 'node:assert/strict';
import test from 'node:test';

import { createGroqService, readGroqApiKey } from '@/modules/voice/groq.service.js';
import { createTranscriptionService } from '@/modules/voice/transcription.service.js';

const audio = { bytes: Buffer.from('fake-webm'), mimeType: 'audio/webm', fileName: 'rec.webm' };

test('Groq key: env value, then the first line of the file; nothing set — off', async () => {
  const reads: string[] = [];
  const readText = async (filePath: string) => {
    reads.push(filePath);
    return 'gsk_from_file\n';
  };
  assert.equal(await readGroqApiKey({}, readText), null);
  assert.deepEqual(reads, []);
  assert.equal(await readGroqApiKey({ GROQ_API_KEY: ' gsk_env ' }, readText), 'gsk_env');
  assert.equal(await readGroqApiKey({ GROQ_API_KEY_FILE: '/run/creds/groq.key' }, readText), 'gsk_from_file');
  assert.deepEqual(reads, ['/run/creds/groq.key']);
});

test('Groq sends the recording, model and pinned language; «auto» leaves the language out', async () => {
  const calls: Array<{ url: string; auth: string; form: FormData }> = [];
  const service = createGroqService({
    loadApiKey: async () => 'gsk_test',
    fetchBackend: async (url, options) => {
      calls.push({ url, auth: (options.headers as Record<string, string>).Authorization, form: options.body as FormData });
      return new Response(JSON.stringify({ text: ' привет ' }), { status: 200 });
    },
  });

  const result = await service.transcribe(audio, 'ru');
  assert.deepEqual(result, { ok: true, value: { text: 'привет' } });
  assert.equal(calls[0].url, 'https://api.groq.com/openai/v1/audio/transcriptions');
  assert.equal(calls[0].auth, 'Bearer gsk_test');
  assert.equal(calls[0].form.get('model'), 'whisper-large-v3');
  assert.equal(calls[0].form.get('language'), 'ru');

  await service.transcribe(audio, 'auto');
  assert.equal(calls[1].form.get('language'), null);
});

test('Groq errors: rejected key, exhausted quota, no key', async () => {
  const answering = (status: number) => createGroqService({
    loadApiKey: async () => 'gsk_test',
    fetchBackend: async () => new Response('{}', { status }),
  });
  const denied = await answering(401).transcribe(audio, 'ru');
  assert.equal(denied.ok === false && denied.code, 'VOICE_KEY_REJECTED');
  const limited = await answering(429).transcribe(audio, 'ru');
  assert.ok(limited.ok === false && /лимит/.test(limited.error));

  const noKey = createGroqService({
    loadApiKey: async () => null,
    fetchBackend: async () => { throw new Error('must not be called'); },
  });
  const off = await noKey.transcribe(audio, 'ru');
  assert.equal(off.ok === false && off.code, 'VOICE_NOT_CONFIGURED');
});

function harness(engine: 'yandex' | 'whisper' | 'groq', keys: { speechKit: boolean; groq: boolean }) {
  const used: string[] = [];
  const service = createTranscriptionService({
    speechKit: {
      isConfigured: async () => keys.speechKit,
      transcribe: async () => { used.push('speechKit'); return { ok: true, value: { text: '' } }; },
    },
    groq: {
      isConfigured: async () => keys.groq,
      transcribe: async (_audio, language) => { used.push(`groq:${language}`); return { ok: true, value: { text: '' } }; },
    },
    voiceService: {
      getHealth: () => ({ configured: false }),
      transcribe: async () => { used.push('generic'); return { ok: true, value: { text: '' } }; },
      synthesizeSpeech: async () => ({ ok: false, status: 503, error: 'off' }),
    },
    readPreferences: async () => ({ engine, language: 'en' }),
  });
  return { service, used };
}

test('the engine follows the setting and falls back to whichever engine has a key', async () => {
  const both = { speechKit: true, groq: true };
  for (const [engine, keys, expected] of [
    ['groq', both, 'groq:en'],
    ['yandex', both, 'speechKit'],
    ['whisper', both, 'speechKit'],
    ['groq', { speechKit: true, groq: false }, 'speechKit'],
    ['yandex', { speechKit: false, groq: true }, 'groq:en'],
    ['groq', { speechKit: false, groq: false }, 'generic'],
  ] as const) {
    const { service, used } = harness(engine, keys);
    await service.transcribe(audio, {});
    assert.deepEqual(used, [expected], `${engine} with ${JSON.stringify(keys)}`);
  }
});
