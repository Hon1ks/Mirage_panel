import assert from 'node:assert/strict';

import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useSearchParams } from 'react-router-dom';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { KabinaFileEntry, KabinaFolderPage, KabinaProjectRef } from '@/shared/types';

// The first render pulls in the whole Kabina layer; under a full parallel run that alone can take seconds.
vi.setConfig({ testTimeout: 30_000 });

const ROOT = '/home/user/Documents/Claude Code/Проекты/demo-site';
const NOW = new Date().toISOString();

function entry(name: string, type: 'directory' | 'file', extra: Partial<KabinaFileEntry> = {}): KabinaFileEntry {
  return { name, path: `${ROOT}/${name}`, type, size: type === 'file' ? 1200 : 0, modified: NOW, isHidden: name.startsWith('.'), isSymlink: false, childCount: type === 'directory' ? 3 : null, ...extra };
}

function page(folderPath: string, entries: KabinaFileEntry[], total = entries.length, offset = 0): KabinaFolderPage {
  return {
    path: folderPath, parent: '/root', entries, total, offset, hiddenCount: 1, hiddenNames: ['.env'],
    disk: { usedBytes: 38 * 1024 ** 3, totalBytes: 80 * 1024 ** 3 },
    places: { root: '/root', archive: '/home/user/.claude/archive' },
  };
}

const bigFolder = Array.from({ length: 450 }, (_, index) => ({
  ...entry(`pkg-${String(index).padStart(3, '0')}`, 'directory'),
  path: `${ROOT}/node_modules/pkg-${String(index).padStart(3, '0')}`,
}));

const jsonResponse = (data: unknown) => new Response(JSON.stringify({ success: true, data }), { status: 200 });
const plainResponse = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

const apiMock = vi.hoisted(() => ({
  kabinaFiles: { folder: vi.fn(), archive: vi.fn(), restore: vi.fn(), upload: vi.fn(), transfer: vi.fn(), zip: vi.fn() },
  git: { status: vi.fn() },
  home: { overview: vi.fn() },
  readFile: vi.fn(),
  readFileBlob: vi.fn(),
  createFile: vi.fn(),
  renameFile: vi.fn(),
}));

const drafts = vi.hoisted(() => ({ writeDraftText: vi.fn() }));

vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({ subscribe: () => () => undefined }),
}));

vi.mock('@/shared/api', () => ({ api: apiMock, readApiJson: async (response: Response) => response.json() }));
vi.mock('@/shared/chatDrafts', () => drafts);

const PROJECTS: KabinaProjectRef[] = [
  { projectId: 'p-zag', displayName: 'Сайт клиента', path: ROOT, isStarred: true },
  { projectId: 'p-map', displayName: 'Карта участков', path: '/home/user/Documents/Claude Code/Проекты/demo-map', isStarred: false },
];

beforeEach(() => {
  apiMock.kabinaFiles.folder.mockImplementation(async (folderPath: string, options: { offset?: number; limit?: number } = {}) => {
    if (folderPath === ROOT) return jsonResponse(page(ROOT, [entry('docs', 'directory'), entry('node_modules', 'directory'), entry('README.md', 'file'), entry('deploy.sh', 'file')]));
    if (folderPath === `${ROOT}/node_modules`) {
      const offset = options.offset ?? 0;
      return jsonResponse(page(folderPath, bigFolder.slice(offset, offset + (options.limit ?? 200)), 450, offset));
    }
    if (folderPath === '/home/user/Documents/Claude Code/Проекты') return jsonResponse(page(folderPath, [entry('demo-site', 'directory', { path: ROOT })]));
    if (folderPath === `${ROOT}/docs`) return jsonResponse(page(folderPath, [entry('api', 'directory', { path: `${ROOT}/docs/api` }), entry('intro.md', 'file', { path: `${ROOT}/docs/intro.md` })]));
    if (folderPath === `${ROOT}/docs/api`) return jsonResponse(page(folderPath, [entry('routes.md', 'file', { path: `${ROOT}/docs/api/routes.md` })]));
    return jsonResponse(page(folderPath, [], 7));
  });
  apiMock.git.status.mockImplementation(async () => plainResponse({ branch: 'main', modified: ['deploy.sh'], added: [], untracked: [] }));
  apiMock.home.overview.mockImplementation(async () => jsonResponse({ activity: [] }));
  apiMock.readFile.mockImplementation(async () => plainResponse({ content: '# Сайт клиента\n\nСайт и кабинет.\n\n## Запуск\n\n- ./deploy.sh' }));
});

afterEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
});

function LocationProbe() {
  const location = useLocation();
  return <span data-testid="where">{location.pathname}</span>;
}

async function flush(ms = 0) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function renderFiles(url = '/files?project=p-zag', routeProjectId: string | null = 'p-zag') {
  const { FilesScreen } = await import('@/modules/kabina-files');
  render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="/files" element={<FilesScreen projects={PROJECTS} routeProjectId={routeProjectId} />} />
        <Route path="*" element={<LocationProbe />} />
      </Routes>
    </MemoryRouter>,
  );
  await flush();
  await flush();
}

test('the project opens with its README previewed, git marks and the disk', async () => {
  await renderFiles();
  assert.ok(screen.getByRole('heading', { level: 1, name: 'demo-site' }));
  assert.ok(screen.getByText('1 изменение не закоммичено'));
  assert.ok(screen.getByText('/ 80 ГБ', { exact: false }));
  const tree = screen.getByRole('tree');
  assert.ok(within(tree).getByText('изменён, не закоммичен'), 'deploy.sh carries the M mark');
  assert.ok(screen.getByRole('heading', { level: 3, name: 'Сайт клиента' }), 'README rendered as Markdown');
  assert.ok(screen.getByText('скрыто 1: .env'));
});

test('«Скрытые» reloads the tree with hidden=1 instead of emptying it', async () => {
  await renderFiles();
  apiMock.kabinaFiles.folder.mockClear();
  fireEvent.click(screen.getByRole('button', { name: 'Скрытые' }));
  await flush();
  await flush();
  const rootCalls = apiMock.kabinaFiles.folder.mock.calls.filter((call) => call[0] === ROOT);
  assert.ok(rootCalls.some((call) => call[1]?.hidden === true), 'the open folder is asked again with hidden files');
  assert.ok(within(screen.getByRole('tree')).getByText('README.md'), 'the tree is not left empty');
});

test('a big folder loads 200 at a time and says how many are left (no silent cut)', async () => {
  await renderFiles();
  fireEvent.click(screen.getByRole('treeitem', { name: /node_modules/ }));
  await flush();
  assert.ok(screen.getByText('показано 200 из 450'));
  fireEvent.click(screen.getByRole('button', { name: 'показать ещё 200' }));
  await flush();
  assert.ok(screen.getByText('показано 400 из 450'));
  fireEvent.click(screen.getByRole('button', { name: 'показать ещё 50' }));
  await flush();
  assert.ok(screen.getByText('показаны все 450'));
  assert.equal(apiMock.kabinaFiles.folder.mock.calls.filter((call) => call[0] === `${ROOT}/node_modules`).length, 3);
});

test('«В архив» moves the file through the server and «Вернуть» brings it back', async () => {
  await renderFiles();
  apiMock.kabinaFiles.archive.mockImplementation(async () => jsonResponse({ originalPath: `${ROOT}/deploy.sh`, archivedPath: '/home/user/.claude/archive/files/2026-10-26/demo-site/deploy.sh' }));
  apiMock.kabinaFiles.restore.mockImplementation(async () => jsonResponse({ restoredPath: `${ROOT}/deploy.sh` }));
  apiMock.readFile.mockImplementation(async () => plainResponse({ content: '#!/usr/bin/env bash\nset -e' }));

  fireEvent.click(screen.getByRole('treeitem', { name: /deploy\.sh/ }));
  await flush();
  fireEvent.click(screen.getByRole('button', { name: 'В архив' }));
  await flush();
  assert.deepEqual(apiMock.kabinaFiles.archive.mock.calls[0], ['p-zag', `${ROOT}/deploy.sh`]);
  assert.ok(screen.getByText('перенесён в', { exact: false }));
  fireEvent.click(screen.getByRole('button', { name: 'Вернуть' }));
  await flush();
  assert.deepEqual(apiMock.kabinaFiles.restore.mock.calls[0], ['p-zag', '/home/user/.claude/archive/files/2026-10-26/demo-site/deploy.sh', `${ROOT}/deploy.sh`]);
});

test('«Скачать» of a file gone from the server says so instead of saving the error as the file', async () => {
  await renderFiles();
  apiMock.readFileBlob.mockImplementation(async () => new Response(JSON.stringify({ error: 'File not found' }), { status: 404 }));
  const createUrl = vi.fn(() => 'blob:x');
  const originalCreate = URL.createObjectURL;
  URL.createObjectURL = createUrl;
  try {
    fireEvent.click(screen.getByRole('button', { name: /Скачать/ }));
    await flush();
    assert.equal(createUrl.mock.calls.length, 0, 'no download of the error body');
    assert.equal(screen.getByRole('alert').textContent, 'Файла больше нет на сервере.');
  } finally {
    URL.createObjectURL = originalCreate;
  }
});

test('a recent file of another project opens in that project, unfolded and previewed', async () => {
  const nested = entry('routes.md', 'file', { path: `${ROOT}/docs/api/routes.md` });
  window.localStorage.setItem('mirage.kabina.files.recent', JSON.stringify([{ entry: nested, projectId: 'p-zag', projectName: 'demo-site', at: Date.now() }]));
  apiMock.readFile.mockImplementation(async () => plainResponse({ content: '# Маршруты API' }));
  const { FilesScreen } = await import('@/modules/kabina-files');
  // As in the app: the project comes from the address, so a navigation re-roots the screen.
  function FromAddress() {
    const [params] = useSearchParams();
    return <FilesScreen projects={PROJECTS} routeProjectId={params.get('project')} />;
  }
  render(
    <MemoryRouter initialEntries={['/files?project=p-map']}>
      <Routes><Route path="/files" element={<FromAddress />} /></Routes>
    </MemoryRouter>,
  );
  await flush();
  fireEvent.click(screen.getByRole('button', { name: /^routes\.md/ }));
  await flush();
  await flush();
  await flush();
  const tree = screen.getByRole('tree', { name: 'Файлы: demo-site' });
  const selected = within(tree).getByRole('treeitem', { selected: true });
  assert.match(selected.textContent ?? '', /^routes\.md/, 'the nested file is selected, not the README');
  assert.ok(screen.getByRole('heading', { level: 1 + 2, name: 'Маршруты API' }));
});

test('«Спросить Claude про файл» opens the project chat with the @-link typed in', async () => {
  await renderFiles();
  fireEvent.change(screen.getByLabelText('СПРОСИТЬ CLAUDE ПРО ФАЙЛ'), { target: { value: 'Что поменялось?' } });
  fireEvent.click(screen.getByRole('button', { name: 'Отправить вопрос Claude' }));
  await flush();
  assert.deepEqual(drafts.writeDraftText.mock.calls[0], ['project:p-zag', '@README.md Что поменялось?']);
  assert.equal(screen.getByTestId('where').textContent, '/p/p-zag');
});

test('a .env file is never read for the preview', async () => {
  apiMock.kabinaFiles.folder.mockImplementation(async () => jsonResponse(page(ROOT, [entry('.env', 'file')])));
  await renderFiles();
  fireEvent.click(screen.getByRole('treeitem', { name: /\.env/ }));
  await flush();
  assert.ok(screen.getByText('БЕЗ ПРЕВЬЮ · СЕКРЕТЫ'));
  assert.equal(apiMock.readFile.mock.calls.length, 0);
  assert.equal(apiMock.readFileBlob.mock.calls.length, 0);
});

test('?file= (relative to the project) opens the tree down to the file and previews it', async () => {
  apiMock.readFile.mockImplementation(async () => plainResponse({ content: '# Маршруты API' }));
  await renderFiles('/files?project=p-zag&file=docs%2Fapi%2Froutes.md');
  await flush();
  const tree = screen.getByRole('tree');
  const row = within(tree).getByRole('treeitem', { name: /routes\.md/ });
  assert.equal(row.getAttribute('aria-selected'), 'true');
  assert.equal(within(tree).getByRole('treeitem', { name: /^.*docs/ }).getAttribute('aria-expanded'), 'true');
  assert.ok(apiMock.readFile.mock.calls.length > 0, 'the preview asked for the file');
  assert.ok(screen.getByRole('heading', { level: 3, name: 'Маршруты API' }));
});

test('?file= with an absolute path works without ?project=, and a missing file leaves the tree as usual', async () => {
  apiMock.readFile.mockImplementation(async () => plainResponse({ content: '# Вступление' }));
  await renderFiles(`/files?file=${encodeURIComponent(`${ROOT}/docs/intro.md`)}`, null);
  await flush();
  assert.equal(within(screen.getByRole('tree')).getByRole('treeitem', { name: /intro\.md/ }).getAttribute('aria-selected'), 'true');
});

test('?file= pointing at nothing does not break the screen', async () => {
  await renderFiles('/files?project=p-zag&file=docs%2Fnope.md');
  await flush();
  assert.ok(within(screen.getByRole('tree')).getByRole('treeitem', { name: /deploy\.sh/ }));
});

test('phone: no preview column; a file picked by hand opens the preview sheet', async () => {
  const original = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query.includes('max-width: 720px'), media: query, onchange: null,
    addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
  })) as typeof window.matchMedia;
  try {
    await renderFiles();
    // The README chosen on entry does not pop a sheet over the tree.
    assert.equal(screen.queryByRole('dialog', { name: 'ПРЕВЬЮ' }), null);
    assert.equal(screen.queryByRole('heading', { level: 2, name: 'ПРЕВЬЮ' }), null);
    fireEvent.click(within(screen.getByRole('tree')).getByRole('treeitem', { name: /deploy\.sh/ }));
    await flush();
    const sheet = screen.getByRole('dialog', { name: 'ПРЕВЬЮ' });
    assert.ok(within(sheet).getByText('deploy.sh'));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Закрыть' }));
    assert.equal(screen.queryByRole('dialog', { name: 'ПРЕВЬЮ' }), null);
  } finally {
    window.matchMedia = original;
  }
});

test('while the project list is loading, no /root page is read and no «Сервер» root flashes', async () => {
  const { FilesScreen } = await import('@/modules/kabina-files');
  const tree = (projects: KabinaProjectRef[], isLoadingProjects: boolean) => (
    <MemoryRouter initialEntries={['/files']}>
      <Routes>
        <Route path="/files" element={<FilesScreen projects={projects} routeProjectId={null} isLoadingProjects={isLoadingProjects} />} />
      </Routes>
    </MemoryRouter>
  );
  const view = render(tree([], true));
  await flush();
  await flush();
  assert.equal(apiMock.kabinaFiles.folder.mock.calls.some(([folderPath]) => folderPath === '~'), false);

  // The list arrived: the tree opens in the projects folder straight away.
  view.rerender(tree(PROJECTS, false));
  await flush();
  await flush();
  const pages = apiMock.kabinaFiles.folder.mock.calls
    .filter(([, options]) => (options as { limit?: number } | undefined)?.limit !== 1)
    .map(([folderPath]) => folderPath);
  assert.deepEqual([...new Set(pages)], ['/home/user/Documents/Claude Code/Проекты']);
});

test('right-click opens the row menu; «Новый файл здесь» creates a file in that folder', async () => {
  await renderFiles();
  apiMock.createFile.mockImplementation(async () => plainResponse({ success: true }));
  fireEvent.contextMenu(screen.getByRole('treeitem', { name: /docs/ }), { clientX: 40, clientY: 60 });
  const menu = screen.getByRole('menu', { name: 'Действия: docs' });
  assert.ok(within(menu).getByRole('menuitem', { name: 'Переместить в…' }));
  fireEvent.click(within(menu).getByRole('menuitem', { name: 'Новый файл здесь' }));
  assert.equal(screen.queryByRole('menu'), null, 'the menu closes on a choice');
  const field = screen.getByLabelText('НОВЫЙ ФАЙЛ В docs/');
  fireEvent.change(field, { target: { value: 'план.md' } });
  fireEvent.keyDown(field, { key: 'Enter' });
  await flush();
  assert.deepEqual(apiMock.createFile.mock.calls[0], ['p-zag', { path: `${ROOT}/docs`, type: 'file', name: 'план.md' }]);
});

test('Ctrl-click ticks rows; «Переместить в…» sends them to the folder picked in the window', async () => {
  await renderFiles();
  apiMock.kabinaFiles.transfer.mockImplementation(async () => jsonResponse({ mode: 'move', items: [{ from: `${ROOT}/README.md`, to: `${ROOT}/docs/README.md` }, { from: `${ROOT}/deploy.sh`, to: `${ROOT}/docs/deploy.sh` }], unchanged: 0 }));
  fireEvent.click(screen.getByRole('treeitem', { name: /README\.md/ }), { ctrlKey: true });
  fireEvent.click(screen.getByRole('treeitem', { name: /deploy\.sh/ }), { ctrlKey: true });
  const bar = screen.getByRole('toolbar', { name: 'Действия с выбранным' });
  assert.ok(within(bar).getByText('ВЫБРАНО 2'));
  fireEvent.click(within(bar).getByRole('button', { name: /Переместить в…/ }));
  await flush();
  const dialog = screen.getByRole('dialog', { name: 'ПЕРЕМЕСТИТЬ В…' });
  fireEvent.click(within(within(dialog).getByRole('group', { name: 'Папки внутри' })).getByRole('button', { name: /docs/ }));
  await flush();
  fireEvent.click(within(dialog).getByRole('button', { name: 'Переместить сюда' }));
  await flush();
  assert.deepEqual(apiMock.kabinaFiles.transfer.mock.calls[0], ['p-zag', { paths: [`${ROOT}/README.md`, `${ROOT}/deploy.sh`], toProjectId: 'p-zag', toFolder: `${ROOT}/docs`, mode: 'move' }]);
  assert.ok(screen.getByText('Перенесено 2 объекта в docs/'));
  assert.equal(screen.queryByRole('toolbar', { name: 'Действия с выбранным' }), null, 'the selection is cleared');
});

test('a download shows its progress at the bottom; «Отмена» stops it', async () => {
  await renderFiles();
  const stream: { pushRest: (() => void) | null } = { pushRest: null };
  apiMock.readFileBlob.mockImplementation(async (_projectId: string, _path: string, options: { signal?: AbortSignal } = {}) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(600));
        stream.pushRest = () => controller.enqueue(new Uint8Array(600));
        options.signal?.addEventListener('abort', () => controller.error(new DOMException('cancelled', 'AbortError')));
      },
    });
    return new Response(body, { status: 200 });
  });
  const createUrl = vi.fn(() => 'blob:x');
  const originalCreate = URL.createObjectURL;
  URL.createObjectURL = createUrl;
  try {
    fireEvent.contextMenu(screen.getByRole('treeitem', { name: /deploy\.sh/ }), { clientX: 10, clientY: 10 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Скачать' }));
    await flush(200);
    const bar = screen.getByRole('progressbar', { name: 'Скачивание deploy.sh' });
    assert.equal(bar.getAttribute('aria-valuenow'), '50', 'half of the 1200 bytes the tree knows about');
    assert.ok(screen.getByText(/50 % · 600 Б из 1,2 КБ/));
    stream.pushRest?.();
    fireEvent.click(screen.getByRole('button', { name: 'Отмена' }));
    await flush();
    assert.equal(screen.queryByRole('progressbar'), null, 'the plate goes away');
    assert.equal(createUrl.mock.calls.length, 0, 'nothing is saved');
    assert.ok(screen.getByText('Скачивание deploy.sh отменено'));
  } finally {
    URL.createObjectURL = originalCreate;
  }
});

test('the preview\'s «Скачать» fills with the progress itself; a second tap cancels', async () => {
  await renderFiles();
  apiMock.readFileBlob.mockImplementation(async (_projectId: string, _path: string, options: { signal?: AbortSignal } = {}) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(300));
        options.signal?.addEventListener('abort', () => controller.error(new DOMException('cancelled', 'AbortError')));
      },
    });
    return new Response(body, { status: 200 });
  });
  fireEvent.click(screen.getByRole('treeitem', { name: /deploy\.sh/ }));
  await flush();
  fireEvent.click(screen.getByRole('button', { name: /^Скачать$/ }));
  await flush(200);
  const button = screen.getByRole('button', { name: /Скачивается deploy\.sh: 25 %/ });
  assert.equal(screen.queryByRole('progressbar'), null, 'no plate at the bottom: the button shows it');
  fireEvent.click(button);
  await flush();
  assert.ok(screen.getByRole('button', { name: /^Скачать$/ }), 'back to «Скачать»');
  assert.equal(screen.getByRole('alert').textContent, 'Скачивание отменено.');
});

test('«Загрузить сюда» in a folder\'s menu uploads into that folder, not the current one', async () => {
  await renderFiles();
  apiMock.kabinaFiles.upload.mockImplementation(async () => plainResponse({ uploadedCount: 1 }));
  fireEvent.contextMenu(screen.getByRole('treeitem', { name: /docs/ }), { clientX: 10, clientY: 10 });
  fireEvent.click(screen.getByRole('menuitem', { name: 'Загрузить сюда' }));
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  const file = new File(['x'], 'план.txt', { type: 'text/plain' });
  fireEvent.change(input, { target: { files: [file] } });
  await flush();
  const form = apiMock.kabinaFiles.upload.mock.calls[0][1] as FormData;
  assert.equal(form.get('targetPath'), `${ROOT}/docs`);
});

test('an upload shows the bytes sent at the bottom, then «Сохраняю…»; «Отмена» stops it', async () => {
  await renderFiles();
  const sending: { report: ((sent: number, total: number) => void) | null } = { report: null };
  apiMock.kabinaFiles.upload.mockImplementation((_projectId: string, _form: FormData, options: {
    onProgress?: (sent: number, total: number) => void;
    signal?: AbortSignal;
  } = {}) => new Promise((_resolve, reject) => {
    sending.report = options.onProgress ?? null;
    options.signal?.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')));
  }));
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [new File([new Uint8Array(1200)], 'фото.jpg')] } });
  await flush();
  act(() => sending.report?.(600, 1200));
  const bar = screen.getByRole('progressbar', { name: 'Загрузка фото.jpg' });
  assert.equal(bar.getAttribute('aria-valuenow'), '50');
  assert.ok(screen.getByText(/50 % · 600 Б из 1,2 КБ/));
  assert.ok(screen.getByRole('button', { name: /Загружаю…/ }), 'the header button says it is busy');
  act(() => sending.report?.(1200, 1200));
  assert.ok(screen.getByText('Сохраняю на сервере…'), 'all sent: the server is still writing');
  fireEvent.click(screen.getByRole('button', { name: 'Отмена' }));
  await flush();
  assert.equal(screen.queryByRole('progressbar'), null, 'the plate goes away');
  assert.ok(screen.getByText('Загрузка отменена'));
});

test('a long press on a row opens its menu on a touch screen (no contextmenu on iPhone)', async () => {
  // jsdom has no PointerEvent: a MouseEvent that carries `pointerType` stands in for a finger.
  class TouchPointer extends MouseEvent {
    pointerType: string;
    constructor(type: string, init: MouseEventInit & { pointerType?: string } = {}) {
      super(type, init);
      this.pointerType = init.pointerType ?? 'mouse';
    }
  }
  vi.stubGlobal('PointerEvent', TouchPointer);
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    await renderFiles();
    const row = screen.getByRole('treeitem', { name: /deploy\.sh/ });
    fireEvent.pointerDown(row, { pointerType: 'touch', clientX: 20, clientY: 30 });
    act(() => {
      vi.advanceTimersByTime(600);
    });
    assert.ok(screen.getByRole('menu', { name: 'Действия: deploy.sh' }));
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

test('without ?project= (the tree opened from «Проекты») a folder of a project still takes uploads', async () => {
  apiMock.kabinaFiles.upload.mockImplementation(async () => plainResponse({ uploadedCount: 1 }));
  await renderFiles('/files', null);
  const docs = await screen.findByRole('treeitem', { name: /demo-site/ });
  fireEvent.contextMenu(docs, { clientX: 10, clientY: 10 });
  const upload = screen.getByRole('menuitem', { name: 'Загрузить сюда' }) as HTMLButtonElement;
  assert.equal(upload.disabled, false, 'the project folder is writable from the shared tree');
  fireEvent.click(upload);
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [new File(['x'], 'a.txt')] } });
  await flush();
  assert.equal(apiMock.kabinaFiles.upload.mock.calls[0][0], 'p-zag', 'sent through the project that holds the folder');
  assert.equal((apiMock.kabinaFiles.upload.mock.calls[0][1] as FormData).get('targetPath'), ROOT);
});
