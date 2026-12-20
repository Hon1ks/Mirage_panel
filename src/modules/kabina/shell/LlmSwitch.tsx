import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { api, readApiJson } from '@/shared/api';
import { publishMirageSettingsView, useMirageSettingsView } from '@/shared/hooks/useMirageSettingsView';
import type { DeepSeekStatus, LlmProvider, MirageSettingsView } from '@/shared/types';

/**
 * Rendered by KabinaHeader: «● CLAUDE» / «● DEEPSEEK» — whose LLM new dialogs run on
 * (Настройки → DeepSeek holds the same switch). It also marks <html data-llm>, which turns
 * the Kabina signal blue in the DeepSeek mode. Without a saved key DeepSeek opens its
 * settings instead of switching. A dialog already started keeps its own model either way.
 */
export function LlmSwitch({ isPhone }: { isPhone: boolean }) {
  const navigate = useNavigate();
  const view = useMirageSettingsView();
  // A server from before DeepSeek sends no `llm`: Claude, as there.
  const provider: LlmProvider = view?.settings.llm?.provider ?? 'claude';
  // A switch request in flight, so a double tap does not send two.
  const [isSwitching, setIsSwitching] = useState(false);

  useEffect(() => {
    document.documentElement.dataset.llm = provider;
  }, [provider]);

  const toggle = async () => {
    if (!view || isSwitching) return;
    const next: LlmProvider = provider === 'claude' ? 'deepseek' : 'claude';
    setIsSwitching(true);
    try {
      if (next === 'deepseek') {
        const { data: status } = await readApiJson<{ data: DeepSeekStatus }>(await api.deepseek.status());
        if (!status.configured) {
          navigate('/settings/deepseek');
          return;
        }
      }
      const { data } = await readApiJson<{ data: MirageSettingsView }>(await api.mirageSettings.update({ llm: { provider: next } }));
      publishMirageSettingsView(data);
    } catch {
      // The mark stays as it was; Настройки → DeepSeek shows why.
    } finally {
      setIsSwitching(false);
    }
  };

  const label = provider === 'deepseek' ? 'DEEPSEEK' : 'CLAUDE';
  const hint = provider === 'deepseek'
    ? 'Новые диалоги — на DeepSeek. Нажмите, чтобы вернуться на Claude'
    : 'Новые диалоги — на Claude. Нажмите, чтобы перейти на DeepSeek';
  return (
    <button
      type="button"
      className="kb-llm kb-m"
      data-llm={provider}
      data-phone={isPhone ? '' : undefined}
      aria-label={hint}
      title={hint}
      aria-busy={isSwitching || undefined}
      disabled={!view}
      onClick={() => void toggle()}
    >
      <span className="kb-llm-dot" aria-hidden="true" />
      {isPhone ? label.slice(0, 2) : label}
    </button>
  );
}
