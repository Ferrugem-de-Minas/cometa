/**
 * Cometa works 100% offline. Upstream expects a logged-in account with a
 * personal organization fetched from a cloud API, so we create a local
 * session and answer those API calls locally (see localApi).
 */
import { tr } from '../common/i18n';
export const LOCAL_ACCOUNT_ID = 'acct_cometa_local';
export const LOCAL_SESSION_ID = 'sess_cometa_local';
export const LOCAL_ORG_ID = 'org_cometa_local';

const organization = {
  id: LOCAL_ORG_ID,
  name: 'pessoal',
  display_name: tr('Pessoal', 'Personal'),
  metadata: { organizationType: 'personal', ownerAccountId: LOCAL_ACCOUNT_ID },
};

const user = {
  id: LOCAL_ACCOUNT_ID,
  email: 'local@cometa.app',
  name: tr('Você', 'You'),
  picture: '',
  bio: '',
  github: '',
  linkedin: '',
  twitter: '',
  identities: null,
  given_name: tr('Você', 'You'),
  family_name: '',
};

const currentPlan = {
  isActive: true,
  period: 'month',
  planId: 'cometa-local',
  price: 0,
  quantity: 1,
  type: 'enterprise',
  planName: 'Local',
};

const features = {
  features: {
    gitSync: { enabled: true },
    orgBasicRbac: { enabled: false },
  },
  billing: { isActive: true, expirationWarningMessage: '', expirationErrorMessage: '', accessDenied: false },
};

export class LocalApiNotAvailable extends Error {
  constructor(path: string) {
    super(tr(`Recurso de nuvem indisponível no Cometa (${path}). Tudo é salvo localmente.`, `Cloud feature unavailable in Cometa (${path}). Everything is saved locally.`));
  }
}

export async function localApi<T>(method: string, path: string): Promise<T> {
  const clean = path.split('?')[0];
  const reply = (v: unknown) => v as T;
  if (method === 'GET') {
    if (clean === '/v1/organizations') return reply({ organizations: [organization] });
    if (clean === '/v1/user/profile') return reply(user);
    if (clean === '/v1/billing/current-plan') return reply(currentPlan);
    if (clean === '/auth/whoami') {
      return reply({ accountId: LOCAL_ACCOUNT_ID, email: user.email, firstName: user.given_name, lastName: '' });
    }
    if (/^\/v1\/organizations\/[^/]+\/features$/.test(clean)) return reply(features);
    if (/^\/v1\/organizations\/[^/]+\/storage-rule$/.test(clean)) return reply({ storage: 'local_only', isOverridden: false });
    if (/^\/v1\/organizations\/[^/]+\/team-projects$/.test(clean)) return reply({ data: [] });
    if (/^\/v1\/organizations\/[^/]+\/user-permissions$/.test(clean)) {
      return reply({ 'own:organization': true, 'read:membership': true, 'create:invitation': false, 'delete:membership': false, 'update:membership': false });
    }
    if (/^\/v1\/organizations\/[^/]+\/(members|invites|collaborators)/.test(clean)) return reply({ data: [], members: [], invitations: [], total: 0, start: 0, limit: 0 });
    if (clean === '/v1/organizations/roles') return reply([]);
    if (/^\/v1\/organizations\/[^/]+\/my-project-keys$/.test(clean)) return reply({ projectKeys: [], members: [] });
    if (/^\/v1\/organizations\/[^/]+$/.test(clean)) return reply(organization);
  }
  if (clean === '/auth/logout') return reply(undefined);
  // AI features need Kong's cloud; report them as unavailable.
  if (method === 'POST' && clean === '/v1/access') return reply({ enabled: false });
  throw new LocalApiNotAvailable(path);
}

/** Creates the local session the first time Cometa runs. */
export async function ensureLocalSession() {
  const { userSession } = await import('../models');
  const { setSessionData } = await import('../account/session');
  const current = await userSession.getOrCreate();
  if (current.id === LOCAL_SESSION_ID) return;
  await setSessionData(
    LOCAL_SESSION_ID,
    LOCAL_ACCOUNT_ID,
    user.given_name,
    '',
    user.email,
    { kty: 'oct', k: 'Y29tZXRh', alg: 'A256GCM', ext: true } as JsonWebKey,
    { kty: 'RSA', n: '', e: 'AQAB', alg: 'RSA-OAEP-256', ext: true } as JsonWebKey,
    { iv: '', t: '', d: '', ad: '' } as any,
  );
  localStorage.setItem('hasSeenOnboardingV10', 'true');
  localStorage.setItem('hasUserLoggedInBefore', 'true');
  localStorage.setItem('prefers-project-type', 'local');
}
