import { useAppRouter } from '../navigation';
import { useState } from 'react';

import { establishSession, signInWithGoogle } from '../firebase-client';
import { getFirebaseAuthErrorMessage } from '@/lib/auth/auth-error';

export type FirebaseAuthFormProps = {
  continuation?: string | null;
};

type AuthRouter = Pick<ReturnType<typeof useAppRouter>, 'push' | 'refresh'>;

export async function completeFirebaseAuth(
  credential: Awaited<ReturnType<typeof signInWithGoogle>>,
  continuation: string | null | undefined,
  router: AuthRouter,
): Promise<void> {
  await establishSession(credential);
  router.push(continuation ?? '/');
  router.refresh();
}

/** ログインの手段はGoogleだけにする。初めてのログインでアカウントができるので、登録の画面は持たない。 */
export function FirebaseAuthForm({ continuation = null }: FirebaseAuthFormProps) {
  const router = useAppRouter();
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function google() {
    setPending(true);
    setError(null);
    try {
      await completeFirebaseAuth(await signInWithGoogle(), continuation, router);
    } catch (cause) {
      setError(getFirebaseAuthErrorMessage(cause, 'Google認証に失敗しました'));
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="auth-card">
      <p className="eyebrow">ACCOUNT</p>
      <h1>ログイン</h1>
      <p>okakam.net のGoogleアカウントでログインしてください。</p>
      <button className="primary" type="button" onClick={google} disabled={pending}>{pending ? '処理中…' : 'Googleでログイン'}</button>
      {error ? <p className="error-message">{error}</p> : null}
    </section>
  );
}
