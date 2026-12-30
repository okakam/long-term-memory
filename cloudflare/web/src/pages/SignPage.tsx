import { useSearchParams } from 'react-router';

import { FirebaseAuthForm, type FirebaseAuthFormProps } from '../components/FirebaseAuthForm';
import { oauthAuthorizationContinuation } from '@/lib/oauth/continuation';

export function SignPage({ mode }: Pick<FirebaseAuthFormProps, 'mode'>) {
  const [searchParams] = useSearchParams();
  const continuation = oauthAuthorizationContinuation(searchParams.get('oauth_transaction'));
  // ログインと登録は同じ位置に描画されるので、`key`がないと入力値とエラーが残る。
  return <main className="auth-shell"><FirebaseAuthForm key={mode} mode={mode} continuation={continuation} /></main>;
}
