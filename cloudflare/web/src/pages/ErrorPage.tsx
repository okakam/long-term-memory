import { useRevalidator, useRouteError } from 'react-router';

import { ApiError } from '../api';

function errorMessage(error: unknown): string {
  const status = error instanceof ApiError ? error.status : null;
  if (status === 403) return 'このプロジェクトへのアクセス権がありません。';
  if (status === 404) return '見つかりませんでした。';
  return '読み込みに失敗しました。';
}

/** loaderの失敗と描画中の例外の表示。各routeの`errorElement`に置き、Headerは外枠に残す。 */
export function ErrorPage() {
  const error = useRouteError();
  const { revalidate } = useRevalidator();
  return (
    <main>
      <p role="alert">{errorMessage(error)}</p>
      <button className="button-secondary" type="button" onClick={() => void revalidate()}>再試行</button>
    </main>
  );
}
