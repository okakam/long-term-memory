import { useMemo } from 'react';
import { useNavigate, useRevalidator } from 'react-router';

export interface AppRouter {
  push(href: string): void;
  refresh(): void;
  back(): void;
}

/** SPAの画面ではなくWorkerが応答するpath。OAuthの同意画面(`/oauth/authorize`)もWorkerのHTMLである。 */
const workerPathPrefixes = ['/oauth/', '/api/'];

/** `next/navigation`の`useRouter`の代わり。Next.jsと同じく、再描画しても同じobjectを返す。 */
export function useRouter(): AppRouter {
  const navigate = useNavigate();
  const { revalidate } = useRevalidator();
  return useMemo(() => ({
    push(href) {
      if (workerPathPrefixes.some((prefix) => href.startsWith(prefix))) window.location.assign(href);
      else void navigate(href);
    },
    refresh() { void revalidate(); },
    back() { void navigate(-1); },
  }), [navigate, revalidate]);
}
