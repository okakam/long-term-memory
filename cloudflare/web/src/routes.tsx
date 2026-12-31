import { Outlet, ScrollRestoration, useLocation, type RouteObject } from 'react-router';

import { Backdrop } from './cinema/Backdrop';
import { sceneFor } from './cinema/scenes';
import { SceneTransition } from './cinema/SceneTransition';
import { Header } from './components/Header';
import type { MeResponse } from '@/lib/http/view-types';

import { ApiError, apiGet } from './api';
import { ErrorPage } from './pages/ErrorPage';
import {
  DashboardPage,
  dashboardLoader,
  MemoryEditPage,
  memoryEditLoader,
  ProjectManagementPage,
  projectManagementLoader,
  TokenSettingsPage,
  tokenSettingsLoader,
} from './pages/manage-pages';
import {
  GraphPage,
  graphLoader,
  MemoriesPage,
  memoriesLoader,
  MemoryDetailPage,
  memoryLoader,
  ProjectPage,
  projectLoader,
  ProjectsPage,
  projectsLoader,
  SearchPage,
  searchLoader,
} from './pages/read-pages';
import { SignPage, SignUpRedirect } from './pages/SignPage';

function AppShell() {
  // 画面を移ったら先頭から表示する。data modeではscriptを描画しないので、CSPに影響しない。
  const scene = sceneFor(useLocation().pathname);
  return (
    <div className="app" data-accent={scene.accent}>
      <Backdrop scene={scene} />
      <Header />
      <div className="scene-strip" aria-hidden="true"><b>{scene.code}</b><span>{scene.name}</span><i /></div>
      <Outlet />
      <SceneTransition />
      <ScrollRestoration />
    </div>
  );
}

/** SPAの全route。ログインが要る画面は、sessionを確かめる`id: 'session'`のlayoutの`children`へ置く。 */
export const routes: RouteObject[] = [
  {
    element: <AppShell />,
    children: [
      { path: '/sign-in/*', element: <SignPage /> },
      { path: '/sign-up/*', element: <SignUpRedirect /> },
      {
        id: 'session',
        loader: ({ request }) => apiGet<MeResponse>('/api/auth/me', request.signal),
        element: <Outlet />,
        errorElement: <ErrorPage />,
        // 最初の読み込みが終わるまでの表示。Headerは先に出す。
        hydrateFallbackElement: <main aria-busy="true" />,
        children: [
          {
            // 各画面の失敗を、ここでまとめて表示する。
            errorElement: <ErrorPage />,
            children: [
              { path: '/', loader: projectsLoader, element: <ProjectsPage /> },
              { path: '/search', loader: searchLoader, element: <SearchPage /> },
              { path: '/p/:slug', loader: projectLoader, element: <ProjectPage /> },
              { path: '/p/:slug/graph', loader: graphLoader, element: <GraphPage /> },
              { path: '/p/:slug/memories', loader: memoriesLoader, element: <MemoriesPage /> },
              { path: '/p/:slug/memories/:name', loader: memoryLoader, element: <MemoryDetailPage /> },
              { path: '/p/:slug/memories/:name/edit', loader: memoryEditLoader, element: <MemoryEditPage /> },
              { path: '/projects', loader: projectManagementLoader, element: <ProjectManagementPage /> },
              { path: '/dashboard', loader: dashboardLoader, element: <DashboardPage /> },
              { path: '/settings/tokens', loader: tokenSettingsLoader, element: <TokenSettingsPage /> },
              // loaderが必ず失敗するので`element`は描画されない。ないとReact Routerが警告する。
              { path: '*', loader: () => { throw new ApiError(404); }, element: <></> },
            ],
          },
        ],
      },
    ],
  },
];
