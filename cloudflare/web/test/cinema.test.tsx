import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { act, cleanup, createEvent, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import type { KgGraphData } from '@/lib/graph/builder';

vi.mock('../src/firebase-client', () => ({
  establishSession: vi.fn(async () => undefined),
  signInWithGoogle: vi.fn(),
  signOutFirebase: vi.fn(async () => undefined),
  subscribeFirebaseAuth: vi.fn(() => () => undefined),
}));

import { cellPhase } from '../src/cinema/block-assembly';
import { deckLayout } from '../src/cinema/deck-layout';
import { isEdgeFlowing, MAX_FLOWING_EDGES } from '../src/cinema/edge-flow';
import { lockup } from '../src/cinema/logo';
import { sceneFor } from '../src/cinema/scenes';

import { me, open, respond } from './helpers';
import { staticMarkup } from './static-markup';
import { ReelNumber } from '../src/cinema/ReelNumber';

// 動きそのもの(Canvas・CSS)はbrowserで確かめる。ここでは、演出が操作と内容を妨げないことを確かめる。

function reduceMotion(matches: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: matches && query.includes('prefers-reduced-motion'), media: query,
    addEventListener: () => undefined, removeEventListener: () => undefined,
  }));
}

const counts = { user: 0, feedback: 1, project: 2, reference: 0, session: 0 };
const graph: KgGraphData = { memories: [], entities: [], memberships: [], edges: [], links: [] };
const projects = {
  projects: [
    { id: 'alpha', shared: false, count: 7, updated_at: '2026-01-02T03:04:05.000Z' },
    { id: 'empty', shared: false, count: 0, updated_at: null },
  ],
};
const replies = {
  '/api/auth/me': me,
  '/api/views/projects': projects,
  '/api/views/projects/alpha': { project_id: 'alpha', counts },
  '/api/views/projects/alpha/graph': graph,
  '/api/views/projects/alpha/memories': { memories: [], superseded_by: {} },
  '/api/views/projects/alpha/memories?tag=a': { memories: [], superseded_by: {} },
};
const cut = () => document.querySelector('.scene-cut');
const list = async () => within(await screen.findByRole('table'));

beforeEach(() => reduceMotion(false));
afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('全力の演出はログインとトップだけにする', () => {
  const paths = ['/', '/sign-in', '/search', '/p/a', '/p/a/graph', '/p/a/memories', '/p/a/memories/m', '/p/a/memories/m/edit', '/projects', '/dashboard', '/settings/tokens', '/no-such'];
  expect(paths.filter((path) => sceneFor(path).intensity === 'full')).toEqual(['/', '/sign-in']);
  // 画面ごとに区画名が違う。
  expect(new Set(paths.map((path) => sceneFor(path).name)).size).toBe(paths.length);
});

test('ブロックは、何もない状態から塊を経て必ず文字になる', () => {
  for (const order of [0, 0.5, 1]) {
    expect(cellPhase(0, order)).toBe('none');
    expect(cellPhase(1, order)).toBe('glyph');
    const phases = Array.from({ length: 101 }, (_, step) => cellPhase(step / 100, order));
    expect([...new Set(phases)]).toEqual(['none', 'block', 'glyph']);
  }
});

test('立体の高さは件数の順を保ち、0件でも薄い床を残す', () => {
  const { heights, columns, rows } = deckLayout([0, 1, 40, 4000, 40]);
  expect(heights[0]).toBeGreaterThan(0);
  expect(heights[0]).toBeLessThan(heights[1]);
  expect(heights[1]).toBeLessThan(heights[2]);
  expect(heights[2]).toBeLessThan(heights[3]);
  expect(heights[4]).toBe(heights[2]);
  expect(columns * rows).toBeGreaterThanOrEqual(5);
  for (const values of [[], [0], [0, 0]]) {
    const layout = deckLayout(values);
    expect(layout.heights.every(Number.isFinite)).toBe(true);
    expect(layout.span).toBeGreaterThan(0);
  }
});

test('線が多いgraphでは、選んだ記憶につながる線だけを流す', () => {
  const edge = { source: 'a', target: 'b' };
  expect(isEdgeFlowing(edge, MAX_FLOWING_EDGES, null)).toBe(true);
  expect(isEdgeFlowing(edge, MAX_FLOWING_EDGES + 1, null)).toBe(false);
  expect(isEdgeFlowing(edge, MAX_FLOWING_EDGES + 1, 'b')).toBe(true);
  expect(isEdgeFlowing(edge, 1, 'c')).toBe(false);
});

test('回転する数字は、値だけを文字として持つ', () => {
  const container = document.createElement('div');
  container.innerHTML = staticMarkup(<ReelNumber value={1205} />);
  expect(container.textContent).toBe('1205');
});

test('画面を移ると区画名を出し、すぐに消す。queryだけの変更では出さない', async () => {
  respond(replies);
  const router = open('/p/alpha/memories');
  await screen.findByText('No memories yet.');
  await waitFor(() => expect(cut()).toBeNull());
  await act(() => router.navigate('/p/alpha/memories?tag=a'));
  expect(cut()).toBeNull();
  await act(() => router.navigate('/p/alpha/graph'));
  expect(cut()?.textContent).toContain(sceneFor('/p/alpha/graph').name);
  expect(cut()?.closest('[aria-hidden="true"]')).not.toBeNull();
  await waitFor(() => expect(cut()).toBeNull(), { timeout: 2000 });
});

test('「動きを減らす」設定では場面転換をせず、選ぶとすぐに移る', async () => {
  reduceMotion(true);
  respond(replies);
  const router = open('/');
  fireEvent.click((await list()).getByRole('link', { name: 'alpha' }));
  await screen.findByText('3 memories');
  expect(router.state.location.pathname).toBe('/p/alpha');
  expect(cut()).toBeNull();
});

test('トップで選ぶと、立体へ寄ってから移る', async () => {
  respond(replies);
  const router = open('/');
  const link = (await list()).getByRole('link', { name: 'alpha' });
  expect(document.querySelectorAll('.deck')).toHaveLength(2);
  fireEvent.click(link);
  expect(router.state.location.pathname).toBe('/');
  expect(document.querySelector('.deck.is-target')?.getAttribute('data-deck')).toBe('alpha');
  await waitFor(() => expect(router.state.location.pathname).toBe('/p/alpha'));
});

test('立体そのものを選んでも移る', async () => {
  respond(replies);
  const router = open('/');
  await list();
  fireEvent.click(document.querySelector('[data-deck="alpha"]')!);
  await waitFor(() => expect(router.state.location.pathname).toBe('/p/alpha'));
});

test('新しいtabで開く操作は、寄る演出で横取りしない', async () => {
  respond(replies);
  open('/');
  const link = (await list()).getByRole('link', { name: 'alpha' });
  const click = createEvent.click(link, { ctrlKey: true });
  // browserの既定の動作(新しいtab)に任せたかを、伝わりきったあとに見る。
  let prevented: boolean | undefined;
  window.addEventListener('click', (event) => { prevented = event.defaultPrevented; event.preventDefault(); }, { once: true });
  fireEvent(link, click);
  expect(prevented).toBe(false);
  expect(document.querySelector('.deck.is-target')).toBeNull();
});

test('寄っている途中で別の画面へ移ったら、遅れて選んだ先へ飛ばさない', async () => {
  respond(replies);
  const router = open('/');
  fireEvent.click((await list()).getByRole('link', { name: 'alpha' }));
  await act(() => router.navigate('/search'));
  await screen.findByText('Enter a query to search every accessible project.');
  await act(() => new Promise((resolve) => setTimeout(resolve, 500)));
  expect(router.state.location.pathname).toBe('/search');
});

test.each([
  ['設定', '/settings/tokens'],
  ['同じ画面', '/'],
])('寄っている途中で%sを選んだら、応答が遅くても、後から選んだほうへ移る', async (_, path) => {
  respond(replies);
  const router = open('/');
  fireEvent.click((await list()).getByRole('link', { name: 'alpha' }));
  // 応答が寄る時間より長くかかる間は、元の画面が残る。
  const reply = globalThis.fetch;
  vi.stubGlobal('fetch', async (...args: Parameters<typeof fetch>) => {
    await new Promise((resolve) => setTimeout(resolve, 600));
    return reply(...args);
  });
  // 完了を待つactで包むと、その間は画面が更新されない。
  act(() => { void router.navigate(path); });
  await act(() => new Promise((resolve) => setTimeout(resolve, 500)));
  expect(router.state.navigation.location?.pathname).toBe(path);
  await waitFor(() => expect(router.state.navigation.state).toBe('idle'), { timeout: 3000 });
  expect(router.state.location.pathname).toBe(path);
  expect(document.querySelector('.deck.is-target')).toBeNull();
});

test('移り始めたあとに取り消したら、立体を元の大きさへ戻す', async () => {
  respond(replies);
  const router = open('/');
  const link = (await list()).getByRole('link', { name: 'alpha' });
  const reply = globalThis.fetch;
  vi.stubGlobal('fetch', async (...args: Parameters<typeof fetch>) => {
    await new Promise((resolve) => setTimeout(resolve, 600));
    return reply(...args);
  });
  fireEvent.click(link);
  await waitFor(() => expect(router.state.navigation.location?.pathname).toBe('/p/alpha'));
  await act(() => router.navigate('/'));
  expect(router.state.location.pathname).toBe('/');
  expect(document.querySelector('.deck.is-target')).toBeNull();
});

test('プロジェクトが0件なら、立体を出さずに案内する', async () => {
  respond({ ...replies, '/api/views/projects': { projects: [] } });
  open('/');
  await screen.findByText(/^No projects yet\./);
  expect(document.querySelector('.deck')).toBeNull();
});

const intro = () => document.querySelector('.auth-shell')!.getAttribute('data-intro');

test('ログインの演出中もbuttonを押せ、クリックで飛ばせる', async () => {
  open('/sign-in');
  const button = await screen.findByRole('button', { name: 'Googleでログイン' });
  expect(intro()).toBe('playing');
  expect((button as HTMLButtonElement).disabled).toBe(false);
  fireEvent.pointerDown(document.querySelector('.auth-shell')!);
  expect(intro()).toBe('done');
});

test('ログインの演出はキーでも飛ばせ、同じtabの2回目は完成した状態で始まる', async () => {
  open('/sign-in');
  await screen.findByRole('heading', { name: 'ログイン' });
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(intro()).toBe('done');
  cleanup();
  open('/sign-in');
  await screen.findByRole('heading', { name: 'ログイン' });
  expect(intro()).toBe('done');
});

test('「動きを減らす」設定では、ログインを完成した状態で始める', async () => {
  reduceMotion(true);
  open('/sign-in');
  await screen.findByRole('heading', { name: 'ログイン' });
  expect(intro()).toBe('done');
});

test.each(['square', 'wide'] as const)('ロゴ(%s)は「LONG TERM MEMORY」の全文字を枠の中に並べる', (shape) => {
  const { width, height, glyphs, strata } = lockup(shape);
  expect(glyphs.map((glyph) => glyph.letter).join('')).toBe('LONGTERMMEMORY');
  for (const { x, y } of glyphs) {
    expect(x + 10).toBeLessThanOrEqual(width + 0.001);
    expect(y + 10).toBeLessThanOrEqual(height + 0.001);
  }
  // 文字と同じ場所に帯を重ねない。
  expect(glyphs.some((glyph) => glyph.y === strata.y && glyph.x + 10 > strata.x)).toBe(false);
});

test('faviconは、小さくても読める頭文字だけのロゴにする', () => {
  const favicon = readFileSync(resolve(import.meta.dirname, '../public/favicon.svg'), 'utf8');
  const { glyphs, strata } = lockup('mark');
  expect(glyphs.map((glyph) => glyph.letter).join('')).toBe('LTM');
  for (const { d, x, y } of glyphs) expect(favicon).toContain(`<path transform="translate(${x} ${y})" d="${d}"/>`);
  expect(favicon).toContain(`d="${strata.d}"`);
});

test('末尾に/が付いたURLも、同じ区画として扱う', () => {
  expect(sceneFor('/search/')).toBe(sceneFor('/search'));
  expect(sceneFor('/p/a/')).toBe(sceneFor('/p/a'));
  expect(sceneFor('/').name).toBe('MAIN DECK');
});

test('種別の一覧をkeyboardで選んでも、対応する立体が光る', async () => {
  respond(replies);
  open('/p/alpha');
  const link = await screen.findByRole('link', { name: 'feedback' });
  fireEvent.focus(link);
  expect(document.querySelector('.deck.is-lit')?.getAttribute('data-deck')).toBe('feedback');
  // 種別の色は、一覧・graphと同じ名前で引く。
  expect(document.querySelector('[data-deck="feedback"]')?.getAttribute('data-accent')).toBe('feedback');
  fireEvent.blur(link);
  expect(document.querySelector('.deck.is-lit')).toBeNull();
});

test('立体のない50件目以降は、待たせずに移る', async () => {
  const many = Array.from({ length: 50 }, (_, index) => ({ id: `p${index}`, shared: false, count: 1, updated_at: null }));
  respond({ ...replies, '/api/views/projects': { projects: many }, '/api/views/projects/p49': { project_id: 'p49', counts } });
  const router = open('/');
  fireEvent.click((await list()).getByRole('link', { name: 'p49' }));
  expect(router.state.navigation.location?.pathname).toBe('/p/p49');
});
