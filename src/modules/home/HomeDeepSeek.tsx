import { Link } from 'react-router-dom';

import { Panel, SectionRuler } from '@/modules/kabina';
import type { DeepSeekSpend, LlmProvider } from '@/shared/types';
import { formatMoney } from '@/shared/utils';

type HomeDeepSeekProps = {
  index: string;
  /** Null until the first answer; `configured` false — no key saved yet. */
  data: { configured: boolean; spend: DeepSeekSpend | null } | null;
  /** Whose LLM new dialogs run on (the header's «CLAUDE / DEEPSEEK»). */
  provider: LlmProvider;
  isPhone: boolean;
};

/**
 * Used by HomeScreen: the «DeepSeek» widget — the account balance, the spend today and this
 * month (priced from the dialogs' token counts) and which LLM new dialogs start on, with a
 * link to Настройки → DeepSeek. Without a key it says where to add one.
 */
export default function HomeDeepSeek({ index, data, provider, isPhone }: HomeDeepSeekProps) {
  const spend = data?.spend ?? null;
  const balance = spend?.balance ? formatMoney(Number(spend.balance.total), spend.balance.currency) : '—';
  const cells = [
    { key: 'balance', name: 'Баланс', value: balance, note: spend?.balance && !spend.balance.available ? 'счёт заблокирован' : 'на счёте DeepSeek' },
    { key: 'today', name: 'Сегодня', value: spend ? formatMoney(spend.today, 'USD') : '—', note: 'оценка по токенам' },
    { key: 'month', name: 'Месяц', value: spend ? formatMoney(spend.month, 'USD') : '—', note: 'с 1-го числа' },
  ];

  return (
    <Panel as="section" className="mh-deepseek kb-rise kb-d4" aria-labelledby="mh-h-deepseek" data-phone={isPhone ? '' : undefined}>
      <SectionRuler id="mh-h-deepseek" index={index} title={`DEEPSEEK · ${provider === 'deepseek' ? 'ВКЛЮЧЁН' : 'ВЫКЛЮЧЕН'}`} scale="none" touch={isPhone}>
        <Link className="kb-ruler-link kb-lnk" to="/settings/deepseek">Настройки →</Link>
      </SectionRuler>
      {data && !data.configured ? (
        <p className="mh-note kb-pretty" style={{ margin: 0 }}>
          Ключ DeepSeek не задан. Добавьте его в <Link className="kb-lnk" to="/settings/deepseek">Настройки → DeepSeek</Link>.
        </p>
      ) : (
        <div className="mh-deepseek-cells" aria-busy={data ? undefined : true}>
          {cells.map((cell) => (
            <div key={cell.key} className="mh-deepseek-cell">
              <span className="kb-m mh-deepseek-name">{cell.name.toUpperCase()}</span>
              <span className="kb-m mh-deepseek-value">{cell.value}</span>
              <span className="mh-deepseek-note">{cell.note}</span>
            </div>
          ))}
        </div>
      )}
      <p className="mh-deepseek-mode kb-pretty">
        {provider === 'deepseek'
          ? 'Новые диалоги начинаются на DeepSeek. Переключить — «● DEEPSEEK» в шапке.'
          : 'Новые диалоги — на Claude. DeepSeek включается кнопкой «● CLAUDE» в шапке.'}
      </p>
    </Panel>
  );
}
