import { getOAuthConfiguration } from './config';
import { FirebaseOAuthIdentityProvider, type OAuthIdentityProvider } from './identity';
import { OAuthServiceCore } from './service-core';
import { getOAuthStore, type OAuthStoreLike } from './store';

export * from './service-core';

type OAuthServiceOptions = {
  store?: OAuthStoreLike;
  identityProvider?: OAuthIdentityProvider;
  now?: () => Date;
  configuration?: ReturnType<typeof getOAuthConfiguration>;
};

/** Cloud Run用。identity providerとstoreを省略したときはFirebase sessionと既定のstoreを使う。 */
export class OAuthService extends OAuthServiceCore {
  constructor(options: OAuthServiceOptions = {}) {
    super({
      store: options.store ?? getOAuthStore,
      identityProvider: options.identityProvider ?? new FirebaseOAuthIdentityProvider(),
      now: options.now,
      configuration: options.configuration,
    });
  }
}
