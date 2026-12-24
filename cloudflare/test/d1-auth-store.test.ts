import { defineAuthStoreContract } from '../../tests/contracts/auth-store.contract';
import { D1AuthStore } from '../src/storage/d1-auth-store';
import { freshD1 } from './d1-helpers';

defineAuthStoreContract('D1', async () => new D1AuthStore(await freshD1()));
