import {
  expireAuthSession,
  getStoredAuthToken,
  storeAuthToken,
} from '@/shared/authToken';
import { IS_PLATFORM } from '@/shared/utils';
import { readVoiceConfig, voiceConfigHeaders } from '@/shared/voiceConfig';
import type { CalendarEventInput } from '@/shared/types';

// Headers are a plain record rather than the full `HeadersInit` union so the
// defaults below can be merged with a caller's headers by spreading.
export type ApiRequestOptions = Omit<RequestInit, 'headers'> & {
  headers?: Record<string, string>;
};

// Utility function for authenticated API calls
export const authenticatedFetch = (
  url: string,
  options: ApiRequestOptions = {},
): Promise<Response> => {
  const token = getStoredAuthToken();

  const defaultHeaders: Record<string, string> = {};

  // Only set Content-Type for non-FormData requests
  if (!(options.body instanceof FormData)) {
    defaultHeaders['Content-Type'] = 'application/json';
  }

  if (!IS_PLATFORM && token) {
    defaultHeaders['Authorization'] = `Bearer ${token}`;
  }

  return fetch(url, {
    ...options,
    // Every response here can carry X-Refreshed-Token or X-Auth-Error, and a
    // served-from-cache response replays the headers it was stored with. Those
    // headers describe one moment in one session, so they must never be reused:
    // a stale X-Refreshed-Token overwrote the current token with an expired one
    // on every start, which then got discarded as expired.
    cache: 'no-store',
    headers: {
      ...defaultHeaders,
      ...options.headers,
    },
  }).then((response) => {
    const refreshedToken = response.headers.get('X-Refreshed-Token');
    if (refreshedToken) {
      storeAuthToken(refreshedToken);
    }
    // Belt and braces for any path that still reaches a cached response: only a
    // real rejection ends the session. Note that a revalidated response surfaces
    // its stored status (typically 200), not the 304 from the wire, so the
    // header alone says nothing about the current request.
    if (response.status === 401 && response.headers.get('X-Auth-Error')) {
      expireAuthSession();
    }
    return response;
  }, (error: unknown) => {
    // Mirage: a network failure surfaces on screens as its message — «Failed to fetch» (Chrome),
    // «Load failed» (Safari). Same TypeError, Russian words; an abort passes through untouched.
    if (error instanceof TypeError) throw new TypeError('Нет связи с сервером');
    throw error;
  });
};

/** Watches and cancels an upload: `onProgress` gets the bytes sent out of the request's size. */
type UploadProgressOptions = {
  onProgress?: (sent: number, total: number) => void;
  signal?: AbortSignal;
};

// Mirage: fetch cannot report the bytes it has sent, so an upload with a progress bar goes
// through XMLHttpRequest — with the same token and session handling as `authenticatedFetch`.
// The answer comes back as a Response so `readApiJson` reads it like any other; `signal`
// aborts with an AbortError, a dropped connection fails with the same TypeError as fetch's.
const postFormWithProgress = (
  url: string,
  body: FormData,
  { onProgress, signal }: UploadProgressOptions = {},
): Promise<Response> =>
  new Promise((resolve, reject) => {
    const aborted = () => new DOMException('Загрузка отменена', 'AbortError');
    if (signal?.aborted) {
      reject(aborted());
      return;
    }
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    const token = getStoredAuthToken();
    if (!IS_PLATFORM && token) {
      xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    }
    if (onProgress) {
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) onProgress(event.loaded, event.total);
      };
    }
    const abort = () => xhr.abort();
    signal?.addEventListener('abort', abort, { once: true });
    const settle = () => signal?.removeEventListener('abort', abort);

    xhr.onload = () => {
      settle();
      const refreshedToken = xhr.getResponseHeader('X-Refreshed-Token');
      if (refreshedToken) {
        storeAuthToken(refreshedToken);
      }
      if (xhr.status === 401 && xhr.getResponseHeader('X-Auth-Error')) {
        expireAuthSession();
      }
      const contentType = xhr.getResponseHeader('Content-Type');
      // A Response with one of these statuses must not carry a body.
      const bodyless = [204, 205, 304].includes(xhr.status);
      resolve(new Response(bodyless ? null : xhr.responseText, {
        status: xhr.status,
        headers: contentType ? { 'Content-Type': contentType } : {},
      }));
    };
    xhr.onerror = () => {
      settle();
      reject(new TypeError('Нет связи с сервером'));
    };
    xhr.onabort = () => {
      settle();
      reject(aborted());
    };
    xhr.send(body);
  });

// ─── Request helpers ────────────────────────────────────────────────────────
// Every endpoint below goes through these so verb, JSON encoding and query
// serialization stay consistent across the whole frontend.

type QueryValue = string | number | boolean | null | undefined;

// Serializes a query object into `?a=1&b=2` (or an empty string). Empty and
// `false` values are dropped so optional flags can be passed unconditionally.
const query = (params: Record<string, QueryValue>): string => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === null || value === undefined || value === '' || value === false) {
      continue;
    }
    search.set(key, String(value));
  }
  const serialized = search.toString();
  return serialized ? `?${serialized}` : '';
};

/**
 * Reads a `{ success, error, details }` envelope response, throwing the server's
 * message when the request failed.
 *
 * Endpoints return a bare Response, so call sites unwrap it themselves. Most do
 * so in ways that differ deliberately (bare casts where the caller inspects the
 * payload, abort-aware reads in the git panel); this is the shared form for
 * callers that want a failed request to throw.
 */
export class ApiRequestError extends Error {
  readonly code?: string;
  readonly details?: unknown;
  readonly status: number;

  constructor(message: string, options: { code?: string; details?: unknown; status: number }) {
    super(message);
    this.name = 'ApiRequestError';
    this.code = options.code;
    this.details = options.details;
    this.status = options.status;
  }
}

/**
 * Reads a `{ success, error, details }` envelope response, throwing an
 * ApiRequestError carrying the server's machine-readable error code when one
 * is present. Accepts both legacy string envelopes (`error: 'message'`) and
 * the structured AppError envelope (`error: { code, message, details }`).
 */
export async function readApiJson<T>(response: Response): Promise<T> {
  // Mirage: a proxy error page (HTML 502) is not JSON — say so in Russian instead of «Unexpected token <».
  const data = await response.json().catch(() => {
    throw new ApiRequestError(`Сервер ответил ошибкой (${response.status})`, { status: response.status });
  });
  if (!response.ok || data.success === false) {
    const raw = data.error ?? data.details;
    const payload = raw && typeof raw === 'object' ? raw : {};
    // Mirage: the fallback is shown on Russian screens («Request failed (500)» was).
    const message = (typeof raw === 'string' ? raw : payload?.message) || data.details || `Сервер ответил ошибкой (${response.status})`;
    throw new ApiRequestError(message, {
      // Mirage: or top-level, beside a string `error` (File Tree upload's FILE_EXISTS).
      code: typeof payload?.code === 'string' ? payload.code : typeof data.code === 'string' ? data.code : undefined,
      details: payload?.details ?? data.details,
      status: response.status,
    });
  }
  return data as T;
}

/**
 * Picks the server's human-readable message out of a failed response body, or
 * null when it carries none. Accepts the legacy string envelope
 * (`error: 'message'`), the structured AppError envelope
 * (`error: { code, message, details }`) and a top-level `message`.
 *
 * The non-throwing counterpart of readApiJson, used by the auth and onboarding
 * screens because they show their own localized message when the server gives
 * none, by the plugins context for failed plugin list, install, update,
 * uninstall and toggle calls, which all answer with the structured envelope,
 * and by the chat drafts store to say why the server refused a queued message.
 */
export function readApiErrorMessage(body: unknown): string | null {
  if (!body || typeof body !== 'object') {
    return null;
  }

  const { error, message } = body as { error?: unknown; message?: unknown };
  const candidates = [
    error && typeof error === 'object' ? (error as { message?: unknown }).message : error,
    message,
  ];
  // The body is unchecked JSON: anything but a non-blank string is skipped, as
  // an object rendered as a React child throws and unmounts the screen.
  const readable = candidates.find(
    (candidate): candidate is string => typeof candidate === 'string' && candidate.trim() !== '',
  );
  return readable ?? null;
}

const get = (url: string, options: ApiRequestOptions = {}) => authenticatedFetch(url, options);

const withBody =
  (method: string) =>
    (url: string, body?: unknown, options: ApiRequestOptions = {}) =>
      authenticatedFetch(url, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        ...options,
      });

const post = withBody('POST');
const put = withBody('PUT');
const patch = withBody('PATCH');
const del = withBody('DELETE');

// ─── URL builders ───────────────────────────────────────────────────────────
// Exported for the consumers that cannot go through `authenticatedFetch`:
// `EventSource` and `XMLHttpRequest` need a bare URL.

/**
 * Persisted messages for one session. Omitting `limit` requests the whole
 * transcript; passing one always pairs it with an explicit offset so automatic
 * refreshes can never accidentally become an unbounded transcript request.
 */
export const sessionMessagesUrl = (
  sessionId: string,
  { limit = null, offset = 0 }: { limit?: number | null; offset?: number } = {},
): string => {
  const base = `/api/providers/sessions/${encodeURIComponent(sessionId)}/messages`;
  return limit === null || limit === undefined
    ? base
    : `${base}${query({ limit, offset: offset ?? 0 })}`;
};

const fileContentPath = (projectId: string, filePath: string) =>
  `/api/file-tree/projects/${projectId}/files/content${query({ path: filePath })}`;

const pluginAssetPath = (pluginName: string, assetFile: string) =>
  `/api/plugins/${encodeURIComponent(pluginName)}/assets/${encodeURIComponent(assetFile)}`;

// ─── API endpoints ──────────────────────────────────────────────────────────
// Every `/api/...` path the frontend talks to is declared here; components
// import a named method instead of assembling URLs of their own.

export const api = {
  // Auth endpoints (no token required)
  auth: {
    status: () => fetch('/api/auth/status'),
    // Mirage: `deviceToken` is the remembered-device token from a past 2FA step;
    // with it the server skips the code step for 30 days.
    login: (username: string, password: string, deviceToken?: string | null) => fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(deviceToken ? { username, password, deviceToken } : { username, password }),
    }),
    // Step two of a login with TOTP on (contract: AuthLoginResult in server/shared/types.ts).
    loginTwoFactor: (body: { challengeToken: string; code?: string; backupCode?: string; rememberDevice: boolean }) =>
      fetch('/api/auth/login/2fa', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    register: (username: string, password: string) => fetch('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    }),
    refresh: () => post('/api/auth/refresh'),
    user: () => get('/api/auth/user'),
    logout: () => post('/api/auth/logout'),
    // Mirage security: password, second factor, sign-ins and remembered devices.
    changePassword: (currentPassword: string, newPassword: string) =>
      post('/api/auth/change-password', { currentPassword, newPassword }),
    // `token`: the sign-in screen asks before the new session is published.
    twoFactorStatus: (token?: string) =>
      get('/api/auth/2fa/status', token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
    twoFactorSetup: (currentPassword: string) => post('/api/auth/2fa/setup', { currentPassword }),
    twoFactorEnable: (code: string) => post('/api/auth/2fa/enable', { code }),
    twoFactorDisable: (body: { currentPassword: string; code?: string; backupCode?: string }) =>
      post('/api/auth/2fa/disable', body),
    twoFactorBackupCodes: (currentPassword: string, code: string) =>
      post('/api/auth/2fa/backup-codes', { currentPassword, code }),
    // `token` lets the sign-in screen read the list before the new session is published.
    sessions: (token?: string) =>
      get('/api/auth/sessions', token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
    revokeSession: (sessionId: string) => del(`/api/auth/sessions/${encodeURIComponent(sessionId)}`),
    revokeOtherSessions: () => post('/api/auth/sessions/revoke-others'),
    trustedDevices: () => get('/api/auth/trusted-devices'),
    removeTrustedDevice: (deviceId: string) => del(`/api/auth/trusted-devices/${encodeURIComponent(deviceId)}`),
  },

  // Mirage settings screen (MirageSettings in server/shared/types.ts); PATCH takes any deep subset.
  mirageSettings: {
    get: () => get('/api/mirage-settings'),
    update: (patchBody: unknown) => patch('/api/mirage-settings', patchBody),
  },

  // Mirage: DeepSeek as the LLM behind Claude Code — the key (checked by DeepSeek before it
  // is saved; only its last four characters come back), its models and the balance.
  deepseek: {
    status: () => get('/api/deepseek'),
    saveKey: (key: string) => put('/api/deepseek/key', { key }),
    removeKey: () => del('/api/deepseek/key'),
    models: () => get('/api/deepseek/models'),
    balance: () => get('/api/deepseek/balance'),
    // The HUD of a DeepSeek dialog: the balance and USD spent in the dialog, today and this month.
    spend: (sessionId: string | null) => get(`/api/deepseek/spend${query({ sessionId })}`),
  },

  // Protected endpoints
  // config endpoint removed - no longer needed (frontend uses window.location)
  // After the projectName → projectId migration the path/query identifier is
  // the DB-assigned `projectId`; parameter names reflect that for clarity.
  projects: () => get('/api/projects'),
  archivedProjects: () => get('/api/projects/archived'),
  projectSessions: (
    projectId: string,
    { limit = 20, offset = 0 }: { limit?: number; offset?: number } = {},
    options: ApiRequestOptions = {},
  ) =>
    get(
      `/api/projects/${encodeURIComponent(projectId)}/sessions${query({ limit, offset })}`,
      options,
    ),
  projectTaskmaster: (projectId: string) =>
    get(`/api/projects/${encodeURIComponent(projectId)}/taskmaster`),
  renameProject: (projectId: string, displayName: string) =>
    put(`/api/projects/${projectId}/rename`, { displayName }),
  restoreProject: (projectId: string) =>
    post(`/api/projects/${encodeURIComponent(projectId)}/restore`),
  // `hardDelete` => server `?force=true` (remove DB row + Claude *.jsonl + sessions rows for path).
  deleteProject: (projectId: string, hardDelete = false) =>
    del(`/api/projects/${projectId}${query({ force: hardDelete })}`),
  createProject: (projectData: unknown) => post('/api/projects/create-project', projectData),
  // Mirage (Б18): checks a folder for the «Новый проект» wizard without creating anything.
  projectPathCheck: (projectPath: string, options: ApiRequestOptions = {}) =>
    get(`/api/projects/validate-path${query({ path: projectPath })}`, options),
  migrateLegacyProjectStars: (projectIds: string[]) =>
    post('/api/projects/migrate-legacy-stars', { projectIds }),
  toggleProjectStar: (projectId: string) =>
    post(`/api/projects/${encodeURIComponent(projectId)}/toggle-star`),
  // A clone is two requests: the details (GitHub token included) go in this
  // POST body, and the returned `cloneId` is all the progress stream's URL
  // carries — URLs land in access logs, proxy logs and browser history.
  startProjectClone: (cloneRequest: {
    path: string;
    githubUrl: string;
    githubTokenId: number | null;
    newGithubToken: string | null;
  }) => post('/api/projects/clone', cloneRequest),
  // EventSource cannot send an Authorization header, so the token rides along as
  // a query parameter on the streaming endpoints below.
  cloneProjectProgressUrl: ({ cloneId }: { cloneId: string }) =>
    `/api/projects/clone-progress${query({ cloneId, token: getStoredAuthToken() })}`,
  searchConversationsUrl: (searchQuery: string, limit = 50) =>
    `/api/providers/search/sessions${query({
      q: searchQuery,
      limit,
      token: getStoredAuthToken(),
    })}`,

  // Session endpoints. Provider/project metadata are resolved by the backend
  // from the session id.
  // Session deletion mirrors project deletion:
  // - default: archive only (`isArchived = 1`)
  // - hardDelete: remove the row and, by default, its persisted transcript file
  deleteSession: (sessionId: string, hardDelete = false) =>
    del(`/api/providers/sessions/${sessionId}${query({ force: hardDelete })}`),
  getArchivedSessions: () => get('/api/providers/sessions/archived'),
  // Resolves one session (by app id or provider-native id) to its metadata and
  // owning project — used when a /session/<id> URL isn't in loaded payloads.
  sessionDetails: (sessionId: string) =>
    get(`/api/providers/sessions/${encodeURIComponent(sessionId)}`),
  runningSessions: () => get('/api/providers/sessions/running'),
  recentConversations: ({ limit = 40, offset = 0 }: { limit?: number; offset?: number } = {}) =>
    get(`/api/providers/sessions/recent${query({ limit, offset })}`),
  providerSessionId: (sessionId: string) =>
    get(`/api/providers/sessions/${encodeURIComponent(sessionId)}/provider-id`),
  restoreSession: (sessionId: string) => post(`/api/providers/sessions/${sessionId}/restore`),
  // Creates an independent session holding this one's conversation up to
  // `upToAnchorId` (all of it when omitted). The source is left untouched.
  forkSession: (sessionId: string, body: { upToAnchorId?: string; title?: string } = {}) =>
    post(`/api/providers/sessions/${encodeURIComponent(sessionId)}/fork`, body),
  renameSession: (sessionId: string, summary: string) =>
    put(`/api/providers/sessions/${sessionId}`, { summary }),
  // What one agent of a workflow run did, read from its transcript on demand
  // when its row in the workflow card is opened.
  workflowAgentActivity: (sessionId: string, runId: string, agentId: string) =>
    get(`/api/providers/sessions/${encodeURIComponent(sessionId)}/workflows/${encodeURIComponent(runId)}/agents/${encodeURIComponent(agentId)}`),

  // Scheduled messages: send a message to a session at a future time.
  scheduledMessages: {
    list: (sessionId?: string) =>
      get(`/api/scheduled-messages${sessionId ? query({ sessionId }) : ''}`),
    create: (body: { sessionId: string; content: string; scheduledFor: string; options?: unknown }) =>
      post('/api/scheduled-messages', body),
    cancel: (id: string) => del(`/api/scheduled-messages/${encodeURIComponent(id)}`),
  },

  // Mirage home screen. `tzOffset` is the panel zone's offset (`panelTimezoneOffset()`,
  // signed like getTimezoneOffset()), so the activity strip counts days on the panel's calendar.
  home: {
    overview: (tzOffset: number) => get(`/api/home/overview${query({ tzOffset })}`),
    // Served from a one-minute server cache; the OAuth token never reaches the browser.
    limits: () => get('/api/home/limits'),
    // The «Сервер» widget: load, memory, disk, uptime, listed services (10 s server cache).
    server: () => get('/api/home/server'),
    // «Все проекты»: every project (archived too) with stats and folder suggestions.
    projects: (tzOffset: number) => get(`/api/home/projects${query({ tzOffset })}`),
    // The wizard's file count and branch for a typed folder (null outside the workspace).
    folderInfo: (folderPath: string, options: ApiRequestOptions = {}) =>
      get(`/api/home/folder-info${query({ path: folderPath })}`, options),
  },

  // Mirage «Агенты»: snapshot of every live agent tree. Updates and actions go
  // over the chat websocket (`agents.subscribe`, `agents.stop`, `agents.permission`).
  agentsLive: {
    snapshot: () => get('/api/agents/live'),
  },
  // Mirage ⌘K search and «/» menu. `types` narrows the groups, `limit` is per group (max 50);
  // `projectId` scopes the command catalog to the open project's own commands and skills.
  search: (
    searchQuery: string,
    { types, limit, projectId }: { types?: string[]; limit?: number; projectId?: string | null } = {},
    options: ApiRequestOptions = {},
  ) => get(`/api/search${query({ q: searchQuery, types: types?.join(','), limit, projectId })}`, options),
  commandsCatalog: (projectId?: string | null, options: ApiRequestOptions = {}) =>
    get(`/api/commands/catalog${query({ projectId })}`, options),
  // Context window of one session (`{ success, data }` envelope); cached 10 s on the server.
  contextUsage: (sessionId: string, options: ApiRequestOptions = {}) =>
    get(`/api/context/${encodeURIComponent(sessionId)}`, options),
  // Queues `/compact` to run after the session's current turn.
  compactSession: (sessionId: string) => post(`/api/context/${encodeURIComponent(sessionId)}/compact`),
  // Mirage «Кабина» chat: the session's context window (`fresh` skips the
  // 10-second server cache), "compact after this turn", its Artifacts and the
  // slash-command catalog of the «/» menu.
  sessionContext: {
    read: (sessionId: string, fresh = false) =>
      get(`/api/context/${encodeURIComponent(sessionId)}${fresh ? query({ fresh: 1 }) : ''}`),
    queueCompact: (sessionId: string) => post(`/api/context/${encodeURIComponent(sessionId)}/compact`),
    cancelCompact: (sessionId: string) => del(`/api/context/${encodeURIComponent(sessionId)}/compact`),
  },
  artifacts: {
    listForSession: (sessionId: string) => get(`/api/sessions/${encodeURIComponent(sessionId)}/artifacts`),
    // The frame URL (with a short-lived ticket) for `<iframe sandbox="allow-scripts">`.
    viewTicket: (artifactId: string, params: { version?: string | null; sessionId?: string | null }) =>
      get(`/api/artifacts/${encodeURIComponent(artifactId)}/view${query({
        version: params.version ?? undefined,
        sessionId: params.sessionId ?? undefined,
        format: 'json',
      })}`),
  },
  commandCatalog: (projectId: string | null) =>
    get(`/api/commands/catalog${projectId ? query({ projectId }) : ''}`),
  // Chat context: the session transcript's size on disk («Большая сессия», DarkStates L4).
  contextSize: (sessionId: string) => get(`/api/context/${encodeURIComponent(sessionId)}/size`),

  // Mirage calendar (DarkCalendar): own events, scheduled messages, server timers,
  // phrase parsing, «prepare» and the Google Calendar sync. `tz` is the browser zone.
  calendar: {
    events: (params: { from: string; to: string; tz: string; type?: string; project?: string }) =>
      get(`/api/calendar/events${query(params)}`),
    create: (body: CalendarEventInput) => post('/api/calendar/events', body),
    update: (id: string, body: CalendarEventInput) => patch(`/api/calendar/events/${encodeURIComponent(id)}`, body),
    // On an occurrence (`<series>@<start>`) `scope` picks «Только это» (default) or «Вся серия».
    remove: (id: string, scope?: 'occurrence' | 'series') =>
      del(`/api/calendar/events/${encodeURIComponent(id)}${scope ? query({ scope }) : ''}`),
    done: (id: string, done: boolean) => post(`/api/calendar/events/${encodeURIComponent(id)}/done`, { done }),
    reschedule: (id: string, body: {
      preset?: 'plus30m' | 'plus1h' | 'tomorrow'; startsAt?: string; shiftMinutes?: number; scope?: 'occurrence' | 'series';
    }) =>
      post(`/api/calendar/events/${encodeURIComponent(id)}/reschedule`, body),
    prepare: (id: string, body: { tz: string; projectId?: string | null }) =>
      post(`/api/calendar/events/${encodeURIComponent(id)}/prepare`, body),
    parse: (text: string, tz: string) => post('/api/calendar/parse', { text, tz }),
    syncStatus: () => get('/api/calendar/sync-status'),
    syncNow: () => post('/api/calendar/sync'),
    timerJournal: (unit: string) => get(`/api/calendar/timers/${encodeURIComponent(unit)}/journal`),
    // The voice overlay (kabina-voice) creates and undoes events with these untyped twins.
    createEvent: (input: unknown) => post('/api/calendar/events', input),
    deleteEvent: (eventId: string) => del(`/api/calendar/events/${encodeURIComponent(eventId)}`),
  },

  // Workspace file tree
  readFile: (projectId: string, filePath: string) =>
    get(`/api/file-tree/projects/${projectId}/file${query({ filePath })}`),
  // Raw bytes for a workspace file. The endpoint requires the auth header, so
  // media call sites fetch a blob through here instead of using a bare `src`.
  readFileBlob: (projectId: string, filePath: string, options: ApiRequestOptions = {}) =>
    get(fileContentPath(projectId, filePath), options),
  saveFile: (projectId: string, filePath: string, content: string) =>
    put(`/api/file-tree/projects/${projectId}/file`, { filePath, content }),
  getFiles: (projectId: string, options: ApiRequestOptions = {}) =>
    get(`/api/file-tree/projects/${projectId}/files${query({ respectGitignore: true })}`, options),

  // File operations
  createFile: (
    projectId: string,
    { path, type, name }: { path: string; type: string; name: string },
  ) => post(`/api/file-tree/projects/${projectId}/files/create`, { path, type, name }),

  renameFile: (projectId: string, { oldPath, newName }: { oldPath: string; newName: string }) =>
    put(`/api/file-tree/projects/${projectId}/files/rename`, { oldPath, newName }),

  deleteFile: (projectId: string, { path, type }: { path: string; type: string }) =>
    del(`/api/file-tree/projects/${projectId}/files`, { path, type }),

  // Uploads with a progress bar go through XMLHttpRequest, which needs the URL.
  uploadFilesUrl: (projectId: string) =>
    `/api/file-tree/projects/${encodeURIComponent(projectId)}/files/upload`,

  // Mirage «Файлы» (DarkFiles): lazy folder pages, archive instead of delete, uploads.
  kabinaFiles: {
    folder: (
      folderPath: string,
      { offset = 0, limit = 200, hidden = false }: { offset?: number; limit?: number; hidden?: boolean } = {},
      options: ApiRequestOptions = {},
    ) => get(`/api/kabina-files/folder${query({ path: folderPath, offset, limit, hidden: hidden ? 1 : 0 })}`, options),
    archive: (projectId: string, targetPath: string) =>
      post(`/api/kabina-files/projects/${encodeURIComponent(projectId)}/archive`, { path: targetPath }),
    restore: (projectId: string, archivedPath: string, originalPath: string) =>
      post(`/api/kabina-files/projects/${encodeURIComponent(projectId)}/restore`, { archivedPath, originalPath }),
    // «Копировать в…» / «Переместить в…»: picked entries of a project into a folder of the same or another project.
    transfer: (projectId: string, body: { paths: string[]; toProjectId: string; toFolder: string; mode: 'copy' | 'move' }) =>
      post(`/api/kabina-files/projects/${encodeURIComponent(projectId)}/transfer`, body),
    // «Скачать zip»: the answer is the archive itself (or a JSON error).
    zip: (projectId: string, paths: string[], options: ApiRequestOptions = {}) =>
      post(`/api/kabina-files/projects/${encodeURIComponent(projectId)}/zip`, { paths }, options),
    // Same endpoint as the authors' tree; FormData keeps the multipart content type.
    // Sent through XMLHttpRequest, so the upload plate can show the bytes sent and cancel.
    upload: (projectId: string, formData: FormData, options: UploadProgressOptions = {}) =>
      postFormWithProgress(api.uploadFilesUrl(projectId), formData, options),
  },

  // Browse filesystem for project suggestions
  browseFilesystem: (dirPath: string | null = null) =>
    get(`/api/file-tree/browse-filesystem${query({ path: dirPath })}`),

  createFolder: (folderPath: string) => post('/api/file-tree/create-folder', { path: folderPath }),

  // Git endpoints. The `project` param carries the DB projectId post-migration.
  git: {
    status: (projectId: string, options: ApiRequestOptions = {}) =>
      get(`/api/git/status${query({ project: projectId })}`, options),
    diff: (projectId: string, filePath: string, options: ApiRequestOptions = {}) =>
      get(`/api/git/diff${query({ project: projectId, file: filePath })}`, options),
    commitDiff: (projectId: string, commit: string) =>
      get(`/api/git/commit-diff${query({ project: projectId, commit })}`),
    fileWithDiff: (projectId: string, filePath: string) =>
      get(`/api/git/file-with-diff${query({ project: projectId, file: filePath })}`),
    branches: (projectId: string, options: ApiRequestOptions = {}) =>
      get(`/api/git/branches${query({ project: projectId })}`, options),
    branchDiff: (projectId: string, base: string, options: ApiRequestOptions = {}) =>
      get(`/api/git/branch-diff${query({ project: projectId, base })}`, options),
    // `oldPath` is the pre-rename path of a renamed file so the server can diff the rename itself.
    branchDiffFile: (
      projectId: string,
      base: string,
      filePath: string,
      oldPath?: string,
      options: ApiRequestOptions = {},
    ) => get(`/api/git/branch-diff/file${query({ project: projectId, base, file: filePath, oldPath })}`, options),
    remoteStatus: (projectId: string) =>
      get(`/api/git/remote-status${query({ project: projectId })}`),
    commits: (
      projectId: string,
      { limit }: { limit?: number } = {},
      options: ApiRequestOptions = {},
    ) => get(`/api/git/commits${query({ project: projectId, limit })}`, options),
    checkout: (projectId: string, branch: string) =>
      post('/api/git/checkout', { project: projectId, branch }),
    createBranch: (projectId: string, branch: string) =>
      post('/api/git/create-branch', { project: projectId, branch }),
    deleteBranch: (projectId: string, branch: string, force = false) =>
      post('/api/git/delete-branch', { project: projectId, branch, force }),
    fetch: (projectId: string) => post('/api/git/fetch', { project: projectId }),
    pull: (projectId: string) => post('/api/git/pull', { project: projectId }),
    push: (projectId: string) => post('/api/git/push', { project: projectId }),
    publish: (projectId: string, branch: string) =>
      post('/api/git/publish', { project: projectId, branch }),
    discard: (projectId: string, file: string) =>
      post('/api/git/discard', { project: projectId, file }),
    deleteUntracked: (projectId: string, file: string) =>
      post('/api/git/delete-untracked', { project: projectId, file }),
    stage: (projectId: string, files: string[]) =>
      post('/api/git/stage', { project: projectId, files }),
    unstage: (projectId: string, files: string[]) =>
      post('/api/git/unstage', { project: projectId, files }),
    commit: (projectId: string, message: string, files: string[]) =>
      post('/api/git/commit', { project: projectId, message, files }),
    initialCommit: (projectId: string) => post('/api/git/initial-commit', { project: projectId }),
    init: (projectId: string) => post('/api/git/init', { project: projectId }),
    revertLocalCommit: (projectId: string) =>
      post('/api/git/revert-local-commit', { project: projectId }),
    generateCommitMessage: (projectId: string, files: string[], provider: string) =>
      post('/api/git/generate-commit-message', { project: projectId, files, provider }),
  },

  worktrees: {
    list: (projectId: string) => get(`/api/worktrees${query({ project: projectId })}`),
    create: (
      projectId: string,
      { branch, baseBranch }: { branch: string; baseBranch: string | null },
    ) => post('/api/worktrees/create', { project: projectId, branch, baseBranch }),
    open: (projectId: string, worktreePath: string) =>
      post('/api/worktrees/open', { project: projectId, worktreePath }),
    merge: (
      projectId: string,
      worktreePath: string,
      options: { squash?: boolean; message?: string; removeAfterMerge?: boolean },
    ) => post('/api/worktrees/merge', { project: projectId, worktreePath, ...options }),
    remove: (
      projectId: string,
      worktreePath: string,
      options: { force?: boolean; deleteBranch?: boolean },
    ) => post('/api/worktrees/remove', { project: projectId, worktreePath, ...options }),
  },

  // Provider (coding agent) endpoints — models, capabilities, sessions, MCP, skills.
  providers: {
    capabilities: () => get('/api/providers/capabilities'),
    authStatus: (provider: string) =>
      get(`/api/providers/${encodeURIComponent(provider)}/auth/status`),
    claudeSettingsPermissions: () => get('/api/providers/claude/settings-permissions'),

    models: (provider: string) => get(`/api/providers/${provider}/models`),
    createModel: (provider: string, input: unknown) =>
      post(`/api/providers/${provider}/models`, input),
    updateModel: (provider: string, recordId: string | number, input: unknown) =>
      patch(`/api/providers/${provider}/models/${recordId}`, input),
    deleteModel: (provider: string, recordId: string | number) =>
      del(`/api/providers/${provider}/models/${recordId}`),
    setCustomModelsOnly: (provider: string, enabled: boolean) =>
      put(`/api/providers/${provider}/models/custom-only`, { enabled }),

    createSession: (payload: {
      provider: string;
      projectPath: string;
      initialMessage?: unknown;
    }) => post('/api/providers/sessions', payload),
    sessionMessages: (
      sessionId: string,
      pagination: { limit?: number | null; offset?: number } = {},
      options: ApiRequestOptions = {},
    ) => get(sessionMessagesUrl(sessionId, pagination), options),
    sessionTokenUsage: (sessionId: string) =>
      get(`/api/providers/sessions/${encodeURIComponent(sessionId)}/token-usage`),
    sessionActiveModel: (provider: string, sessionId: string) =>
      get(`/api/providers/${provider}/sessions/${encodeURIComponent(sessionId)}/active-model`),
    setSessionActiveModel: (provider: string, sessionId: string, model: string) =>
      post(`/api/providers/${provider}/sessions/${encodeURIComponent(sessionId)}/active-model`, {
        model,
      }),
    setSessionActiveEffort: (provider: string, sessionId: string, effort: string) =>
      post(`/api/providers/${provider}/sessions/${encodeURIComponent(sessionId)}/active-effort`, {
        effort,
      }),

    mcpServers: (
      provider: string,
      { scope, workspacePath }: { scope: string; workspacePath?: string },
    ) => get(`/api/providers/${provider}/mcp/servers${query({ scope, workspacePath })}`),
    saveMcpServer: (provider: string, payload: unknown) =>
      post(`/api/providers/${provider}/mcp/servers`, payload),
    deleteMcpServer: (
      provider: string,
      serverName: string,
      { scope, workspacePath }: { scope: string; workspacePath?: string },
    ) =>
      del(
        `/api/providers/${provider}/mcp/servers/${encodeURIComponent(serverName)}${query({ scope, workspacePath })}`,
      ),
    saveGlobalMcpServer: (payload: unknown) => post('/api/providers/mcp/servers/global', payload),

    skills: (provider: string, { workspacePath }: { workspacePath?: string } = {}) =>
      get(`/api/providers/${encodeURIComponent(provider)}/skills${query({ workspacePath })}`),
    saveSkills: (provider: string, payload: unknown) =>
      post(`/api/providers/${provider}/skills`, payload),
  },

  // Slash commands
  commands: {
    // `projectPath` stays optional: a workspace without a resolved path omits
    // the field entirely, which is what the server expects.
    list: (projectPath: string | undefined) => post('/api/commands/list', { projectPath }),
    execute: (payload: unknown) => post('/api/commands/execute', payload),
  },

  // Chat attachments, stored globally under ~/.mirage/assets
  assets: {
    uploadFiles: (formData: FormData) =>
      authenticatedFetch('/api/assets/files', {
        method: 'POST',
        headers: {}, // Let browser set Content-Type for FormData
        body: formData,
      }),
    file: (storedName: string) => get(`/api/assets/files/${encodeURIComponent(storedName)}`),
    image: (filename: string, options: ApiRequestOptions = {}) =>
      get(`/api/assets/images/${encodeURIComponent(filename)}`, options),
  },

  // TaskMaster endpoints — all addressed by DB projectId post-migration.
  taskmaster: {
    // Update a task
    updateTask: (projectId: string, taskId: string | number, updates: unknown) =>
      put(`/api/taskmaster/update-task/${projectId}/${taskId}`, updates),

    tasks: (projectId: string) => get(`/api/taskmaster/tasks/${encodeURIComponent(projectId)}`),
    mcpStatus: () => get('/api/taskmaster/mcp-status'),
    installationStatus: () => get('/api/taskmaster/installation-status'),

    prdFiles: (projectId: string) => get(`/api/taskmaster/prd/${encodeURIComponent(projectId)}`),
    prdFile: (projectId: string, fileName: string) =>
      get(`/api/taskmaster/prd/${encodeURIComponent(projectId)}/${encodeURIComponent(fileName)}`),
    savePrd: (projectId: string, { fileName, content }: { fileName: string; content: string }) =>
      post(`/api/taskmaster/prd/${encodeURIComponent(projectId)}`, { fileName, content }),
  },

  // User endpoints
  user: {
    gitConfig: () => get('/api/user/git-config'),
    updateGitConfig: (gitName: string, gitEmail: string) =>
      post('/api/user/git-config', { gitName, gitEmail }),
    onboardingStatus: () => get('/api/user/onboarding-status'),
    completeOnboarding: () => post('/api/user/complete-onboarding'),

    // Preferences and chat drafts live server-side so they follow the user
    // from one device to another. `savePreferences` is a merge-patch: only the
    // keys it is given are written.
    preferences: () => get('/api/user/preferences'),
    savePreferences: (updates: Record<string, unknown>) =>
      patch('/api/user/preferences', updates),
    drafts: () => get('/api/user/drafts'),
    // Without `queuedMessage` only the text is written; the stored queued
    // message is left as it is.
    saveDraft: (scope: string, draft: { text: string; queuedMessage?: unknown }) =>
      put('/api/user/drafts', { scope, ...draft }),
    // Appends to the scope's queued message on the server and returns the
    // message that is now queued.
    appendQueuedMessage: (scope: string, queuedMessage: unknown) =>
      post('/api/user/drafts/queued-message', { scope, queuedMessage }),
    clearQueuedMessage: (scope: string) => del('/api/user/drafts/queued-message', { scope }),
  },

  // Server-side settings: API keys, stored credentials, notifications, web push
  settings: {
    apiKeys: () => get('/api/settings/api-keys'),
    createApiKey: (keyName: string) => post('/api/settings/api-keys', { keyName }),
    deleteApiKey: (keyId: string) => del(`/api/settings/api-keys/${keyId}`),
    toggleApiKey: (keyId: string, isActive: boolean) =>
      patch(`/api/settings/api-keys/${keyId}/toggle`, { isActive }),

    credentials: (type: string) => get(`/api/settings/credentials${query({ type })}`),
    createCredential: (payload: {
      credentialName: string;
      credentialType: string;
      credentialValue: string;
      description?: string;
    }) => post('/api/settings/credentials', payload),
    deleteCredential: (credentialId: string) => del(`/api/settings/credentials/${credentialId}`),
    toggleCredential: (credentialId: string, isActive: boolean) =>
      patch(`/api/settings/credentials/${credentialId}/toggle`, { isActive }),

    notificationPreferences: () => get('/api/settings/notification-preferences'),
    saveNotificationPreferences: (preferences: unknown) =>
      put('/api/settings/notification-preferences', preferences),

    push: {
      vapidPublicKey: () => get('/api/settings/push/vapid-public-key'),
      subscribe: (subscription: { endpoint?: string; keys?: unknown }) =>
        post('/api/settings/push/subscribe', subscription),
      unsubscribe: (endpoint: string) => post('/api/settings/push/unsubscribe', { endpoint }),
    },
  },

  plugins: {
    list: () => get('/api/plugins'),
    install: (url: string) => post('/api/plugins/install', { url }),
    uninstall: (name: string) => del(`/api/plugins/${encodeURIComponent(name)}`),
    update: (name: string) => post(`/api/plugins/${encodeURIComponent(name)}/update`),
    toggle: (name: string, enabled: boolean) =>
      put(`/api/plugins/${encodeURIComponent(name)}/enable`, { enabled }),
    // Plugin bundles/icons are fetched with auth headers and handed to the
    // browser as blobs, so a bare asset URL is never requested unauthenticated.
    asset: (pluginName: string, assetFile: string) => get(pluginAssetPath(pluginName, assetFile)),
    // Exposed so the icon cache can key on the resolved asset path.
    assetUrl: pluginAssetPath,
    rpc: (pluginName: string, method: string, path: string, body?: unknown) =>
      authenticatedFetch(
        `/api/plugins/${encodeURIComponent(pluginName)}/rpc/${String(path).replace(/^\//, '')}`,
        {
          method: method || 'GET',
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        },
      ),
  },

  browserUse: {
    status: () => get('/api/browser-use/status'),
    settings: () => get('/api/browser-use/settings'),
    saveSettings: (settings: unknown) => put('/api/browser-use/settings', settings),
    sessions: () => get('/api/browser-use/sessions'),
    stopSession: (sessionId: string) => post(`/api/browser-use/sessions/${sessionId}/stop`),
    deleteSession: (sessionId: string) => del(`/api/browser-use/sessions/${sessionId}`),
    installRuntime: () => post('/api/browser-use/runtime/install'),
  },

  voice: {
    health: () => get('/api/voice/health'),
    transcribe: (formData: FormData, headers: Record<string, string> = {}) =>
      authenticatedFetch('/api/voice/transcribe', {
        method: 'POST',
        headers,
        body: formData,
      }),
    tts: (text: string, options: ApiRequestOptions = {}) => post('/api/voice/tts', { text }, options),
    // Mirage: recognized phrase → action cards (DarkVoice «Понял»). `timeZone` is the
    // browser's, so «завтра в 11» means 11:00 where the user is.
    intent: (text: string, timeZone?: string) => post('/api/voice/intent', { text, timeZone }),
  },

  system: {
    update: () => post('/api/system/update'),
  },
};

// ---------------------------

//----------------- VOICE TRANSCRIPTION AND SPEECH ------------

/**
 * Builds a URL against the user's own OpenAI-compatible voice endpoint. Private to the
 * voice helpers below, which bypass the CloudCLI proxy when a base URL is configured.
 */
function voiceDirectUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/$/, '')}${path}`;
}

/**
 * Serializes the active voice configuration so callers can detect a settings change and
 * drop cached synthesized audio.
 */
export function voiceConfigSignature(): string {
  return JSON.stringify(readVoiceConfig());
}

/**
 * Transcribes recorded audio, posting directly to the user's configured OpenAI-compatible
 * endpoint when one is set and otherwise going through the CloudCLI voice proxy.
 */
export function transcribeVoice(blob: Blob, filename: string): Promise<Response> {
  const config = readVoiceConfig();
  const body = new FormData();

  if (config.baseUrl.trim()) {
    body.append('file', blob, filename);
    body.append('model', config.sttModel || 'whisper-1');
    return fetch(voiceDirectUrl(config.baseUrl.trim(), '/audio/transcriptions'), {
      method: 'POST',
      headers: config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {},
      body,
    });
  }

  body.append('audio', blob, filename);
  return api.voice.transcribe(body, voiceConfigHeaders());
}

/**
 * Synthesizes speech for the given text, using the user's configured OpenAI-compatible
 * endpoint when one is set and otherwise the CloudCLI voice proxy.
 */
export function synthesizeVoice(text: string, signal: AbortSignal): Promise<Response> {
  const config = readVoiceConfig();

  if (config.baseUrl.trim()) {
    return fetch(voiceDirectUrl(config.baseUrl.trim(), '/audio/speech'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: config.ttsModel || 'tts-1',
        voice: config.ttsVoice || 'alloy',
        input: text,
        ...(config.ttsFormat.trim() ? { response_format: config.ttsFormat.trim() } : {}),
      }),
      signal,
    });
  }

  return api.voice.tts(text, { headers: voiceConfigHeaders(), signal });
}
