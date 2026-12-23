import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { hermesStoredAuthorization } from '../src/auth/hermesAuthorization.js';
import { hermesHome } from '../src/install/adapters.js';

const homes: string[] = [];
afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});
const NOW = Date.parse('2026-12-23T06:00:00Z');
const CONFIG =
  'mcp_servers:\n  mnemonik:\n    url: https://api.mnemonik.dev/mcp\n    auth: oauth\n';

async function machine(config = CONFIG, tokens?: string, profile?: string) {
  const home = await mkdtemp(join(tmpdir(), 'hermes-auth-'));
  homes.push(home);
  const root = join(home, '.hermes');
  const folder = profile ? join(root, 'profiles', profile) : root;
  await mkdir(join(folder, 'mcp-tokens'), { recursive: true });
  if (profile) await writeFile(join(root, 'active_profile'), `${profile}\n`);
  await writeFile(join(folder, 'config.yaml'), config);
  if (tokens !== undefined) await writeFile(join(folder, 'mcp-tokens', 'mnemonik.json'), tokens);
  return { read: () => hermesStoredAuthorization({ home, env: {}, now: () => NOW }), home, folder };
}
const tokens = (more: object) => JSON.stringify({ access_token: 'secret-a', ...more });

it.each([
  ['a current token', tokens({ expires_at: NOW / 1000 + 60 }), 'authorized'],
  [
    'an expired token it can renew',
    tokens({ expires_at: NOW / 1000 - 1, refresh_token: 'secret-r' }),
    'renewable',
  ],
  ['an expired token it cannot renew', tokens({ expires_at: NOW / 1000 - 1 }), 'missing'],
  ['no stored sign-in', undefined, 'missing'],
  ['a damaged file', 'not json secret-x', 'unreadable'],
])('%s', async (_name, stored, state) => {
  const answer = await (await machine(CONFIG, stored)).read();
  expect(answer?.state).toBe(state);
  expect(JSON.stringify(answer)).not.toContain('secret');
});

it('reads Companion from its own store, apart from the project connection', async () => {
  const both = `${CONFIG}  mnemonik-companion:\n    url: https://api.mnemonik.dev/companion/mcp\n    auth: oauth\n`;
  const { home, folder, read } = await machine(both, tokens({ expires_at: NOW / 1000 + 60 }));
  const companion = () =>
    hermesStoredAuthorization({ home, env: {}, now: () => NOW }, 'mnemonik-companion');
  expect((await read())?.state).toBe('authorized');
  expect((await companion())?.state).toBe('missing');
  await writeFile(
    join(folder, 'mcp-tokens', 'mnemonik-companion.json'),
    tokens({ expires_at: NOW / 1000 + 60 })
  );
  expect((await companion())?.state).toBe('authorized');
});

it('has nothing to say without our connection, or with settings it cannot read', async () => {
  expect(await (await machine('model: x\n')).read()).toBeUndefined();
  expect(await (await machine('a: [\n')).read()).toBeUndefined();
});

it('looks in the profile the person last switched to', async () => {
  const { read, home, folder } = await machine(
    CONFIG,
    tokens({ expires_at: NOW / 1000 + 60 }),
    'work'
  );
  expect(hermesHome(home, {}, 'linux')).toBe(folder);
  expect((await read())?.state).toBe('authorized');
  // A named profile folder is taken as given, and a path is never a profile name.
  expect(hermesHome(home, { HERMES_HOME: join(home, 'profiles', 'x') }, 'linux')).toBe(
    join(home, 'profiles', 'x')
  );
  await writeFile(join(home, '.hermes', 'active_profile'), '../../elsewhere');
  expect(hermesHome(home, {}, 'linux')).toBe(join(home, '.hermes'));
});
