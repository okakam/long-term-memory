import { render } from '@testing-library/react';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { vi } from 'vitest';

import type { MeResponse } from '@/lib/http/view-types';

import { routes } from '../src/routes';

// SPAのtestの共通部品。`firebase-client`のmockは、使う各test fileで`vi.mock`する。

export type Reply = number | 'network-error' | object;

export const me: MeResponse = { user_id: 'user-1', can_manage_shared: false };

/** pathごとの応答を決める。数値は本文が`{}`のstatus、objectは200のJSON。決めていないpathは通信エラーにする。 */
export function respond(replies: Record<string, Reply>) {
  const fetchMock = vi.fn(async (path: string) => {
    const reply = replies[path] ?? 'network-error';
    if (reply === 'network-error') throw new TypeError('Failed to fetch');
    return typeof reply === 'number' ? Response.json({}, { status: reply }) : Response.json(reply);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

export function open(path: string) {
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(<RouterProvider router={router} />);
  return router;
}
