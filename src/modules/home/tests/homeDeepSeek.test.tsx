import assert from 'node:assert/strict';

import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, test } from 'vitest';

import HomeDeepSeek from '@/modules/home/HomeDeepSeek';

afterEach(cleanup);

function renderWidget(data: Parameters<typeof HomeDeepSeek>[0]['data'], provider: 'claude' | 'deepseek' = 'deepseek') {
  return render(
    <MemoryRouter>
      <HomeDeepSeek index="06" data={data} provider={provider} isPhone={false} />
    </MemoryRouter>,
  );
}

test('the widget shows the balance, today and the month, and the mode', () => {
  renderWidget({ configured: true, spend: { session: null, today: 0.047, month: 0.13, balance: { available: true, currency: 'CNY', total: '68.4' } } });
  assert.ok(screen.getByText('68,40 ¥'));
  assert.ok(screen.getByText('$0,05'));
  assert.ok(screen.getByText('$0,13'));
  assert.ok(screen.getByText(/DEEPSEEK · ВКЛЮЧЁН/));
  assert.equal(screen.getByRole('link', { name: 'Настройки →' }).getAttribute('href'), '/settings/deepseek');
});

test('without a key it says where to add one', () => {
  renderWidget({ configured: false, spend: null }, 'claude');
  assert.ok(screen.getByText(/Ключ DeepSeek не задан/));
  assert.ok(screen.getByText(/DEEPSEEK · ВЫКЛЮЧЕН/));
});
