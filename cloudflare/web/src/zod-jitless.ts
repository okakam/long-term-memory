import { config } from 'zod/v4/core';

// CSPは`unsafe-eval`を許可しない。zodは`new Function`を使えるか試し、失敗は握りつぶすが、browserはCSP違反として報告する。
// 試すのは最初のschemaを作るときなので、`main.tsx`で最初にimportする。設定は`globalThis`にあり、`src/`のzodにも効く。
config({ jitless: true });
