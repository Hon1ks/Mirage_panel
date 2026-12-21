import { useEffect, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import type { DeepSeekSpend, DeepSeekStatus } from '@/shared/types';

const POLL_INTERVAL_MS = 60_000;

/** The «DeepSeek» widget's reading: whether a key is saved and, with one, balance and spend. */
type DeepSeekWidgetData = { configured: boolean; spend: DeepSeekSpend | null };

/**
 * Used by HomeScreen for the «DeepSeek» widget: the key status and `GET /api/deepseek/spend`
 * (balance, today, month), refreshed every minute while the tab is visible and only while
 * the widget is on (`enabled`). Null until the first answer; a failed refresh keeps the last one.
 */
export function useDeepSeekWidget(enabled: boolean): DeepSeekWidgetData | null {
  // The latest reading; kept on a failed refresh so the numbers do not blink empty.
  const [data, setData] = useState<DeepSeekWidgetData | null>(null);

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    const load = async () => {
      try {
        const { data: status } = await readApiJson<{ data: DeepSeekStatus }>(await api.deepseek.status());
        if (!status.configured) {
          if (!cancelled) setData({ configured: false, spend: null });
          return;
        }
        const { data: spend } = await readApiJson<{ data: DeepSeekSpend }>(await api.deepseek.spend(null));
        if (!cancelled) setData({ configured: true, spend });
      } catch {
        // Keep the previous reading.
      }
    };
    void load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [enabled]);

  return data;
}
