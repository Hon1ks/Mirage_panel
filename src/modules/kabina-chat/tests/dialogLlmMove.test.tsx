import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { test, vi } from 'vitest';

import { useDialogLlmMove } from '@/modules/kabina-chat/hooks/useDialogLlmMove';

type Chat = Parameters<typeof useDialogLlmMove>[0];

function fakeChat(isProcessing: boolean, model = 'opus', sessionId: string | null = 's-1') {
  return {
    activeSessionId: sessionId,
    provider: { currentProviderModel: model },
    session: { isProcessing },
    composer: { submitText: vi.fn() },
    selectModel: vi.fn(async () => undefined),
  };
}

test('moving a dialog to DeepSeek compacts first and switches the model only after that turn ends', () => {
  let chat = fakeChat(false);
  const { result, rerender } = renderHook(() => useDialogLlmMove(chat as unknown as Chat));
  assert.equal(result.current.crossesLlm('sonnet'), false, 'Claude → Claude is a plain model change');
  assert.equal(result.current.crossesLlm('deepseek-v4-pro'), true);

  act(() => {
    assert.equal(result.current.moveTo('deepseek-v4-pro'), true);
  });
  const { submitText } = chat.composer;
  const { selectModel } = chat;
  assert.match(String(submitText.mock.calls[0][0]), /^\/compact /);
  assert.equal(result.current.movingTo, 'deepseek-v4-pro');
  assert.equal(selectModel.mock.calls.length, 0, 'not before the compaction ran');

  chat = { ...chat, session: { isProcessing: true } };
  rerender();
  assert.equal(selectModel.mock.calls.length, 0, 'not while it runs');

  chat = { ...chat, session: { isProcessing: false } };
  rerender();
  assert.deepEqual(selectModel.mock.calls, [['deepseek-v4-pro']]);
  assert.equal(result.current.movingTo, null);
});

test('no move while a turn runs, and none in a new dialog (a plain model change there)', () => {
  const busy = fakeChat(true);
  const { result } = renderHook(() => useDialogLlmMove(busy as unknown as Chat));
  act(() => {
    assert.equal(result.current.moveTo('deepseek-flash'), false);
  });
  assert.equal(busy.composer.submitText.mock.calls.length, 0);

  const fresh = fakeChat(false, 'opus', null);
  const { result: freshResult } = renderHook(() => useDialogLlmMove(fresh as unknown as Chat));
  assert.equal(freshResult.current.crossesLlm('deepseek-flash'), false);
});

test('a compaction that never starts does not hang the move: the model switches after a while', () => {
  vi.useFakeTimers();
  try {
    const chat = fakeChat(false);
    const { result } = renderHook(() => useDialogLlmMove(chat as unknown as Chat));
    act(() => {
      result.current.moveTo('deepseek-v4-pro');
    });
    act(() => { vi.advanceTimersByTime(19_000); });
    assert.equal(chat.selectModel.mock.calls.length, 0);
    act(() => { vi.advanceTimersByTime(2_000); });
    assert.deepEqual(chat.selectModel.mock.calls, [['deepseek-v4-pro']]);
    assert.equal(result.current.movingTo, null);
  } finally {
    vi.useRealTimers();
  }
});

test('a quick second tap does not start a second compaction', () => {
  const chat = fakeChat(false);
  const { result } = renderHook(() => useDialogLlmMove(chat as unknown as Chat));
  act(() => {
    // Both taps in one render: the state has not caught up between them.
    assert.equal(result.current.moveTo('deepseek-v4-pro'), true);
    assert.equal(result.current.moveTo('deepseek-v4-pro'), false);
  });
  assert.equal(chat.composer.submitText.mock.calls.length, 1);
});
