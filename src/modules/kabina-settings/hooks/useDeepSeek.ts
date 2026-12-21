import { useCallback, useEffect, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import type { DeepSeekBalance, DeepSeekModel, DeepSeekSpend, DeepSeekStatus } from '@/shared/types';

/**
 * The DeepSeek block of the settings screen: whether a key is saved, the models it may
 * use and the balance. `saveKey` sends the key to the server, which checks it with
 * DeepSeek before saving; the key itself is never read back. Used by DeepSeekSection.
 */
export function useDeepSeek() {
  // Key saved or not, and its last four characters; null until the server answered.
  const [status, setStatus] = useState<DeepSeekStatus | null>(null);
  // The catalog DeepSeek lists for this key, for the model cards.
  const [models, setModels] = useState<DeepSeekModel[]>([]);
  // The account balance shown beside the key; null when unknown.
  const [balance, setBalance] = useState<DeepSeekBalance>(null);
  // Today's and this month's spend (priced from the transcripts), for the «Расход» row.
  const [spend, setSpend] = useState<DeepSeekSpend | null>(null);
  // A key check or removal in flight, for the button label.
  const [isBusy, setIsBusy] = useState(false);
  // Why the last key action failed (DeepSeek refused it, no connection…), shown under the field.
  const [error, setError] = useState<string | null>(null);

  // Models and balance come straight from DeepSeek; a failure there leaves them empty, not the screen.
  const loadAccount = useCallback(async () => {
    try {
      const { data } = await readApiJson<{ data: { models: DeepSeekModel[] } }>(await api.deepseek.models());
      setModels(data.models);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : 'DeepSeek не ответил');
    }
    try {
      const { data } = await readApiJson<{ data: { balance: DeepSeekBalance } }>(await api.deepseek.balance());
      setBalance(data.balance);
    } catch {
      setBalance(null);
    }
    try {
      const { data } = await readApiJson<{ data: DeepSeekSpend }>(await api.deepseek.spend(null));
      setSpend(data);
    } catch {
      setSpend(null);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const { data } = await readApiJson<{ data: DeepSeekStatus }>(await api.deepseek.status());
        if (cancelled) return;
        setStatus(data);
        if (data.configured) await loadAccount();
      } catch (loadError) {
        if (!cancelled) setError(loadError instanceof Error ? loadError.message : 'Не удалось узнать, задан ли ключ');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loadAccount]);

  const saveKey = useCallback(async (key: string): Promise<boolean> => {
    setIsBusy(true);
    setError(null);
    try {
      const { data } = await readApiJson<{ data: { keyHint: string; models: DeepSeekModel[] } }>(await api.deepseek.saveKey(key));
      setStatus({ configured: true, keyHint: data.keyHint, fromEnv: false });
      setModels(data.models);
      await loadAccount();
      return true;
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : 'Ключ не сохранился');
      return false;
    } finally {
      setIsBusy(false);
    }
  }, [loadAccount]);

  const removeKey = useCallback(async () => {
    setIsBusy(true);
    setError(null);
    try {
      const { data } = await readApiJson<{ data: DeepSeekStatus }>(await api.deepseek.removeKey());
      setStatus(data);
      setModels([]);
      setBalance(null);
    } catch (removeError) {
      setError(removeError instanceof Error ? removeError.message : 'Ключ не удалился');
    } finally {
      setIsBusy(false);
    }
  }, []);

  return { status, models, balance, spend, isBusy, error, saveKey, removeKey };
}
