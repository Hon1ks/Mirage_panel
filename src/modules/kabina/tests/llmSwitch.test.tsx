import assert from 'node:assert/strict';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, test, vi } from 'vitest';

import { LlmSwitch } from '@/modules/kabina/shell/LlmSwitch';
import { publishMirageSettingsView } from '@/shared/hooks/useMirageSettingsView';
import type { MirageSettingsView } from '@/shared/types';

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

function viewOn(provider: 'claude' | 'deepseek'): MirageSettingsView {
  return { settings: { llm: { provider, deepseekModel: 'deepseek-v4-pro' } }, server: { homeDir: '/root', isRoot: true } } as unknown as MirageSettingsView;
}

function renderSwitch() {
  return render(
    <MemoryRouter initialEntries={['/']}>
      <Routes>
        <Route path="/" element={<LlmSwitch isPhone={false} />} />
        <Route path="/settings/deepseek" element={<div>настройки deepseek</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  publishMirageSettingsView(null);
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.llm;
});

test('without a DeepSeek key the switch opens its settings instead of switching', async () => {
  const fetchMock = vi.fn(async (url: string) => (url === '/api/deepseek'
    ? json({ success: true, data: { configured: false, keyHint: null, fromEnv: false } })
    : json({})));
  vi.stubGlobal('fetch', fetchMock);
  act(() => publishMirageSettingsView(viewOn('claude')));
  renderSwitch();
  assert.equal(document.documentElement.dataset.llm, 'claude');
  fireEvent.click(screen.getByRole('button', { name: /Новые диалоги — на Claude/ }));
  assert.ok(await screen.findByText('настройки deepseek'));
  assert.equal(fetchMock.mock.calls.some(([url]) => url === '/api/mirage-settings'), false, 'nothing is saved');
});

test('with a key it saves the DeepSeek mode and turns the panel blue (data-llm on <html>)', async () => {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/deepseek') return json({ success: true, data: { configured: true, keyHint: 'abcd', fromEnv: false } });
    if (url === '/api/mirage-settings' && init?.method === 'PATCH') return json({ success: true, data: viewOn('deepseek') });
    return json({});
  });
  vi.stubGlobal('fetch', fetchMock);
  act(() => publishMirageSettingsView(viewOn('claude')));
  renderSwitch();
  fireEvent.click(screen.getByRole('button', { name: /Новые диалоги — на Claude/ }));
  await waitFor(() => assert.equal(document.documentElement.dataset.llm, 'deepseek'));
  const patch = fetchMock.mock.calls.find(([url, init]) => url === '/api/mirage-settings' && init?.method === 'PATCH');
  assert.deepEqual(JSON.parse(String(patch?.[1]?.body)), { llm: { provider: 'deepseek' } });
  assert.ok(screen.getByRole('button', { name: /Новые диалоги — на DeepSeek/ }).textContent?.includes('DEEPSEEK'));
});
