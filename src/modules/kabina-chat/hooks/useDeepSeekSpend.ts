import { useEffect, useRef, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import type { DeepSeekSpend } from '@/shared/types';

/** How often the HUD asks again while the dialog sits open. */
const REFRESH_MS = 60_000;

/**
 * Used by the kabina-chat screen for the HUD of a DeepSeek dialog: the balance and what the
 * dialog, today and this month cost. Asked when the dialog opens, once a minute, and when a
 * turn ends (the turn just spent tokens). `enabled` false (a Claude dialog) asks nothing.
 */
export function useDeepSeekSpend(sessionId: string | null, enabled: boolean, isProcessing: boolean): DeepSeekSpend | null {
  // The last answer; kept while the next one loads so the numbers do not blink.
  const [spend, setSpend] = useState<DeepSeekSpend | null>(null);
  const wasProcessingRef = useRef(isProcessing);
  // Bumped when a turn ends, to ask again at once.
  const [turnEnds, setTurnEnds] = useState(0);

  useEffect(() => {
    if (wasProcessingRef.current && !isProcessing) setTurnEnds((count) => count + 1);
    wasProcessingRef.current = isProcessing;
  }, [isProcessing]);

  useEffect(() => {
    if (!enabled) {
      setSpend(null);
      return undefined;
    }
    let cancelled = false;
    const load = async () => {
      try {
        const { data } = await readApiJson<{ data: DeepSeekSpend }>(await api.deepseek.spend(sessionId));
        if (!cancelled) setSpend(data);
      } catch {
        // The HUD keeps the last numbers; the next minute tries again.
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), REFRESH_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [enabled, sessionId, turnEnds]);

  return spend;
}
