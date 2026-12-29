import { render } from '@testing-library/react';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { vi } from 'vitest';

import type { MeResponse } from '@/lib/http/view-types';

import { routes } from '../src/routes';

// SPAのtestの共通部品。`firebase-client`のmockは、使う各test fileで`vi.mock`する。

export type Reply = number | 'network-error' | object;
/** 応答を呼び出しのたびに決める。書き込みで後の応答を変えるときに使う。 */
export type ReplyFactory = (init?: RequestInit) => Reply;

export const me: MeResponse = { user_id: 'user-1', can_manage_shared: false };

/**
 * pathごとの応答を決める。keyは`'PUT /path'`のようにmethodを付けると、そのmethodだけに使う(pathだけのkeyより優先)。
 * 数値は本文が`{}`のstatus、`Response`はそのまま、他のobjectは200のJSON。決めていないpathは通信エラーにする。
 */
export function respond(replies: Record<string, Reply | ReplyFactory>) {
  const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
    const found = replies[`${init?.method ?? 'GET'} ${path}`] ?? replies[path] ?? 'network-error';
    const reply = typeof found === 'function' ? (found as ReplyFactory)(init) : found;
    if (reply === 'network-error') throw new TypeError('Failed to fetch');
    if (reply instanceof Response) return reply.clone();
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
