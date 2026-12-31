import { Navigate, useLocation, useSearchParams } from 'react-router';

import { FirebaseAuthForm } from '../components/FirebaseAuthForm';
import { oauthAuthorizationContinuation } from '@/lib/oauth/continuation';

export function SignPage() {
  const [searchParams] = useSearchParams();
  const continuation = oauthAuthorizationContinuation(searchParams.get('oauth_transaction'));
  return <main className="auth-shell"><FirebaseAuthForm continuation={continuation} /></main>;
}

/** 以前の登録画面のURL。OAuthの途中でも続けられるよう、queryを保ってログイン画面へ移す。 */
export function SignUpRedirect() {
  const { search } = useLocation();
  return <Navigate to={{ pathname: '/sign-in', search }} replace />;
}
