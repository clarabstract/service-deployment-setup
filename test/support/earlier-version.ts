// Turns a service that this version put online into what 0.4.0 left: its own
// stub Actions and three apps, the script's credential, the pooled address,
// an image repository of its own, and the key table in the service's schema.
import { readFileSync, writeFileSync } from 'node:fs';
import { CHAT_APP } from '../../src/auth0/apps.ts';
import { newId } from './fake-auth0.ts';
import { GOOGLE_CLIENT, OWNER, type FakeWorld } from './fake-world.ts';

type Row = Record<string, any>;
export const OLD_REPOSITORY_BYTES = 10_500_000_000;

function addToState(w: FakeWorld, root: string, resources: readonly { type: string; name: string; index_key?: unknown; attributes: Row }[]): void {
  const file = `${w.stateDir}/${root}.tfstate`;
  const state = JSON.parse(readFileSync(file, 'utf8')) as { resources: Row[] };
  for (const { type, name, attributes, index_key } of resources) {
    state.resources.push({ mode: 'managed', type, name, instances: [{ ...(index_key === undefined ? {} : { index_key }), attributes }] });
  }
  writeFileSync(file, JSON.stringify(state));
}

export async function makeItAnEarlierVersions(w: FakeWorld): Promise<void> {
  const { auth0, google, name } = w;
  const audience = w.audience();
  const chat = auth0.client(CHAT_APP.name)!['client_id'];
  auth0.changeSettings((settings) => ({ ...settings, services: settings.services.filter((entry) => entry.audience !== audience) }));
  auth0.clients = auth0.clients.filter((client) => client['client_id'] !== chat);
  auth0.grants = auth0.grants.filter((grant) => grant['audience'] !== audience);
  for (const connection of auth0.connections) connection['clients'] = connection['clients'].filter((id: string) => id !== chat);

  const apps = ['owner', 'script', 'admin'].map((kind) => {
    const client: Row = {
      client_id: newId('cli'), name: `${name}-${kind}`, is_first_party: true, app_type: kind === 'script' ? 'non_interactive' : 'native', callbacks: [], client_metadata: { 'service-deployment-setup': name },
    };
    auth0.clients.push(client);
    auth0.grants.push({ id: newId('cgr'), client_id: client['client_id'], audience, subject_type: kind === 'script' ? 'client' : 'user', scope: [] });
    if (kind !== 'script') auth0.google!['clients'].push(client['client_id']);
    return { kind, id: client['client_id'] };
  });
  const actions = (['post-login', 'credentials-exchange'] as const).map((trigger) => {
    const id = newId('act');
    auth0.actions.push({ id, name: `${name}-${trigger}`, code: '// the stub', secrets: [], status: 'built' });
    auth0.bindings[trigger]!.push({ id: newId('bnd'), display_name: 'stub', action: { id, name: `${name}-${trigger}` } });
    return { trigger, id };
  });
  addToState(w, 'auth0', [
    ...apps.map(({ kind, id }) => ({ type: 'auth0_client', name: kind, ...(kind === 'admin' ? { index_key: 0 } : {}), attributes: { id } })),
    ...actions.map(({ trigger, id }) => ({ type: 'auth0_action', name: trigger.replace('-', '_'), attributes: { id } })),
    { type: 'auth0_connection', name: 'google', attributes: { id: auth0.google!['id'], options: [{ client_id: GOOGLE_CLIENT.id }] } },
  ]);

  const pooled = `${name}-database-url`;
  const reader = google.roles.get(`${name}-direct-database-url`)!;
  google.secrets.set(pooled, [{ version: 1, value: w.secret('direct-database-url').replace('@ep.', '@ep-pooler.'), state: 'ENABLED' }]);
  google.roles.set(pooled, structuredClone(reader));
  google.secrets.set(`${name}-script-credential`, [{ version: 1, value: 'earlier-script-secret-0123456789', state: 'ENABLED' }]);
  addToState(w, 'google', [
    ...[['database_url', pooled], ['script_credential', `${name}-script-credential`]].map(([index_key, id]) => ({ type: 'google_secret_manager_secret', name: 'service', index_key, attributes: { id } })),
    { type: 'google_artifact_registry_repository', name: 'images', attributes: { id: `${name}-images` } },
  ]);
  google.registry.repositories.set(`us-west1/${name}-images`, new Map());
  google.registry.settings.set(`us-west1/${name}-images`, { sizeBytes: String(OLD_REPOSITORY_BYTES) });

  const service = w.service()!;
  service.config = '';
  const revision = service.revisions.at(-1)!;
  revision.labels = { 'service-deployment-setup': service.marker };
  revision.secretSettings = { DATABASE_URL: { secret: pooled, version: '1' }, DIRECT_DATABASE_URL: revision.secretSettings['DATABASE_URL']! };
  await w.database.asSuperuser(`
    ALTER TABLE service_runtime.idempotency_key SET SCHEMA app;
    DROP SCHEMA service_runtime CASCADE; DROP SCHEMA record_history CASCADE;`);
  if (!auth0.people.has(OWNER)) throw new Error('the owner has to be let in for the first apply');
}
