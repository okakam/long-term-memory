import { Link } from 'react-router';
import { useAppRouter } from '../navigation';
import { useEffect, useState } from 'react';

import { signOutFirebase, subscribeFirebaseAuth } from '../firebase-client';

export function AuthControls() {
  const router = useAppRouter();
  const [signedIn, setSignedIn] = useState(false);

  useEffect(() => subscribeFirebaseAuth(setSignedIn), []);

  if (!signedIn) return <span className="auth-actions"><Link className="button-primary" to="/sign-in">ログイン</Link></span>;
  return <button className="button-secondary" type="button" onClick={async () => { await signOutFirebase(); router.refresh(); }}>ログアウト</button>;
}
