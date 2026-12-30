import { getOAuthConfiguration } from './config';
import type { OAuthIdentityProvider } from './identity';
import { OAuthServiceCore } from './service-core';
import { getOAuthStore, type OAuthStoreLike } from './store';

export * from './service-core';

type OAuthServiceOptions = {
  store?: OAuthStoreLike;
  identityProvider?: OAuthIdentityProvider;
  now?: () => Date;
  configuration?: ReturnType<typeof getOAuthConfiguration>;
};

/** Node版。storeを省略したときは既定のstoreを使い、identity providerを省略したときは誰も認証しない。 */
export class OAuthService extends OAuthServiceCore {
  constructor(options: OAuthServiceOptions = {}) {
    super({
      store: options.store ?? getOAuthStore,
      identityProvider: options.identityProvider ?? { getPrincipal: async () => null },
      now: options.now,
      configuration: options.configuration,
    });
  }
}
