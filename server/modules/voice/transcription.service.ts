import type {
  VoiceAudioUpload,
  VoiceRequestOverrides,
  VoiceService,
  VoiceServiceResult,
} from '@/shared/types.js';

import type { GroqService } from './groq.service.js';
import type { SpeechKitService } from './speechkit.service.js';

type VoicePreferences = {
  engine: 'yandex' | 'whisper' | 'groq';
  language: 'ru' | 'en' | 'auto';
};

type TranscriptionDependencies = {
  speechKit: SpeechKitService;
  groq: GroqService;
  /** The generic OpenAI-style backend (VOICE_API_BASE_URL). */
  voiceService: VoiceService;
  /** The engine and language chosen on the settings screen (Голос → Распознавание). */
  readPreferences(): Promise<VoicePreferences>;
};

/**
 * Picks the speech-to-text engine for `POST /api/voice/transcribe` by the
 * settings: «yandex» → SpeechKit, «groq» → Groq. When the chosen cloud engine has
 * no key, the other configured one answers (SpeechKit first), then the generic
 * backend — so a missing key never silences the microphone. Used by the voice router.
 */
export function createTranscriptionService(dependencies: TranscriptionDependencies) {
  return {
    async transcribe(audio: VoiceAudioUpload, overrides: VoiceRequestOverrides): Promise<VoiceServiceResult<{ text: string }>> {
      const { engine, language } = await dependencies.readPreferences();
      const [speechKitReady, groqReady] = await Promise.all([
        dependencies.speechKit.isConfigured(),
        dependencies.groq.isConfigured(),
      ]);
      if (engine === 'groq' && groqReady) return dependencies.groq.transcribe(audio, language);
      if (speechKitReady) return dependencies.speechKit.transcribe(audio);
      if (groqReady) return dependencies.groq.transcribe(audio, language);
      return dependencies.voiceService.transcribe({ audio, overrides });
    },

    /** Which cloud engines have a key, for `GET /api/voice/health`. */
    async configuredEngines(): Promise<{ speechKit: boolean; groq: boolean }> {
      const [speechKit, groq] = await Promise.all([
        dependencies.speechKit.isConfigured(),
        dependencies.groq.isConfigured(),
      ]);
      return { speechKit, groq };
    },
  };
}

/** Service type used by the voice router and module wiring. */
export type TranscriptionService = ReturnType<typeof createTranscriptionService>;
