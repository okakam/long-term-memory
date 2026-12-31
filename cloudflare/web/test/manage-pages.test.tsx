import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import type { DashboardViewResponse, MemoryViewResponse } from '@/lib/http/view-types';
import { DEFAULT_MAINTENANCE_SETTINGS } from '@/lib/maintenance/policy';
import type { Memory, MemorySummary } from '@/lib/memory/types';
import { loadDashboard } from '@/lib/telemetry/dashboard';

vi.mock('../src/firebase-client', () => ({
  establishSession: vi.fn(async () => undefined),
  signInWithGoogle: vi.fn(),
  signOutFirebase: vi.fn(async () => undefined),
  subscribeFirebaseAuth: vi.fn(() => () => undefined),
}));

import { me, open, respond } from './helpers';

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Fetch = ReturnType<typeof respond>;

const paths = (fetchMock: Fetch) => fetchMock.mock.calls.map(([path]) => path);
const href = (element: Element) => element.getAttribute('href');
const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
const type = (label: string, value: string) => fireEvent.change(field(label), { target: { value } });

/** 指定したmethodのrequestを、呼んだ順に返す。 */
function sent(fetchMock: Fetch, method: string) {
  return fetchMock.mock.calls
    .filter(([, init]) => init?.method === method)
    .map(([url, init]) => ({ url, body: init?.body ? JSON.parse(String(init.body)) as unknown : undefined }));
}

function memory(name: string, fields: Partial<Memory> = {}): Memory {
  return {
    id: `id-${name}`, name, type: 'project', description: `${name}の説明`, tags: [`${name}-tag`], links: [`${name}-link`],
    entities: [], triples: [], supersedes: [], body: `${name}の本文`,
    created_at: '2026-01-02T03:04:05.000Z', updated_at: '2026-01-02T03:04:05.000Z', ...fields,
  };
}

const view = (item: Memory): MemoryViewResponse => ({ memory: item, superseded_by: null });

/** 編集画面の4つの入力欄の値。 */
const formValues = () => ['Description', 'Tags', 'Links', 'Body'].map((label) => field(label).value);
const originalValues = (name: string) => [`${name}の説明`, `${name}-tag`, `${name}-link`, `${name}の本文`];
const savedInput = (name: string) => ({ description: `${name}の説明`, body: `${name}の本文`, tags: [`${name}-tag`], links: [`${name}-link`] });

// ---- 編集 ----

test('編集画面を別の記憶へ切り替えると、入力値も保存先も新しい記憶になる', async () => {
  const fetchMock = respond({
    '/api/auth/me': me,
    '/api/views/projects/alpha/memories/first': view(memory('first')),
    '/api/views/projects/alpha/memories/second': view(memory('second')),
    'PUT /api/memories/second?project_id=alpha': {},
  });
  const router = open('/p/alpha/memories/first/edit');
  await screen.findByRole('heading', { name: 'Edit memory' });
  expect(formValues()).toEqual(originalValues('first'));
  for (const label of ['Description', 'Tags', 'Links', 'Body']) type(label, '書きかけ');

  await act(() => router.navigate('/p/alpha/memories/second/edit'));
  await waitFor(() => expect(field('Body').value).toBe('secondの本文'));
  expect(formValues()).toEqual(originalValues('second'));
  expect(href(screen.getByRole('link', { name: 'second' }))).toBe('/p/alpha/memories/second');

  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(sent(fetchMock, 'PUT')).toEqual([{ url: '/api/memories/second?project_id=alpha', body: savedInput('second') }]));
});

test('別のprojectの同じ名前の記憶へ切り替えても、入力値と保存先を持ち越さない', async () => {
  const fetchMock = respond({
    '/api/auth/me': me,
    '/api/views/projects/alpha/memories/same': view(memory('same', { body: 'alphaの本文' })),
    '/api/views/projects/beta/memories/same': view(memory('same', { body: 'betaの本文' })),
    'PUT /api/memories/same?project_id=beta': {},
  });
  const router = open('/p/alpha/memories/same/edit');
  await screen.findByRole('heading', { name: 'Edit memory' });
  type('Body', '書きかけ');

  await act(() => router.navigate('/p/beta/memories/same/edit'));
  await waitFor(() => expect(field('Body').value).toBe('betaの本文'));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(sent(fetchMock, 'PUT').map(({ url }) => url)).toEqual(['/api/memories/same?project_id=beta']));
  expect(sent(fetchMock, 'PUT')[0]!.body).toMatchObject({ body: 'betaの本文' });
});

test('保存すると詳細へ移り、更新後の本文を表示する', async () => {
  let stored = memory('first');
  const fetchMock = respond({
    '/api/auth/me': me,
    '/api/views/projects/alpha/memories/first': () => view(stored),
    'PUT /api/memories/first?project_id=alpha': (init) => {
      stored = { ...stored, ...JSON.parse(String(init?.body)) as Partial<Memory> };
      return stored;
    },
  });
  const router = open('/p/alpha/memories/first');
  await screen.findByText('firstの本文');
  fireEvent.click(screen.getByRole('link', { name: 'Edit' }));
  await screen.findByRole('heading', { name: 'Edit memory' });
  type('Body', '更新後の本文');
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));

  await screen.findByRole('heading', { name: 'first' });
  expect(router.state.location.pathname).toBe('/p/alpha/memories/first');
  expect(screen.getByText('更新後の本文')).toBeTruthy();
  expect(screen.queryByText('firstの本文')).toBeNull();
  expect(screen.queryByRole('heading', { name: 'Edit memory' })).toBeNull();
  expect(sent(fetchMock, 'PUT')).toEqual([{
    url: '/api/memories/first?project_id=alpha',
    body: { ...savedInput('first'), body: '更新後の本文' },
  }]);
});

test('保存が403なら編集画面に残り、入力値とエラーを表示する', async () => {
  const fetchMock = respond({
    '/api/auth/me': me,
    '/api/views/projects/alpha/memories/first': view(memory('first')),
    'PUT /api/memories/first?project_id=alpha': new Response('project access denied', { status: 403 }),
  });
  const router = open('/p/alpha/memories/first/edit');
  await screen.findByRole('heading', { name: 'Edit memory' });
  const typed = ['新しい説明', 'x, y', 'z', '書きかけの本文'];
  ['Description', 'Tags', 'Links', 'Body'].forEach((label, index) => type(label, typed[index]!));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));

  expect((await screen.findByText('project access denied')).className).toBe('error-message');
  expect(router.state.location.pathname).toBe('/p/alpha/memories/first/edit');
  expect(formValues()).toEqual(typed);
  expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false);
  expect(sent(fetchMock, 'PUT')).toEqual([{
    url: '/api/memories/first?project_id=alpha',
    body: { description: '新しい説明', body: '書きかけの本文', tags: ['x', 'y'], links: ['z'] },
  }]);
});

test('/p/__shared__/memories/m/edit は通信せずに shared scope is read-only を表示する', async () => {
  const fetchMock = respond({ '/api/auth/me': me });
  open('/p/__shared__/memories/m/edit');
  await screen.findByText('shared scope is read-only');
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  expect(paths(fetchMock)).toEqual(['/api/auth/me']);
});

test.each(['/p/Bad_Slug/memories/m/edit', '/p/alpha/memories/Bad_Name/edit'])(
  '%s は通信せずに Invalid project slug. を表示する',
  async (path) => {
    const fetchMock = respond({ '/api/auth/me': me });
    open(path);
    await screen.findByText('Invalid project slug.');
    expect(paths(fetchMock)).toEqual(['/api/auth/me']);
  },
);

test('一覧で削除すると、その記憶が一覧から消える', async () => {
  const confirm = vi.fn(() => true);
  vi.stubGlobal('confirm', confirm);
  const summary = (name: string): MemorySummary => ({
    id: `id-${name}`, name, type: 'project', description: `${name}の説明`, body_chars: 1,
    updated_at: '2026-01-02T03:04:05.000Z', tags: [], links: [],
  });
  let memories = [summary('doomed'), summary('kept')];
  const fetchMock = respond({
    '/api/auth/me': me,
    '/api/views/projects/alpha/memories': () => ({ memories, superseded_by: {} }),
    'DELETE /api/memories/doomed?project_id=alpha': () => {
      memories = memories.filter((item) => item.name !== 'doomed');
      return { deleted: true };
    },
  });
  open('/p/alpha/memories');
  const row = (await screen.findByRole('link', { name: 'doomed' })).closest('tr')!;
  fireEvent.click(within(row).getByRole('button', { name: 'Delete' }));

  await waitFor(() => expect(screen.queryByRole('link', { name: 'doomed' })).toBeNull());
  expect(screen.getByRole('link', { name: 'kept' })).toBeTruthy();
  expect(confirm).toHaveBeenCalledWith('Delete this memory?');
  expect(sent(fetchMock, 'DELETE').map(({ url }) => url)).toEqual(['/api/memories/doomed?project_id=alpha']);
});

// ---- プロジェクト管理 ----

const projects = [
  { project_id: 'alpha', owner_user_id: 'user-1', role: 'owner', created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z' },
  { project_id: 'beta', owner_user_id: 'user-2', role: 'member', created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z' },
];
const emptyHistory = { events: [], next_event_after: null, archives: [], next_archive_after: null, selected_memory: null };
const projectReplies = {
  '/api/auth/me': me,
  '/api/projects': projects,
  '/api/projects/alpha/members': [{ user_id: 'user-1', email: 'self@example.com', role: 'owner' }],
  '/api/projects/beta/members': [{ user_id: 'user-2', email: 'other@example.com', role: 'owner' }],
  '/api/projects/alpha/maintenance': DEFAULT_MAINTENANCE_SETTINGS,
  '/api/projects/alpha/maintenance/history': emptyHistory,
};
const selected = () => (screen.getByLabelText('対象プロジェクト') as HTMLSelectElement).value;

test('/projects でprojectを選ぶとURLが変わり、戻るで前のprojectに戻る', async () => {
  respond(projectReplies);
  const router = open('/projects');
  await screen.findByText('self@example.com');
  expect(screen.getByRole('heading', { name: 'プロジェクト管理' })).toBeTruthy();
  expect(selected()).toBe('alpha');
  expect(screen.getAllByRole('option').map((option) => option.textContent)).toContain('beta (member)');
  // 本人のownerのroleは変えられない。`currentUserId`が渡っている。
  expect((screen.getByLabelText('self@example.com のロール') as HTMLSelectElement).disabled).toBe(true);
  expect(screen.getByLabelText('メールアドレスで追加')).toBeTruthy();

  const before = screen.getByLabelText('対象プロジェクト');
  fireEvent.change(before, { target: { value: 'beta' } });
  await screen.findByText('other@example.com');
  expect(router.state.location.pathname + router.state.location.search).toBe('/projects?project=beta');
  expect(selected()).toBe('beta');
  expect(screen.queryByText('self@example.com')).toBeNull();
  // betaではmemberなので、管理の操作を出さない。
  expect(screen.queryByLabelText('メールアドレスで追加')).toBeNull();

  // `selectedId`は先に変わるので、betaのmemberが出てもrouteは未反映のことがある。panelの作り直しを待ってから戻る。
  await waitFor(() => expect(screen.getByLabelText('対象プロジェクト')).not.toBe(before));
  await act(() => router.navigate(-1));
  await screen.findByText('self@example.com');
  expect(router.state.location.pathname + router.state.location.search).toBe('/projects');
  expect(selected()).toBe('alpha');
  expect(screen.queryByText('other@example.com')).toBeNull();
  expect(screen.getByLabelText('メールアドレスで追加')).toBeTruthy();
});

test('projectを作ると、そのprojectを選んだURLと画面になる', async () => {
  let list = projects;
  const fetchMock = respond({
    ...projectReplies,
    '/api/projects': () => list,
    'POST /api/projects': () => {
      list = [...projects, { ...projects[0]!, project_id: 'gamma' }];
      return { project_id: 'gamma', owner_user_id: 'user-1' };
    },
    '/api/projects/gamma/members': [{ user_id: 'user-1', email: 'gamma-owner@example.com', role: 'owner' }],
  });
  const router = open('/projects');
  await screen.findByText('self@example.com');
  type('新しいプロジェクト', 'gamma');
  fireEvent.click(screen.getByRole('button', { name: '作成' }));

  await screen.findByText('gamma-owner@example.com');
  expect(router.state.location.search).toBe('?project=gamma');
  expect(selected()).toBe('gamma');
  expect(field('新しいプロジェクト').value).toBe('');
  expect(sent(fetchMock, 'POST')).toEqual([{ url: '/api/projects', body: { slug: 'gamma' } }]);
});

// ---- projectの削除 ----

const counts = { user: 0, feedback: 1, project: 2, reference: 0, session: 0 };
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const confirmLabel = '確認のため、プロジェクト名を入力してください';

async function openDeletion(path = '/projects') {
  const router = open(path);
  fireEvent.click(await screen.findByRole('button', { name: 'プロジェクトを削除' }));
  await screen.findByLabelText(confirmLabel);
  return router;
}

test('削除の確認に件数とメンバー数を出し、名前が一致したときだけ削除して残りのprojectへ移る', async () => {
  let list = projects;
  const fetchMock = respond({
    ...projectReplies,
    '/api/projects': () => list,
    '/api/views/projects/alpha': { project_id: 'alpha', counts },
    'DELETE /api/projects/alpha': () => {
      list = projects.filter((project) => project.project_id !== 'alpha');
      return new Response(null, { status: 204 });
    },
  });
  const router = await openDeletion();
  expect(await screen.findByText('有効な記憶 3件')).toBeTruthy();
  expect(screen.getByText('メンバー 1人')).toBeTruthy();
  expect(screen.getByText(/元に戻せません/)).toBeTruthy();

  expect(button('完全に削除').disabled).toBe(true);
  type(confirmLabel, 'alph');
  expect(button('完全に削除').disabled).toBe(true);
  type(confirmLabel, 'alpha');
  fireEvent.click(button('完全に削除'));

  await waitFor(() => expect(router.state.location.search).toBe('?project=beta'));
  expect(await screen.findByText('other@example.com')).toBeTruthy();
  expect(sent(fetchMock, 'DELETE')).toEqual([{ url: '/api/projects/alpha', body: { confirm: 'alpha' } }]);
  expect(Array.from((field('対象プロジェクト') as HTMLSelectElement).options).map((option) => option.value)).toEqual(['beta']);
  expect(screen.queryByLabelText(confirmLabel)).toBeNull();
});

test.each(['/projects', '/projects?project=alpha'])('%s で最後のprojectを削除すると、メンバーも棚卸し設定も残らない', async (path) => {
  let list = projects.slice(0, 1);
  respond({
    ...projectReplies,
    '/api/projects': () => list,
    '/api/views/projects/alpha': { project_id: 'alpha', counts },
    'DELETE /api/projects/alpha': () => {
      list = [];
      return new Response(null, { status: 204 });
    },
  });
  const router = await openDeletion(path);
  type(confirmLabel, 'alpha');
  fireEvent.click(button('完全に削除'));

  expect(await screen.findByText(/プロジェクトを作成すると/)).toBeTruthy();
  await waitFor(() => expect(router.state.location.pathname + router.state.location.search).toBe('/projects'));
  expect(screen.queryByText('self@example.com')).toBeNull();
  expect(screen.queryByLabelText('対象プロジェクト')).toBeNull();
  expect(screen.queryByRole('button', { name: 'プロジェクトを削除' })).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
});

test('件数を取得できなくても削除でき、削除に失敗したらprojectを残してエラーを出す', async () => {
  const fetchMock = respond({ ...projectReplies, '/api/views/projects/alpha': 500, 'DELETE /api/projects/alpha': 503 });
  const router = await openDeletion();
  expect(await screen.findByText('記憶の件数を取得できませんでした')).toBeTruthy();
  type(confirmLabel, 'alpha');
  fireEvent.click(button('完全に削除'));

  expect((await screen.findByRole('alert')).textContent).toBe('削除に失敗しました。もう一度試してください。');
  expect(sent(fetchMock, 'DELETE')).toHaveLength(1);
  expect(button('完全に削除').disabled).toBe(false);
  expect(router.state.location.search).toBe('');
  expect((field('対象プロジェクト') as HTMLSelectElement).value).toBe('alpha');
});

test.each([
  ['別のproject', '/projects?project=beta'],
  ['別の画面', '/settings/tokens'],
])('削除中に%sへ移ったら、終わっても引き戻さない', async (_label, path) => {
  let list = projects;
  let finish = () => {};
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  const fetchMock = respond({
    ...projectReplies,
    '/api/projects': () => list,
    '/api/views/projects/alpha': { project_id: 'alpha', counts },
    '/api/auth/tokens': [],
    '/api/auth/oauth-grants': [],
  });
  const router = await openDeletion('/projects?project=alpha');
  const reply = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url, init) => {
    if (init?.method !== 'DELETE') return reply(url, init);
    await finished;
    list = projects.slice(1);
    return new Response(null, { status: 204 });
  });
  type(confirmLabel, 'alpha');
  fireEvent.click(button('完全に削除'));
  await act(() => router.navigate(path));
  await waitFor(() => expect(screen.queryByLabelText(confirmLabel)).toBeNull());

  const navigate = vi.spyOn(router, 'navigate');
  await act(async () => { finish(); await new Promise((resolve) => setTimeout(resolve, 50)); });

  expect(navigate).not.toHaveBeenCalled();
  expect(router.state.location.pathname + router.state.location.search).toBe(path);
  if (path.startsWith('/projects')) {
    // 消したprojectは、移った先の選択肢からも消える。
    await waitFor(() => expect(Array.from((field('対象プロジェクト') as HTMLSelectElement).options).map((option) => option.value)).toEqual(['beta']));
  }
});

test('「やめる」で確認を閉じ、開き直すと入力は空になる', async () => {
  const fetchMock = respond({ ...projectReplies, '/api/views/projects/alpha': { project_id: 'alpha', counts } });
  await openDeletion();
  type(confirmLabel, 'alpha');
  fireEvent.click(button('やめる'));
  expect(screen.queryByLabelText(confirmLabel)).toBeNull();
  fireEvent.click(button('プロジェクトを削除'));
  expect(field(confirmLabel).value).toBe('');
  expect(sent(fetchMock, 'DELETE')).toEqual([]);
});

test('memberでないprojectの /projects?project=other は403の表示になる', async () => {
  const fetchMock = respond(projectReplies);
  const router = open('/projects?project=other');
  await screen.findByText('このプロジェクトへのアクセス権がありません。');
  expect(screen.queryByRole('heading', { name: 'プロジェクトとメンバー' })).toBeNull();
  expect(screen.getByRole('navigation', { name: 'メインナビゲーション' })).toBeTruthy();
  expect(router.state.location.search).toBe('?project=other');
  expect(paths(fetchMock)).toEqual(['/api/auth/me', '/api/projects']);
});

// Cloud Runのpageは、形式が不正なprojectでは例外(403ではないエラー画面)になる。
test('形式が不正な /projects?project=Bad_Slug は読み込みの失敗になる', async () => {
  const fetchMock = respond(projectReplies);
  open('/projects?project=Bad_Slug');
  await screen.findByText('読み込みに失敗しました。');
  expect(screen.queryByRole('heading', { name: 'プロジェクトとメンバー' })).toBeNull();
  expect(paths(fetchMock)).not.toContain('/api/projects/Bad_Slug/members');
});

// `__shared__`はmembershipがなくても読める(Cloud Runと同じ)。
test('/projects?project=__shared__ は403にせず、管理の操作を出さない', async () => {
  respond({ ...projectReplies, '/api/projects/__shared__/members': [] });
  open('/projects?project=__shared__');
  await screen.findByRole('heading', { name: 'プロジェクトとメンバー' });
  expect(screen.queryByText('このプロジェクトへのアクセス権がありません。')).toBeNull();
  expect(screen.queryByLabelText('メールアドレスで追加')).toBeNull();
});

test('共有履歴は can_manage_shared のときだけ表示する', async () => {
  const shared = {
    '/api/projects/__shared__/maintenance/history': emptyHistory,
    '/api/projects/__shared__/maintenance/restore-requests': { requests: [] },
  };
  const fetchMock = respond({ ...projectReplies, ...shared });
  open('/projects');
  await screen.findByText('self@example.com');
  expect(screen.queryByRole('heading', { name: '共通記憶の履歴・復元' })).toBeNull();
  expect(paths(fetchMock).filter((path) => path.includes('__shared__'))).toEqual([]);
  cleanup();

  const curatorFetch = respond({ ...projectReplies, ...shared, '/api/auth/me': { user_id: 'user-1', can_manage_shared: true } });
  open('/projects');
  await screen.findByRole('heading', { name: '共通記憶の履歴・復元' });
  await screen.findByText('復元requestはありません。');
  expect(paths(curatorFetch)).toContain('/api/projects/__shared__/maintenance/history');
});

// ---- 設定 ----

const token = (id: string, fields: object) => ({
  id, user_id: 'user-1', token_prefix: `prefix-${id}`, label: `label-${id}`,
  created_at: '2026-01-02T03:04:05.000Z', expires_at: null, revoked_at: null, last_used_at: null, ...fields,
});
const grant = {
  id: 'grant-1', user_id: 'user-1', client_id: 'client-1', client_name: 'Example Client', scope: 'mcp:access',
  resource: '/api/mcp', created_at: '2026-01-02T03:04:05.000Z', last_used_at: null, revoked_at: null,
};

test('/settings/tokens はPATとOAuth接続の一覧を表示する', async () => {
  respond({
    '/api/auth/me': me,
    '/api/auth/tokens': [token('one', {}), token('two', { revoked_at: '2026-01-03T00:00:00.000Z' })],
    '/api/auth/oauth-grants': [grant],
  });
  const router = open('/settings/tokens');
  await screen.findByRole('heading', { name: 'MCP トークン' });
  const items = screen.getAllByRole('listitem').map((item) => item.textContent);
  expect(items[0]).toBe('prefix-one… label-one');
  expect(items[1]).toBe('prefix-two… label-two（失効）');
  expect(items[2]).toContain('Example Client');
  expect(items[2]).toContain('mcp:access');
  expect(items[2]).toContain('作成: 2026-01-02T03:04:05.000Z');
  expect(items[2]).toContain('最終利用: 未使用');
  expect(screen.getByRole('button', { name: '接続を失効' })).toBeTruthy();
  // 画面へ渡すPATの項目は、Cloud Runのpageと同じものだけにする。
  const data = Object.values(router.state.loaderData).find((value) => 'tokens' in Object(value)) as { tokens: object[] };
  expect(data.tokens[0]).toEqual({
    id: 'one', token_prefix: 'prefix-one', label: 'label-one',
    created_at: '2026-01-02T03:04:05.000Z', expires_at: null, revoked_at: null,
  });
});

// 画面より前からあるGET API(`/api/auth/tokens`など)は`cache-control`を返さないので、送る側でcacheを使わせない。
test('loaderの読み取りはbrowserのcacheを使わない', async () => {
  const fetchMock = respond({ '/api/auth/me': me, '/api/auth/tokens': [], '/api/auth/oauth-grants': [] });
  open('/settings/tokens');
  await screen.findByRole('heading', { name: 'MCP トークン' });
  expect(fetchMock.mock.calls.map(([path, init]) => [path, init?.cache]).sort()).toEqual([
    ['/api/auth/me', 'no-store'],
    ['/api/auth/oauth-grants', 'no-store'],
    ['/api/auth/tokens', 'no-store'],
  ]);
});

test('発行したPATの平文は画面にだけ出し、URL・log・storageに残さない', async () => {
  const plaintext = 'dummy-plaintext-value';
  const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) => vi.spyOn(console, method));
  const fetchMock = respond({
    '/api/auth/me': me,
    '/api/auth/tokens': [],
    '/api/auth/oauth-grants': [],
    'POST /api/auth/tokens': { token: plaintext, token_id: 'new' },
    '/api/views/projects': { projects: [] },
  });
  const router = open('/settings/tokens');
  await screen.findByRole('heading', { name: 'MCP トークン' });
  fireEvent.click(screen.getByRole('button', { name: 'PATを発行' }));
  await screen.findByText(plaintext);

  const stored = (storage: Storage) => Array.from({ length: storage.length }, (_, index) => storage.getItem(storage.key(index)!)).join();
  const assertNotLeaked = () => {
    expect(JSON.stringify(router.state.location)).not.toContain(plaintext);
    expect(JSON.stringify(router.state.loaderData)).not.toContain(plaintext);
    expect(paths(fetchMock).join()).not.toContain(plaintext);
    expect(stored(localStorage) + stored(sessionStorage)).not.toContain(plaintext);
    expect(document.cookie).not.toContain(plaintext);
    expect(JSON.stringify(logs.flatMap((spy) => spy.mock.calls))).not.toContain(plaintext);
  };
  assertNotLeaked();

  await act(() => router.navigate('/'));
  await screen.findByRole('heading', { name: 'Projects' });
  await act(() => router.navigate('/settings/tokens'));
  await screen.findByRole('heading', { name: 'MCP トークン' });
  expect(screen.queryByText(plaintext)).toBeNull();
  assertNotLeaked();
});

// ---- Dashboard ----

async function dashboard(days: number, selectedProject: string | null, rows: () => [] = () => []): Promise<DashboardViewResponse> {
  return {
    ...await loadDashboard(rows, { days }),
    selected_project: selectedProject,
    accessible_projects: [{ project_id: 'alpha', role: 'owner' }, { project_id: 'beta', role: 'member' }],
  };
}

test('/dashboard?days=7&project=alpha は条件をAPIへ渡し、期間リンクがprojectを保つ', async () => {
  const fetchMock = respond({ '/api/auth/me': me, '/api/views/dashboard?days=7&project=alpha': await dashboard(7, 'alpha') });
  open('/dashboard?days=7&project=alpha');
  await screen.findByRole('heading', { name: '利用状況' });
  expect(paths(fetchMock)).toContain('/api/views/dashboard?days=7&project=alpha');

  const period = within(screen.getByRole('navigation', { name: '期間' }));
  expect(period.getAllByRole('link').map((link) => [link.textContent, href(link), link.className])).toEqual([
    ['7日', '/dashboard?days=7&project=alpha', 'is-active'],
    ['30日', '/dashboard?days=30&project=alpha', ''],
    ['90日', '/dashboard?days=90&project=alpha', ''],
  ]);
  const filter = within(screen.getByRole('navigation', { name: 'プロジェクト' }));
  expect(filter.getAllByRole('link').map((link) => [link.textContent, href(link), link.className])).toEqual([
    ['全体', '/dashboard?days=7', ''],
    ['alpha', '/dashboard?days=7&project=alpha', 'is-active'],
    ['beta', '/dashboard?days=7&project=beta', ''],
  ]);
  expect(screen.getByText(/（JST・7日） \/ project: alpha$/)).toBeTruthy();
  expect(screen.queryByText(/利用履歴を読み込めませんでした。/)).toBeNull();
});

test.each(['/dashboard', '/dashboard?days=&project='])('%s は条件を付けずにAPIを呼ぶ', async (path) => {
  const fetchMock = respond({ '/api/auth/me': me, '/api/views/dashboard': await dashboard(30, null) });
  open(path);
  await screen.findByRole('heading', { name: '利用状況' });
  expect(paths(fetchMock)).toEqual(['/api/auth/me', '/api/views/dashboard']);
  expect(screen.getByRole('link', { name: '全体' }).className).toBe('is-active');
});

test('telemetry_unavailable なら読み込めなかったことを表示する', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const data = await dashboard(30, null, () => { throw new Error('unavailable'); });
  expect(data.telemetry_unavailable).toBe(true);
  respond({ '/api/auth/me': me, '/api/views/dashboard': data });
  open('/dashboard');
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('利用履歴を読み込めませんでした。');
  expect(screen.getByText('R6: 棚卸しの実行状況を読み込めませんでした')).toBeTruthy();
});
