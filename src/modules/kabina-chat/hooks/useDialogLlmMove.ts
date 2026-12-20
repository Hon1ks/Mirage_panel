import { useCallback, useEffect, useRef, useState } from 'react';

import type { useChatController } from '@/modules/chat';

type ChatController = ReturnType<typeof useChatController>;

/** The text the current model compacts the dialog with before it moves to the other LLM. */
const COMPACT_FOR_MOVE = '/compact Сохрани цель, принятые решения, что уже сделано в файлах и следующий шаг: диалог продолжит другая модель.';

/** True for a model served by DeepSeek (`deepseek-*`), as the server tells them apart. */
function isDeepSeekModel(model: string | null | undefined): boolean {
  return typeof model === 'string' && /^deepseek-/i.test(model.trim());
}

/**
 * Used by the kabina-chat screen (composer and the phone's model menu): moves an open
 * dialog between Claude and DeepSeek without losing its thread. The current model first
 * compacts the history («/compact» — a summary in plain text, which the other model can
 * read), and once that turn ends the dialog's model is switched; the next message starts a
 * fresh Claude Code process on the new endpoint. A plain model change within one LLM needs
 * none of this. `movingTo` is the model the dialog is moving to while the compaction runs.
 */
export function useDialogLlmMove(chat: ChatController) {
  const { composer, session, selectModel } = chat;
  const isProcessing = session.isProcessing;
  // The model the dialog moves to once its compaction turn has ended; null when no move runs.
  const [movingTo, setMovingTo] = useState<string | null>(null);
  // The compaction turn has been seen running, so its end (not the idle moment before it) switches the model.
  const sawTurnRef = useRef(false);

  useEffect(() => {
    if (!movingTo) return;
    if (isProcessing) {
      sawTurnRef.current = true;
      return;
    }
    if (!sawTurnRef.current) return;
    sawTurnRef.current = false;
    const target = movingTo;
    setMovingTo(null);
    void selectModel(target);
  }, [isProcessing, movingTo, selectModel]);

  /** Whether picking `model` crosses from one LLM to the other in an open dialog. */
  const crossesLlm = useCallback((model: string) => (
    Boolean(chat.activeSessionId) && isDeepSeekModel(model) !== isDeepSeekModel(chat.provider.currentProviderModel)
  ), [chat.activeSessionId, chat.provider.currentProviderModel]);

  /** Compacts on the current model, then switches to `model`; refused while a turn runs. */
  const moveTo = useCallback((model: string): boolean => {
    if (isProcessing || movingTo) return false;
    sawTurnRef.current = false;
    setMovingTo(model);
    composer.submitText(COMPACT_FOR_MOVE);
    return true;
  }, [composer, isProcessing, movingTo]);

  return { movingTo, crossesLlm, moveTo };
}
