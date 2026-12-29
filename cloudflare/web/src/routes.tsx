import { Outlet, type RouteObject } from 'react-router';

import { Header } from '@/components/Header';
import type { MeResponse } from '@/lib/http/view-types';

import { ApiError, apiGet } from './api';
import { ErrorPage } from './pages/ErrorPage';
import { SignPage } from './pages/SignPage';

function AppShell() {
  return <><Header /><Outlet /></>;
}

/** SPAの全route。ログインが要る画面は、sessionを確かめる`id: 'session'`のlayoutの`children`へ置く。 */
export const routes: RouteObject[] = [
  {
    element: <AppShell />,
    children: [
      { path: '/sign-in/*', element: <SignPage mode="sign-in" /> },
      { path: '/sign-up/*', element: <SignPage mode="sign-up" /> },
      {
        id: 'session',
        loader: ({ request }) => apiGet<MeResponse>('/api/auth/me', request.signal),
        element: <Outlet />,
        errorElement: <ErrorPage />,
        // 最初の読み込みが終わるまでの表示。Headerは先に出す。
        hydrateFallbackElement: <main aria-busy="true" />,
        children: [
          { path: '*', loader: () => { throw new ApiError(404); }, errorElement: <ErrorPage /> },
        ],
      },
    ],
  },
];
