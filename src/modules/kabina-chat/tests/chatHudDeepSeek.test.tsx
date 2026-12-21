import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, test, vi } from 'vitest';

import ChatHud from '@/modules/kabina-chat/ChatHud';
import { KabinaHudContext } from '@/modules/kabina/context/KabinaHudContext';
import { KabinaToastProvider } from '@/modules/kabina/context/KabinaToastContext';
import type { DeepSeekSpend, SubscriptionLimits } from '@/shared/types';

// The Claude counter is on, with numbers: a Claude dialog shows «5Ч / НЕД».
const LIMITS: SubscriptionLimits = {
  status: 'ok', reason: null, plan: 'max', fetchedAt: '2026-12-21T08:00:00Z',
  session: { percent: 70, resetsAt: '2026-12-21T12:00:00Z' }, weekly: { percent: 29, resetsAt: '2026-12-25T12:00:00Z' },
  weeklyByModel: [], credits: null,
} as unknown as SubscriptionLimits;

vi.mock('@/shared/api', () => ({
  api: { home: { limits: vi.fn(async () => new Response(JSON.stringify({ data: LIMITS }))) } },
  readApiJson: async (response: Response) => response.json(),
}));

afterEach(cleanup);

const SPEND: DeepSeekSpend = { session: 0.0535, today: 0.0472, month: 0.13, balance: { available: true, currency: 'USD', total: '9.87' } };

function renderHud(deepseek: { spend: DeepSeekSpend | null; onOpen: () => void } | null) {
  const live = { runningCount: 0, working: 0, waiting: 0 };
  const turn = { tone: 'idle', running: false, elapsed: '0:00', steps: 0, statusText: '' } as never;
  return render(
    <MemoryRouter initialEntries={['/p/p-1/s/s-1']}>
      <KabinaToastProvider>
        <KabinaHudContext.Provider value={{ live, headerSlot: null, claimHud: () => () => undefined, claimCrumbs: () => () => undefined }}>
          <ChatHud
            isPhone={false}
            projectName="root"
            title="Знак"
            dialogsCount="3"
            dialogs={null}
            isDialogsOpen={false}
            onToggleDialogs={() => undefined}
            onCloseDialogs={() => undefined}
            turn={turn}
            agentsCount={0}
            onTurnClick={() => undefined}
            contextPercent={2}
            contextTokens="21k / 1M"
            isContextOpen={false}
            onToggleContext={() => undefined}
            artifactsCount={0}
            isArtifactOpen={false}
            onToggleArtifacts={() => undefined}
            deepseek={deepseek}
          />
        </KabinaHudContext.Provider>
      </KabinaToastProvider>
    </MemoryRouter>,
  );
}

test('a DeepSeek dialog shows its balance and spend instead of the Claude limits', async () => {
  const onOpen = vi.fn();
  renderHud({ spend: SPEND, onOpen });
  const hud = screen.getByRole('navigation', { name: 'Приборная строка' });
  assert.doesNotMatch(hud.textContent ?? '', /5Ч|НЕД/);
  assert.match(hud.textContent ?? '', /БАЛ\s*\$9,87/);
  assert.match(hud.textContent ?? '', /ДИАЛ\s*\$0,05/);
  assert.match(hud.textContent ?? '', /ДЕНЬ\s*\$0,05/);
  fireEvent.click(within(hud).getByRole('button', { name: /Баланс DeepSeek/ }));
  assert.equal(onOpen.mock.calls.length, 1);
});

test('a Claude dialog keeps the subscription limits', async () => {
  renderHud(null);
  const hud = screen.getByRole('navigation', { name: 'Приборная строка' });
  assert.ok(await within(hud).findByRole('button', { name: /Неделя/ }));
  assert.doesNotMatch(hud.textContent ?? '', /БАЛ|ДИАЛ/);
});
