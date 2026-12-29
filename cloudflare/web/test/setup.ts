import { createRequire, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

// `vite.config.ts`の`resolve.dedupe`は、testでViteを通さず読み込む依存には効かない。ルートの`node_modules`にある依存
// (`@xyflow/react`)も、SPAと同じ`cloudflare/`のReactを読むようにする。
const webRequire = createRequire(import.meta.url);
// `webRequire.resolve`もこのhookを通るので、再帰を止める。
let resolving = false;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (resolving || !/^react(-dom)?($|\/)/.test(specifier)) return nextResolve(specifier, context);
    resolving = true;
    try {
      // CJSの`require`は`parentURL`の差し替えが効かないので、解決先を直接返す。
      return { url: pathToFileURL(webRequire.resolve(specifier)).href, shortCircuit: true };
    } finally {
      resolving = false;
    }
  },
});
