import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import type { KgGraphData } from '@/lib/graph/builder';
import type { MemoriesViewResponse, MemoryViewResponse, ProjectsViewResponse, ProjectViewResponse, SearchViewResponse } from '@/lib/http/view-types';
import type { Memory, MemorySummary } from '@/lib/memory/types';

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
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function summary(name: string, fields: Partial<MemorySummary> = {}): MemorySummary {
  return {
    id: `id-${name}`, name, type: 'project', description: `${name}の説明`, body_chars: 12,
    updated_at: '2026-01-02T03:04:05.000Z', tags: [], links: [], ...fields,
  };
}

function memory(name: string, fields: Partial<Memory> = {}): Memory {
  return {
    id: `id-${name}`, name, type: 'project', description: `${name}の説明`, tags: [], links: [], entities: [], triples: [], supersedes: [],
    body: `${name}の本文`, created_at: '2026-01-02T03:04:05.000Z', updated_at: '2026-01-02T03:04:05.000Z', ...fields,
  };
}

const counts: ProjectViewResponse['counts'] = { user: 0, feedback: 1, project: 2, reference: 0, session: 0 };
const graph: KgGraphData = {
  memories: [{ id: 'id-graph-memory', name: 'graph-memory', type: 'project', description: 'graphの説明', tags: [] }],
  entities: [], memberships: [], edges: [], links: [],
};

const href = (element: Element) => element.getAttribute('href');
const row = (name: string) => screen.getByRole('link', { name }).closest('tr')!;
const paths = (fetchMock: ReturnType<typeof respond>) => fetchMock.mock.calls.map(([path]) => path);

test('/ はproject一覧を表示する', async () => {
  const projects: ProjectsViewResponse = {
    projects: [
      { id: 'alpha', shared: false, count: 7, updated_at: '2026-01-02T03:04:05.000Z' },
      { id: '__shared__', shared: true, count: 0, updated_at: null },
    ],
  };
  respond({ '/api/auth/me': me, '/api/views/projects': projects });
  open('/');
  await screen.findByRole('heading', { name: 'Projects' });
  expect(href(screen.getByRole('link', { name: 'alpha' }))).toBe('/p/alpha');
  const alpha = within(row('alpha')).getAllByRole('cell').map((cell) => cell.textContent);
  expect(alpha).toEqual(['alpha', '7', '2026-01-02 12:04:05']);
  const shared = within(row('__shared__')).getAllByRole('cell').map((cell) => cell.textContent);
  expect(shared).toEqual(['__shared__shared', '0', '—']);
  expect(within(row('__shared__')).getByText('shared').className).toBe('tag');
});

test('/search?q=語 は語をAPIへ渡し、結果を表示する', async () => {
  const results: SearchViewResponse = { results: [{ project_id: 'alpha', memory: summary('found', { type: 'feedback' }) }] };
  const fetchMock = respond({ '/api/auth/me': me, '/api/views/search?q=%E8%AA%9E': results });
  open('/search?q=%E8%AA%9E');
  await screen.findByRole('heading', { name: 'Search memories' });
  expect(paths(fetchMock)).toContain('/api/views/search?q=%E8%AA%9E');
  expect((screen.getByLabelText('Query') as HTMLInputElement).value).toBe('語');
  expect(href(screen.getByRole('link', { name: 'found' }))).toBe('/p/alpha/memories/found');
  expect(within(row('found')).getAllByRole('cell').map((cell) => cell.textContent)).toEqual(['alpha', 'found', 'feedback', 'foundの説明']);
  expect(screen.getByText('feedback').className).toBe('type-badge type-feedback');
});

test.each(['/search', '/search?q='])('%s は検索せずに案内文を表示する', async (path) => {
  const fetchMock = respond({ '/api/auth/me': me });
  open(path);
  await screen.findByText('Enter a query to search every accessible project.');
  expect(paths(fetchMock)).toEqual(['/api/auth/me']);
});

test('検索結果の画面から /search へ移ると、入力欄も空になる', async () => {
  respond({ '/api/auth/me': me, '/api/views/search?q=old': { results: [] } });
  open('/search?q=old');
  await screen.findByText('No memories found.');
  fireEvent.click(within(screen.getByRole('banner')).getByRole('link', { name: '検索' }));
  await screen.findByText('Enter a query to search every accessible project.');
  expect((screen.getByLabelText('Query') as HTMLInputElement).value).toBe('');
});

test('/p/alpha は種別ごとの件数と合計を表示する', async () => {
  respond({ '/api/auth/me': me, '/api/views/projects/alpha': { project_id: 'alpha', counts } });
  open('/p/alpha');
  await screen.findByText('3 memories');
  expect(screen.getAllByRole('listitem').map((item) => item.textContent))
    .toEqual(['user: 0', 'feedback: 1', 'project: 2', 'reference: 0', 'session: 0']);
  expect(href(screen.getByRole('link', { name: 'project' }))).toBe('/p/alpha/memories?type=project');
  expect(href(screen.getByRole('link', { name: 'Browse memories' }))).toBe('/p/alpha/memories');
  expect(href(screen.getByRole('link', { name: 'Knowledge graph' }))).toBe('/p/alpha/graph');
});

test('/p/alpha/memories?type=project&tag=a は条件をAPIへ渡し、置き換え先を示す', async () => {
  const body: MemoriesViewResponse = {
    // `constructor`は有効な記憶名である。置き換えられていなければ、置き換え先を表示しない。
    memories: [summary('old-one', { tags: ['a'] }), summary('constructor', { tags: ['a'] })],
    superseded_by: { 'old-one': 'new-one' },
  };
  const fetchMock = respond({ '/api/auth/me': me, '/api/views/projects/alpha/memories?type=project&tag=a': body });
  open('/p/alpha/memories?type=project&tag=a');
  await screen.findByRole('heading', { name: 'Memories' });
  expect(screen.getAllByText('2026-01-02 12:04:05').length).toBeGreaterThan(0);
  expect(paths(fetchMock)).toContain('/api/views/projects/alpha/memories?type=project&tag=a');
  expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('project');
  expect((screen.getByPlaceholderText('tag (optional)') as HTMLInputElement).value).toBe('a');
  expect(href(screen.getByRole('link', { name: 'new-one' }))).toBe('/p/alpha/memories/new-one');
  expect(row('old-one').textContent).toContain('置き換え済み → new-one');
  expect(row('constructor').textContent).not.toContain('置き換え済み');
  expect(row('constructor').querySelector('.superseded-badge')).toBeNull();
  expect(within(row('constructor')).getByRole('button', { name: 'Delete' })).toBeTruthy();
});

test('tagはAPIのquery値としてencodeし、未知のtypeは送らない', async () => {
  const fetchMock = respond({ '/api/auth/me': me, '/api/views/projects/alpha/memories?tag=a%26b+c': { memories: [], superseded_by: {} } });
  open('/p/alpha/memories?type=nope&tag=a%26b%20c');
  await screen.findByText('No memories yet.');
  expect(paths(fetchMock)).toContain('/api/views/projects/alpha/memories?tag=a%26b+c');
});

test('絞り込み中の一覧で削除すると、条件のない一覧に戻り、入力欄も戻る', async () => {
  vi.stubGlobal('confirm', () => true);
  respond({
    '/api/auth/me': me,
    '/api/views/projects/alpha/memories?type=project': { memories: [summary('doomed')], superseded_by: {} },
    '/api/memories/doomed?project_id=alpha': {},
    '/api/views/projects/alpha/memories': { memories: [], superseded_by: {} },
  });
  const router = open('/p/alpha/memories?type=project');
  fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
  await screen.findByText('No memories yet.');
  expect(router.state.location.search).toBe('');
  expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('');
});

test('__shared__ の一覧と詳細には Delete・Edit を出さない', async () => {
  respond({
    '/api/auth/me': me,
    '/api/views/projects/__shared__/memories': { memories: [summary('common')], superseded_by: {} },
    '/api/views/projects/__shared__/memories/common': { memory: memory('common'), superseded_by: null },
  });
  open('/p/__shared__/memories');
  const link = await screen.findByRole('link', { name: 'common' });
  expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
  fireEvent.click(link);
  await screen.findByText('commonの本文');
  expect(screen.queryByRole('link', { name: 'Edit' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
  expect(screen.getByText('shared').className).toBe('tag');
});

test('/p/alpha/memories/m は本文をMarkdownとして表示し、javascript: のリンクを無効にする', async () => {
  const body: MemoryViewResponse = { memory: memory('m', { body: '# 見出し\n\n[x](javascript:alert(1))' }), superseded_by: 'm-next' };
  respond({ '/api/auth/me': me, '/api/views/projects/alpha/memories/m': body });
  open('/p/alpha/memories/m');
  await screen.findByRole('heading', { name: '見出し' });
  expect(screen.getByText('x').tagName).toBe('A');
  expect(document.querySelector('a[href^="javascript:"]')).toBeNull();
  expect(href(screen.getByRole('link', { name: 'm-next' }))).toBe('/p/alpha/memories/m-next');
  expect(href(screen.getByRole('link', { name: 'Edit' }))).toBe('/p/alpha/memories/m/edit');
});

test('/p/alpha/graph は件数とgraphを表示する', async () => {
  respond({ '/api/auth/me': me, '/api/views/projects/alpha/graph': graph });
  open('/p/alpha/graph');
  await screen.findByText('memories: 1 / entities: 0 / edges: 0');
  expect(screen.getByRole('button', { name: 'Memories only' })).toBeTruthy();
  expect(await screen.findByText('graph-memory')).toBeTruthy();
});

test('graphの記憶をダブルクリックすると詳細へ移る', async () => {
  respond({ '/api/auth/me': me, '/api/views/projects/alpha/graph': graph, '/api/views/projects/alpha/memories/graph-memory': { memory: memory('graph-memory') } });
  const router = open('/p/alpha/graph');
  // React Flowのzoomがeventを止めないことも確かめるので、handlerを直接呼ばずDOMのeventを送る。
  fireEvent.doubleClick(await screen.findByText('graph-memory'));
  await waitFor(() => expect(router.state.location.pathname).toBe('/p/alpha/memories/graph-memory'));
});

test('graphのClear focusは常に場所を取り、focusがないときは押せない', async () => {
  respond({ '/api/auth/me': me, '/api/views/projects/alpha/graph': graph });
  open('/p/alpha/graph');
  const node = await screen.findByText('graph-memory');
  // focusしたときにbuttonが現れるとtoolbarが折り返し、ダブルクリックの2回目がnodeを外れる。
  const clear = () => screen.getByRole('button', { name: 'Clear focus' }) as HTMLButtonElement;
  expect(clear().disabled).toBe(true);
  fireEvent.click(node);
  await waitFor(() => expect(clear().disabled).toBe(false));
  fireEvent.click(clear());
  await waitFor(() => expect(clear().disabled).toBe(true));
});

test('別のprojectのgraphへ移ると、新しいgraphを絞り込みのない状態で表示する', async () => {
  const graphOf = (name: string, tag: string): KgGraphData => ({
    ...graph, memories: [{ id: `id-${name}`, name, type: 'project', description: `${name}の説明`, tags: [tag] }],
  });
  respond({
    '/api/auth/me': me,
    '/api/views/projects/alpha/graph': graphOf('alpha-memory', 'alpha-tag'),
    '/api/views/projects/beta/graph': graphOf('beta-memory', 'beta-tag'),
  });
  const pressed = (name: string) => screen.getByRole('button', { name }).getAttribute('aria-pressed');
  const router = open('/p/alpha/graph');
  await screen.findByText('alpha-memory');
  fireEvent.click(screen.getByRole('button', { name: 'Memories only' }));
  fireEvent.click(screen.getByRole('button', { name: 'alpha-tag' }));
  // 絞り込みが画面に反映されてから移る。
  await waitFor(() => expect([pressed('Memories only'), pressed('alpha-tag')]).toEqual(['true', 'true']));

  await act(() => router.navigate('/p/beta/graph'));
  await screen.findByRole('link', { name: 'beta' });
  // alphaのtagを持ち越すと、betaの記憶がすべて隠れる。
  expect(await screen.findByText('beta-memory')).toBeTruthy();
  expect(screen.queryByText('alpha-memory')).toBeNull();
  expect([pressed('Knowledge graph'), pressed('Memories only'), pressed('beta-tag')]).toEqual(['true', 'false', 'false']);
  expect(screen.queryByRole('button', { name: 'Clear tags' })).toBeNull();
});

test.each([
  '/p/Bad_Slug',
  '/p/Bad_Slug/memories',
  '/p/Bad_Slug/memories/m',
  '/p/alpha/memories/Bad_Name',
  '/p/Bad_Slug/graph',
])('%s は通信せずに Invalid project slug. を表示する', async (path) => {
  const fetchMock = respond({ '/api/auth/me': me });
  open(path);
  await screen.findByText('Invalid project slug.');
  // sessionの確認は保護されたlayoutが行う。読み取りAPIは呼ばない。
  expect(paths(fetchMock)).toEqual(['/api/auth/me']);
});

test.each([
  [403, 'このプロジェクトへのアクセス権がありません。'],
  [404, '見つかりませんでした。'],
])('読み取りAPIの%iは「%s」とHeaderを表示する', async (status, message) => {
  const fetchMock = respond({ '/api/auth/me': me, '/api/views/projects/alpha/memories/gone': status });
  const router = open('/p/alpha/memories/gone');
  await screen.findByText(message);
  expect(paths(fetchMock)).toContain('/api/views/projects/alpha/memories/gone');
  expect(screen.getByRole('navigation', { name: 'メインナビゲーション' })).toBeTruthy();
  expect(router.state.location.pathname).toBe('/p/alpha/memories/gone');
});

test.each([500, 'network-error'] as const)('読み取りAPIが%sで失敗したら、URLを変えずに「再試行」で読み直せる', async (failure) => {
  respond({ '/api/auth/me': me, '/api/views/projects/alpha': failure });
  const router = open('/p/alpha');
  await screen.findByText('読み込みに失敗しました。');
  expect(router.state.location.pathname).toBe('/p/alpha');
  expect(screen.getByRole('navigation', { name: 'メインナビゲーション' })).toBeTruthy();

  respond({ '/api/auth/me': me, '/api/views/projects/alpha': { project_id: 'alpha', counts } });
  fireEvent.click(screen.getByRole('button', { name: '再試行' }));
  await screen.findByText('3 memories');
  expect(screen.queryByText('読み込みに失敗しました。')).toBeNull();
  expect(router.state.location.pathname).toBe('/p/alpha');
});

test('表示中にsessionが切れて401になったら /sign-in へ移る', async () => {
  respond({ '/api/auth/me': me, '/api/views/projects/alpha': { project_id: 'alpha', counts } });
  const router = open('/p/alpha');
  await screen.findByText('3 memories');
  respond({ '/api/auth/me': me, '/api/views/projects/alpha/graph': 401 });
  fireEvent.click(screen.getByRole('link', { name: 'Knowledge graph' }));
  await screen.findByRole('heading', { name: 'ログイン' });
  expect(router.state.location.pathname).toBe('/sign-in');
});

test('別の記憶へのリンクを押すと、新しい記憶の内容に替わる', async () => {
  respond({
    '/api/auth/me': me,
    '/api/views/projects/alpha/memories/first': { memory: memory('first', { links: ['second'] }), superseded_by: null },
    '/api/views/projects/alpha/memories/second': { memory: memory('second'), superseded_by: null },
  });
  const router = open('/p/alpha/memories/first');
  await screen.findByText('firstの本文');
  fireEvent.click(screen.getByRole('link', { name: 'second' }));
  await screen.findByText('secondの本文');
  expect(screen.getByRole('heading', { name: 'second' })).toBeTruthy();
  expect(screen.queryByText('firstの本文')).toBeNull();
  expect(router.state.location.pathname).toBe('/p/alpha/memories/second');
});

test('画面を移ると、先頭から表示する', async () => {
  respond({
    '/api/auth/me': me,
    '/api/views/projects/alpha': { project_id: 'alpha', counts },
    '/api/views/projects/alpha/graph': graph,
  });
  const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined);
  open('/p/alpha');
  await screen.findByText('3 memories');
  scrollTo.mockClear();
  fireEvent.click(screen.getByRole('link', { name: 'Knowledge graph' }));
  await screen.findByText('memories: 1 / entities: 0 / edges: 0');
  await waitFor(() => expect(scrollTo).toHaveBeenCalledWith(0, 0));
  // data modeの`ScrollRestoration`はinline scriptを描画しない。
  expect(document.querySelector('script')).toBeNull();
});

test.each([
  ['/search?q=a', '/api/views/search?q=a', { results: [{ project_id: 'alpha', memory: summary('found') }] }],
  ['/p/alpha/memories', '/api/views/projects/alpha/memories', { memories: [summary('found')], superseded_by: {} }],
])('%s の表は、狭い幅で表の中だけを横にscrollする', async (path, api, body) => {
  respond({ '/api/auth/me': me, [api]: body });
  open(path);
  const table = (await screen.findByRole('link', { name: 'found' })).closest('table')!;
  expect(table.parentElement!.className).toBe('table-scroll');
});
