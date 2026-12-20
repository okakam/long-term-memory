import { defineOAuthServiceContract } from '../../tests/contracts/oauth-service.contract';
import { D1OAuthStore } from '../src/storage/d1-oauth-store';
import { freshD1 } from './d1-helpers';

defineOAuthServiceContract('D1', async () => new D1OAuthStore(await freshD1()));
