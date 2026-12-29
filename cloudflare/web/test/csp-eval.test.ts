import { expect, test, vi } from 'vitest';

// CSPは`unsafe-eval`を許可しない。zodは`new Function`を試して失敗を握りつぶすが、browserはそれもCSP違反として報告する。
test('SPAの起動でevalを試さない(new Functionを呼ばない)', async () => {
  const constructed: unknown[][] = [];
  vi.stubGlobal('Function', new Proxy(Function, {
    construct(target, args: string[]) {
      constructed.push(args);
      return Reflect.construct(target, args) as object;
    },
  }));
  // 起動で読み込まれるmoduleだけを調べるので、読み取りAPIは応答させない。
  vi.stubGlobal('fetch', () => new Promise<Response>(() => {}));
  document.body.innerHTML = '<div id="root"></div>';

  await import('../src/main');

  expect(constructed).toEqual([]);
});
