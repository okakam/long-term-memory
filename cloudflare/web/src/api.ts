import { redirect } from 'react-router';

/** 読み取りAPIの401以外の失敗。`ErrorPage`が`status`で表示を分ける。 */
export class ApiError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`API request failed: ${status}`);
    this.name = 'ApiError';
    this.status = status;
  }
}

/**
 * loaderから読み取りAPIを呼ぶ。sessionがない・切れた(401)ときだけ`/sign-in`へ移す。
 * それ以外の失敗と通信断は、ログインし直しても直らないので例外にして`ErrorPage`で再試行させる。
 */
export async function apiGet<T>(path: string, signal?: AbortSignal): Promise<T> {
  // `cache-control`を返さないGET API(tokenの情報、projectの一覧など)もあるので、送る側でcacheを使わせない。
  const response = await fetch(path, { signal, cache: 'no-store' });
  if (response.status === 401) throw redirect('/sign-in');
  if (!response.ok) throw new ApiError(response.status);
  return await response.json() as T;
}
