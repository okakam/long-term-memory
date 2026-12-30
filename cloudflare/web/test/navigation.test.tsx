import { act, cleanup, render, screen } from '@testing-library/react';
import { useEffect } from 'react';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { afterEach, expect, test, vi } from 'vitest';

import { useAppRouter } from '../src/navigation';

let current: ReturnType<typeof useAppRouter>;
function capture(router: ReturnType<typeof useAppRouter>) {
  current = router;
}
function Probe({ name }: { name: string }) {
  const router = useAppRouter();
  useEffect(() => capture(router));
  return <p>{name}</p>;
}

function open() {
  const loader = vi.fn(() => null);
  const router = createMemoryRouter(
    [{ path: '/a', loader, element: <Probe name="a" /> }, { path: '/b', element: <Probe name="b" /> }],
    { initialEntries: ['/a'], hydrationData: { loaderData: { 0: null } } },
  );
  render(<RouterProvider router={router} />);
  return { router, loader };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test('pushはSPA内を遷移し、backで戻る', async () => {
  const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => undefined);
  const { router } = open();
  await act(async () => current.push('/b'));
  await screen.findByText('b');
  await act(async () => current.back());
  await screen.findByText('a');
  expect(router.state.location.pathname).toBe('/a');
  expect(assign).not.toHaveBeenCalled();
});

test.each(['/oauth/authorize?x=1', '/api/health'])('Workerが返す%sへのpushはページ全体を移す', async (href) => {
  const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => undefined);
  const { router } = open();
  await act(async () => current.push(href));
  expect(assign).toHaveBeenCalledExactlyOnceWith(href);
  expect(router.state.location.pathname).toBe('/a');
});

test('refreshはloaderを読み直し、routerは再描画しても同じobjectである', async () => {
  const { loader } = open();
  const before = current;
  expect(loader).not.toHaveBeenCalled();
  await act(async () => current.refresh());
  expect(loader).toHaveBeenCalledOnce();
  expect(current).toBe(before);
});
