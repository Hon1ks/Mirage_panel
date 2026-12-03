import type { VoiceAudioUpload, VoiceServiceResult } from '@/shared/types.js';
import { readApiKeyFromEnv } from '@/shared/utils.js';

const GROQ_TRANSCRIPTIONS_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
// large-v3 rather than -turbo: noticeably better on Russian names and terms, same free quota.
const DEFAULT_GROQ_MODEL = 'whisper-large-v3';

type GroqDependencies = {
  /** Returns the Groq API key or null when none is configured. */
  loadApiKey(): Promise<string | null>;
  /** Model id; empty — DEFAULT_GROQ_MODEL. */
  model?: string;
  fetchBackend(url: string, options: RequestInit): Promise<Response>;
};

/**
 * The Groq API key: `GROQ_API_KEY`, or the first line of the file named by
 * `GROQ_API_KEY_FILE`. Neither set — null: Groq is off. Used by the voice module;
 * exported for the voice tests.
 */
export function readGroqApiKey(
  env: NodeJS.ProcessEnv = process.env,
  readText?: (filePath: string) => Promise<string>,
): Promise<string | null> {
  return readApiKeyFromEnv('GROQ_API_KEY', 'GROQ_API_KEY_FILE', env, readText);
}

/**
 * Creates the Groq Whisper transcriber (OpenAI-compatible API, free tier) for
 * `POST /api/voice/transcribe`. The browser recording (webm/ogg/mp4) is sent as is;
 * `language` 'ru' / 'en' pins the language, 'auto' lets Whisper detect it. Without a
 * key every call fails with code `VOICE_NOT_CONFIGURED`. Secrets are never logged or returned.
 */
export function createGroqService(dependencies: GroqDependencies) {
  const model = dependencies.model?.trim() || DEFAULT_GROQ_MODEL;
  return {
    async isConfigured(): Promise<boolean> {
      return Boolean(await dependencies.loadApiKey());
    },

    async transcribe(audio: VoiceAudioUpload, language: 'ru' | 'en' | 'auto'): Promise<VoiceServiceResult<{ text: string }>> {
      const apiKey = await dependencies.loadApiKey();
      if (!apiKey) {
        return {
          ok: false, status: 503, code: 'VOICE_NOT_CONFIGURED',
          error: 'Groq не настроен: задай GROQ_API_KEY или GROQ_API_KEY_FILE.',
        };
      }

      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(audio.bytes)], { type: audio.mimeType }), audio.fileName);
      form.append('model', model);
      form.append('response_format', 'json');
      if (language !== 'auto') form.append('language', language);

      let response: Response;
      try {
        response = await dependencies.fetchBackend(GROQ_TRANSCRIPTIONS_URL, {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}` },
          body: form,
        });
      } catch (error) {
        const aborted = error instanceof Error && error.name === 'AbortError';
        return {
          ok: false, status: aborted ? 504 : 502, code: 'VOICE_BACKEND_UNREACHABLE',
          error: aborted ? 'Groq не ответил вовремя.' : 'Groq недоступен.',
        };
      }
      if (!response.ok) {
        const denied = response.status === 401 || response.status === 403;
        return {
          ok: false, status: 502, code: denied ? 'VOICE_KEY_REJECTED' : 'VOICE_BACKEND_ERROR',
          error: denied
            ? 'Groq отклонил ключ.'
            : response.status === 429
              ? 'Groq: исчерпан бесплатный лимит, попробуй позже или переключись на SpeechKit.'
              : `Groq вернул ошибку ${response.status}.`,
        };
      }
      try {
        const body = await response.json() as { text?: unknown };
        return { ok: true, value: { text: typeof body.text === 'string' ? body.text.trim() : '' } };
      } catch {
        return { ok: false, status: 502, code: 'VOICE_BACKEND_ERROR', error: 'Непонятный ответ Groq.' };
      }
    },
  };
}

/** Service type used by the transcription service and module wiring. */
export type GroqService = ReturnType<typeof createGroqService>;
