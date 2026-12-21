import { useState } from 'react';
import type { FormEvent } from 'react';

import { useDeepSeek } from '@/modules/kabina-settings/hooks/useDeepSeek';
import { RadioCards, SettingRow, SettingsBlock, SettingsTag } from '@/modules/kabina-settings/SettingsParts';
import type { MirageSettings, MirageSettingsPatch } from '@/shared/types';
import { formatMoney } from '@/shared/utils';

type DeepSeekSectionProps = {
  settings: MirageSettings['llm'];
  update: (patch: MirageSettingsPatch) => void;
};

/** What each DeepSeek model is good for, beside its id; unknown models get only the image line. */
const MODEL_NOTES: Record<string, string> = {
  'deepseek-v4-pro': 'Сильнее в коде и рассуждениях.',
  'deepseek-flash': 'Быстрая и дешёвая.',
};

/**
 * Settings «DeepSeek»: the API key (checked by DeepSeek before it is saved), whose LLM new
 * dialogs run on, and the DeepSeek model for them. The harness stays Claude Code either
 * way. Rendered by KabinaSettingsScreen.
 */
export default function DeepSeekSection({ settings, update }: DeepSeekSectionProps) {
  const deepseek = useDeepSeek();
  // The key being typed; cleared once DeepSeek accepted it, so it does not linger on screen.
  const [keyDraft, setKeyDraft] = useState('');
  const configured = deepseek.status?.configured ?? false;
  const patch = (next: Partial<MirageSettings['llm']>) => update({ llm: next });

  const submitKey = async (event: FormEvent) => {
    event.preventDefault();
    if (!keyDraft.trim() || deepseek.isBusy) return;
    if (await deepseek.saveKey(keyDraft)) setKeyDraft('');
  };

  const removeKey = async () => {
    await deepseek.removeKey();
    // Without a key a DeepSeek turn cannot run: new dialogs go back to Claude.
    if (settings.provider === 'deepseek') patch({ provider: 'claude' });
  };

  const models = deepseek.models.length
    ? deepseek.models
    : [{ id: settings.deepseekModel, contextWindow: null, vision: false }];

  return (
    <div className="kb-set-group">
      <SettingsBlock
        id="h-ds-key"
        index="09.1"
        title="КЛЮЧ API"
        major
        delay={1}
        aside={configured ? <SettingsTag tone="sage">ПОДКЛЮЧЁН</SettingsTag> : <SettingsTag tone="sand">НЕТ КЛЮЧА</SettingsTag>}
      >
        {configured ? (
          <div className="kb-set-plate" data-clip="">
            <SettingRow
              title={<>Ключ <span className="kb-m">…{deepseek.status?.keyHint}</span></>}
              desc={deepseek.status?.fromEnv
                ? 'Задан в окружении сервера (DEEPSEEK_API_KEY) — меняется там же.'
                : 'Хранится на сервере, в браузер не возвращается.'}
            >
              {!deepseek.status?.fromEnv && (
                <button type="button" className="kb-btn kb-ghost" disabled={deepseek.isBusy} onClick={() => void removeKey()} style={{ minHeight: 40, padding: '0 14px', fontSize: 13.5, borderRadius: 6 }}>
                  {deepseek.isBusy ? 'Удаляю…' : 'Удалить'}
                </button>
              )}
            </SettingRow>
            <SettingRow title="Баланс" desc="Со счёта DeepSeek; пополняется на platform.deepseek.com.">
              <span className="kb-m" style={{ fontSize: 14 }}>
                {deepseek.balance ? formatMoney(Number(deepseek.balance.total), deepseek.balance.currency) : '—'}
              </span>
            </SettingRow>
            <SettingRow title="Расход" desc="Оценка по токенам из диалогов, по ценам DeepSeek; точная сумма — в личном кабинете.">
              <span className="kb-m" style={{ fontSize: 14 }}>
                {deepseek.spend ? `сегодня ${formatMoney(deepseek.spend.today, 'USD')} · месяц ${formatMoney(deepseek.spend.month, 'USD')}` : '—'}
              </span>
            </SettingRow>
          </div>
        ) : (
          <form className="kb-bz kb-set-plate" onSubmit={submitKey} noValidate style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-end', gap: '10px 16px', padding: 18 }}>
            <label className="kb-m kb-set-fieldlabel" style={{ flex: '1 1 320px' }}>
              КЛЮЧ DEEPSEEK
              <input
                className="kb-set-field"
                type="password"
                autoComplete="off"
                spellCheck={false}
                placeholder="sk-…"
                value={keyDraft}
                disabled={deepseek.isBusy || deepseek.status === null}
                onChange={(event) => setKeyDraft(event.target.value)}
              />
            </label>
            <button type="submit" className="kb-btn kb-pri" disabled={deepseek.isBusy || !keyDraft.trim()} style={{ minHeight: 44, padding: '0 18px', fontSize: 14, borderRadius: 6 }}>
              {deepseek.isBusy ? 'Проверяю…' : 'Сохранить'}
            </button>
            <span style={{ flex: '1 1 100%', fontSize: 13, lineHeight: 1.5, color: '#948C7E', textWrap: 'pretty' }}>
              Ключ — на platform.deepseek.com → API keys. Панель сначала проверит его у DeepSeek, потом сохранит на сервере.
            </span>
          </form>
        )}
        {deepseek.error && <span role="alert" style={{ fontSize: 13, color: '#FF8A55' }}>{deepseek.error}</span>}
      </SettingsBlock>

      <SettingsBlock id="h-ds-mode" index="09.2" title="НОВЫЕ ДИАЛОГИ" delay={2}>
        <div className="kb-set-plate" data-clip="">
          <div className="kb-set-sub">
            <div className="kb-set-text">
              <span className="kb-set-name">Чей LLM</span>
              <span className="kb-set-desc">
                Инструменты, MCP и навыки — те же, Claude Code. Меняется только модель. Начатый диалог остаётся на своей.
              </span>
            </div>
            <RadioCards
              ariaLabel="Чей LLM у новых диалогов"
              value={settings.provider}
              onChange={(provider) => {
                if (provider === 'deepseek' && !configured) return;
                patch({ provider });
              }}
              options={[
                { value: 'claude', label: 'Claude', tag: 'ПОДПИСКА', desc: 'Модели Anthropic по вашей подписке.' },
                {
                  value: 'deepseek',
                  label: 'DeepSeek',
                  tag: 'API',
                  desc: configured ? 'Оплата за токены со счёта DeepSeek. Панель становится синей.' : 'Сначала добавьте ключ выше.',
                },
              ]}
            />
          </div>
        </div>
      </SettingsBlock>

      <SettingsBlock id="h-ds-model" index="09.3" title="МОДЕЛЬ DEEPSEEK" delay={3}>
        <div className="kb-set-plate" data-clip="">
          <div className="kb-set-sub">
            <div className="kb-set-text">
              <span className="kb-set-name">По умолчанию</span>
              <span className="kb-set-desc">С ней начинаются новые диалоги в режиме DeepSeek; в самом диалоге её можно сменить.</span>
            </div>
            <RadioCards
              ariaLabel="Модель DeepSeek по умолчанию"
              tagTone="sand"
              value={settings.deepseekModel}
              onChange={(deepseekModel) => patch({ deepseekModel })}
              options={models.map((model) => ({
                value: model.id,
                label: model.id,
                tag: model.vision ? 'ВИДИТ КАРТИНКИ' : 'БЕЗ КАРТИНОК',
                desc: `${MODEL_NOTES[model.id] ?? ''} ${model.vision
                  ? 'Читает приложенные скриншоты и фото.'
                  : 'Приложенные картинки не видит.'}`.trim(),
              }))}
            />
          </div>
        </div>
      </SettingsBlock>
    </div>
  );
}
