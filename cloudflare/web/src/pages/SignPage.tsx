import { useEffect, useState } from 'react';
import { Navigate, useLocation, useSearchParams } from 'react-router';

import { useReducedMotion } from '../cinema/motion';
import { INTRO_MS, TitleSequence } from '../cinema/TitleSequence';
import { FirebaseAuthForm } from '../components/FirebaseAuthForm';
import { oauthAuthorizationContinuation } from '@/lib/oauth/continuation';

const INTRO_SEEN_KEY = 'ltm:intro-seen';

// 保存領域を使えない設定でも、ログインはできるようにする。
function introSeen(): boolean {
  try {
    return sessionStorage.getItem(INTRO_SEEN_KEY) === '1';
  } catch {
    return false;
  }
}

function rememberIntro(): void {
  try {
    sessionStorage.setItem(INTRO_SEEN_KEY, '1');
  } catch {
    // 次も最初から見せるだけなので、何もしない。
  }
}

export function SignPage() {
  const [searchParams] = useSearchParams();
  const continuation = oauthAuthorizationContinuation(searchParams.get('oauth_transaction'));
  const reduced = useReducedMotion();
  const [finished, setFinished] = useState(introSeen);
  const done = finished || reduced;

  useEffect(() => {
    if (done) {
      rememberIntro();
      return;
    }
    const skip = () => setFinished(true);
    const timer = setTimeout(skip, INTRO_MS);
    window.addEventListener('keydown', skip);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('keydown', skip);
    };
  }, [done]);

  return (
    <main className="auth-shell" data-intro={done ? 'done' : 'playing'} onPointerDown={() => setFinished(true)}>
      <TitleSequence done={done} />
      <FirebaseAuthForm continuation={continuation} />
    </main>
  );
}

/** 以前の登録画面のURL。OAuthの途中でも続けられるよう、queryを保ってログイン画面へ移す。 */
export function SignUpRedirect() {
  const { search } = useLocation();
  return <Navigate to={{ pathname: '/sign-in', search }} replace />;
}
