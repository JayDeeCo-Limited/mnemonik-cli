import { execFile } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { promisify } from 'node:util';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { guardNpmLaunch, installBootstrap, npmSource, unpack } from '../src/runtime/bootstrap.js';
import { RuntimeStore, hash } from '../src/runtime/store.js';
import { releasePackageNames } from '../src/runtime/releaseSource.js';
import { updateCli } from '../src/runtime/selfUpdate.js';
import { allowExternalNetwork } from './setup/localNetworkOnly.js';
import packageJson from '../package.json' with { type: 'json' };

// npmSource reads the published tarball, so this file works against the real
// registry rather than an injected transport.
allowExternalNetwork();

// The packed CLI is this workspace package, whose version the release bot bumps
// on every release; the tests below pin what `--version` prints to that file.
const running: string = packageJson.version;

const exec = promisify(execFile);
const repo = resolve(import.meta.dirname, '../../..');
const names = [
  'cli',
  'shared',
  'local-setup',
  'credentials',
  'claude-code-hooks',
  'codex-hooks',
  'cursor-hooks',
  'antigravity-hooks',
  'hermes-hooks',
  'scanner',
];
let fixture: string;
const packs = new Map<string, string>();
beforeAll(async () => {
  fixture = await mkdtemp(join(tmpdir(), 'runtime-pack-'));
  for (const name of names) {
    const { stdout } = await exec(
      'npm',
      ['pack', '--ignore-scripts', '--json', '--pack-destination', fixture],
      { cwd: join(repo, 'packages', name), maxBuffer: 8 * 1024 * 1024 }
    );
    packs.set(name, join(fixture, JSON.parse(stdout)[0].filename));
  }
}, 240_000);
afterAll(async () => {
  await rm(fixture, { recursive: true, force: true });
});

/** A signed dependency-free release made from the packed CLI, served the way updateCli fetches it. */
async function signedRelease(prefix: string, version: string, marker: string) {
  const dir = join(fixture, `release-${version}`);
  for (const [name, bytes] of Object.entries(unpack(await readFile(packs.get('cli')!)))) {
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await writeFile(join(dir, name), bytes);
  }
  const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
  delete pkg.dependencies;
  await writeFile(join(dir, 'package.json'), JSON.stringify({ ...pkg, version }));
  await writeFile(
    join(dir, 'dist/bin.js'),
    `${await readFile(join(dir, 'dist/bin.js'))}${marker}\n`
  );
  await mkdir(join(dir, 'dist/vendor/shared'), { recursive: true });
  for (const name of ['runtimeReader.js', 'runtimeSigners.js'])
    await cp(
      join(prefix, 'node_modules/@mnemonik/shared/dist', name),
      join(dir, 'dist/vendor/shared', name)
    );
  const { stdout } = await exec('npm', ['pack', '--ignore-scripts', '--json'], { cwd: dir });
  const tarball = await readFile(join(dir, JSON.parse(stdout)[0].filename));
  const integrity = 'sha512-' + createHash('sha512').update(tarball).digest('base64');
  const address = `https://registry.npmjs.org/@mnemonik/cli/-/cli-${version}.tgz`;
  const manifest = Buffer.from(
    JSON.stringify({
      schemaVersion: 1,
      version,
      packages: Object.fromEntries(
        releasePackageNames.map((name) => [
          name,
          { version, integrity: name === '@mnemonik/cli' ? integrity : 'sha512-Zml4dHVyZQ==' },
        ])
      ),
    })
  );
  const pair = generateKeyPairSync('ed25519');
  const keyId = randomBytes(8);
  const publicKey = pair.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const fileSignature = sign(null, manifest, pair.privateKey);
  const signature = [
    'untrusted comment: fixture signature',
    Buffer.concat([Buffer.from('Ed'), keyId, fileSignature]).toString('base64'),
    'trusted comment: fixture release',
    sign(
      null,
      Buffer.concat([fileSignature, Buffer.from('fixture release')]),
      pair.privateKey
    ).toString('base64'),
    '',
  ].join('\n');
  const fetcher: typeof fetch = async (url) => {
    const requested = String(url);
    if (requested.endsWith('/release-packages.json')) return new Response(manifest);
    if (requested.endsWith('/release-packages.json.minisig')) return new Response(signature);
    if (requested === address) return new Response(tarball);
    return Response.json({ name: '@mnemonik/cli', version, dist: { integrity, tarball: address } });
  };
  return {
    fetcher,
    releaseKey: Buffer.concat([Buffer.from('Ed'), keyId, publicKey]).toString('base64'),
  };
}

async function installFixture(name: string) {
  const prefix = join(fixture, `${name}-prefix`);
  const state = join(fixture, `${name}-home/.local/state/mnemonik`);
  const cache = join(fixture, `${name}-cache`);
  await mkdir(prefix);
  const dependencies = Object.fromEntries(
    ['cli', 'shared', 'local-setup', 'credentials'].map((packageName) => [
      '@mnemonik/' + packageName,
      pathToFileURL(packs.get(packageName)!).href,
    ])
  );
  await writeFile(
    join(prefix, 'package.json'),
    JSON.stringify({ private: true, dependencies, overrides: dependencies })
  );
  await exec('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: prefix,
    env: { ...process.env, npm_config_cache: cache },
    timeout: 90_000,
  });
  return { prefix, state, cache, env: { ...process.env, MNEMONIK_STATE_DIR: state } };
}

// Fixed tar controls keep every header checksum valid so rejection exercises the intended guard.
function archive(entries: Array<{ name: string; kind?: string; body?: string }>) {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512),
      body = Buffer.from(entry.body ?? '');
    header.write(entry.name, 0, 100, 'utf8');
    header.write(body.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
    header.fill(32, 148, 156);
    header.write(entry.kind ?? '0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write(
      [...header]
        .reduce((sum, byte) => sum + byte, 0)
        .toString(8)
        .padStart(6, '0') + '\0 ',
      148,
      8,
      'ascii'
    );
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

it('reads the genuine DefinitelyTyped root shape and the standard npm root without changing package bytes', () => {
  const manifest = JSON.stringify({ name: '@types/estree', version: '1.0.9' });
  const files = unpack(
    archive([
      { name: 'estree/', kind: '5' },
      { name: 'estree/LICENSE', body: 'license' },
      { name: 'estree/index.d.ts', body: 'export interface Node {}' },
      { name: 'estree/package.json', body: manifest },
    ])
  );
  expect(Object.keys(files)).toEqual(['LICENSE', 'index.d.ts', 'package.json']);
  expect(files['package.json']).toEqual(Buffer.from(manifest));
  expect(
    unpack(archive([{ name: 'package/package.json', body: manifest }]))['package.json']
  ).toEqual(Buffer.from(manifest));
});

it.each([
  ['wrong manifest identity', [{ name: 'estree/package.json', body: '{"name":"other"}' }]],
  ['wrong types identity', [{ name: 'estree/package.json', body: '{"name":"@types/other"}' }]],
  ['missing manifest', [{ name: 'estree/index.d.ts' }]],
  ['invalid manifest', [{ name: 'estree/package.json', body: '{' }]],
  [
    'mixed roots',
    [{ name: 'estree/package.json', body: '{"name":"@types/estree"}' }, { name: 'package/escape' }],
  ],
  ['traversal', [{ name: 'package/../escape' }]],
  ['directory traversal', [{ name: 'package/../escape', kind: '5' }]],
  ['absolute path', [{ name: '/package/escape' }]],
  ['symlink', [{ name: 'package/link', kind: '2' }]],
  ['hard link', [{ name: 'package/link', kind: '1' }]],
  ['extended header', [{ name: 'package/metadata', kind: 'x' }]],
  ['duplicate path', [{ name: 'package/file' }, { name: 'package/file' }]],
] satisfies Array<[string, Array<{ name: string; kind?: string; body?: string }>]>)(
  'rejects %s archive entries',
  (_label, entries) => {
    expect(() => unpack(archive(entries))).toThrow(
      expect.objectContaining({ reason: 'permission' })
    );
  }
);

it('every packed publishable package has no install lifecycle scripts', async () => {
  for (const name of names) {
    const files = unpack(await readFile(packs.get(name)!));
    const pkg = JSON.parse(files['package.json']!.toString());
    for (const script of ['preinstall', 'install', 'postinstall'])
      expect(pkg.scripts?.[script], `${name}:${script}`).toBeUndefined();
  }
});

it('refuses a changed installed dependency before the first runtime import', async () => {
  const { prefix, env } = await installFixture('tampered');
  const dependency = join(prefix, 'node_modules/@mnemonik/local-setup/dist/index.js');
  const bytes = await readFile(dependency);
  bytes[0] = (bytes[0] ?? 0) ^ 1;
  await writeFile(dependency, bytes);
  await expect(
    exec(process.execPath, [join(prefix, 'node_modules/@mnemonik/cli/dist/bin.js'), '--version'], {
      env,
      timeout: 90_000,
    })
  ).rejects.toMatchObject({
    code: 1,
    stderr:
      'The installed Mnemonik files do not match what Mnemonik published.\nRun npx -y @mnemonik/cli@latest install to replace them.\n',
    stdout: '',
  });
}, 240_000);

it('executes the packed CLI from an npm prefix, hands off, and runs after the prefix is deleted', async () => {
  const { prefix, state, cache, env } = await installFixture('npm');
  const { stdout } = await exec(
    process.execPath,
    [join(prefix, 'node_modules/@mnemonik/cli/dist/bin.js'), '--version'],
    { env, timeout: 90_000 }
  );
  expect(stdout.trim()).toBe(running);
  const store = new RuntimeStore(state);
  const runtime = await store.verifyRuntime('cli');
  const bin = join(runtime.directory, 'node_modules/@mnemonik/cli/dist/bin.js');
  expect((await exec(process.execPath, [bin, '--version'], { env })).stdout.trim()).toBe(running);
  const bootstrapRoot = join(state, 'runtimes/bootstrap');
  const digests = JSON.parse(await readFile(join(bootstrapRoot, 'bootstrap-digests.json'), 'utf8'));
  const allFiles = await readdir(bootstrapRoot, { recursive: true, withFileTypes: true });
  expect(Object.keys(digests).sort()).toEqual(
    allFiles
      .filter((item) => item.isFile() && item.name !== 'bootstrap-digests.json')
      .map((item) => join(item.parentPath, item.name).slice(bootstrapRoot.length + 1))
      .sort()
  );
  for (const [name, digest] of Object.entries(digests))
    expect(hash(await readFile(join(bootstrapRoot, name)))).toBe(digest);
  const source = await npmSource(
    await guardNpmLaunch(join(prefix, 'node_modules/@mnemonik/cli/dist/bin.js'))
  );
  const storeKey = 'node_modules/@mnemonik/cli/dist/runtime/store.js';
  const oldStore = source.files[storeKey]!;
  source.files[storeKey] = Buffer.concat([oldStore, Buffer.from('\n// refreshed bundle\n')]);
  const launcherPath = await installBootstrap(store, source);
  expect(launcherPath).toBe(join(bootstrapRoot, 'dist/bin.js'));
  expect(await readFile(join(bootstrapRoot, 'dist/runtime/store.js'))).toEqual(
    source.files[storeKey]
  );
  const refreshedDigests = JSON.parse(
    await readFile(join(bootstrapRoot, 'bootstrap-digests.json'), 'utf8')
  );
  expect(refreshedDigests['dist/runtime/store.js']).toBe(hash(source.files[storeKey]));
  expect(await readFile(join(state, 'runtimes/bootstrap.previous/dist/runtime/store.js'))).toEqual(
    oldStore
  );
  expect(await installBootstrap(store, source)).toBe(launcherPath);
  expect(await readFile(join(state, 'runtimes/bootstrap.previous/dist/runtime/store.js'))).toEqual(
    oldStore
  );
  const copied = join(state, 'runtimes/cli/9.9.9');
  await cp(runtime.directory, copied, { recursive: true });
  await expect(
    exec(process.execPath, [join(copied, 'node_modules/@mnemonik/cli/dist/bin.js'), '--version'], {
      env,
    })
  ).rejects.toMatchObject({
    code: 1,
    stderr:
      'This copy of Mnemonik is not the one npm installed.\nRun npx -y @mnemonik/cli@latest install to install it again.\n',
    stdout: '',
  });
  await rm(copied, { recursive: true });
  const pointer = await readFile(store.pointerPath('cli'));
  const files = { 'dist/router.js': Buffer.from(''), 'dist/bin.js': Buffer.from('') };
  await store.installRuntime('cli', '2.0.0', {
    files,
    manifest: {
      ...runtime.manifest,
      version: '2.0.0',
      entry: 'dist/router.js',
      totalSize: 0,
      files: Object.fromEntries(
        Object.entries(files).map(([name, value]) => [
          name,
          { sha256: hash(value), size: 0, executable: false },
        ])
      ),
      source: {
        kind: 'npm',
        launchedFrom: 'fixture',
        packages: [
          {
            name: '@mnemonik/cli',
            version: '2.0.0',
            integrity: 'fixture',
            tarball: 'fixture',
            tarballSha256: 'fixture',
          },
        ],
      },
    },
  });
  await expect(exec(process.execPath, [bin, '--version'], { env })).rejects.toMatchObject({
    code: 1,
    stderr:
      'This copy of Mnemonik is not the one npm installed.\nRun npx -y @mnemonik/cli@latest install to install it again.\n',
    stdout: '',
  });
  await writeFile(store.pointerPath('cli'), pointer);
  expect(runtime.directory.startsWith(state + '/runtimes/cli/')).toBe(true);
  expect(runtime.directory.startsWith(prefix)).toBe(false);
  expect(runtime.directory.startsWith(cache)).toBe(false);
  expect(store.pointerPath('scanner')).toBe(join(state, 'runtimes/scanner/current'));
  expect(runtime.manifest.source.kind).toBe('npm');
  if (runtime.manifest.source.kind === 'npm') {
    expect(runtime.manifest.source.packages.map((p) => p.name)).toEqual(
      expect.arrayContaining([
        '@mnemonik/cli',
        '@mnemonik/credentials',
        '@mnemonik/local-setup',
        '@mnemonik/shared',
        'proper-lockfile',
        'ignore',
        'web-tree-sitter',
      ])
    );
    expect(
      runtime.manifest.source.packages.every(
        (p) => p.integrity.startsWith('sha512-') && /^[a-f0-9]{64}$/.test(p.tarballSha256)
      )
    ).toBe(true);
  }
  await rm(prefix, { recursive: true });
  await rm(cache, { recursive: true, force: true });
  const launcher = join(state, 'runtimes/bootstrap/dist/bin.js');
  expect((await exec(process.execPath, [launcher, '--version'], { env })).stdout.trim()).toBe(
    running
  );
  const dependency = Object.keys(runtime.manifest.files).find((name) =>
    name.endsWith('node_modules/proper-lockfile/index.js')
  )!;
  const path = join(runtime.directory, dependency);
  const bytes = await readFile(path);
  bytes[0] = (bytes[0] ?? 0) ^ 1;
  await writeFile(path, bytes);
  await expect(exec(process.execPath, [launcher, '--version'], { env })).rejects.toMatchObject({
    code: 1,
    stderr:
      'The installed Mnemonik files do not match what Mnemonik published.\nRun npx -y @mnemonik/cli@latest install to replace them.\n',
    stdout: '',
  });
}, 240_000);

it('an old npm entry preserves multiple self-updates; newer npm and explicit install still select their version', async () => {
  const { prefix, state, env } = await installFixture('self-updated');
  const entry = join(prefix, 'node_modules/@mnemonik/cli/dist/bin.js');
  const source = await npmSource(await guardNpmLaunch(entry));
  const store = new RuntimeStore(state);
  await store.installRuntime('cli', source.manifest.version, source);
  const installVersion = async (version: string) => {
    const name = 'node_modules/@mnemonik/cli/dist/router.js';
    const bytes = Buffer.from(`export function runCli() { console.log('${version}'); return 0; }`);
    const files = { ...source.files, [name]: bytes };
    await store.installRuntime('cli', version, {
      files,
      manifest: {
        ...source.manifest,
        version,
        totalSize: Object.values(files).reduce((n, b) => n + b.length, 0),
        files: {
          ...source.manifest.files,
          [name]: { sha256: hash(bytes), size: bytes.length, executable: false },
        },
        source: {
          kind: 'npm',
          launchedFrom: 'fixture',
          packages: [
            {
              name: '@mnemonik/cli',
              version,
              integrity: 'sha512-fixture',
              tarball: 'file:///fixture.tgz',
              tarballSha256: hash(bytes),
            },
          ],
        },
      },
    });
  };
  await installVersion('1.0.0');
  await installVersion('2.0.0');
  const run = (...args: string[]) =>
    exec(process.execPath, [entry, ...args], { env, timeout: 90_000 });
  expect((await run('--version')).stdout.trim()).toBe('2.0.0');
  expect((await store.verifyRuntime('cli')).reference.version).toBe('2.0.0');
  // Help never installs anything (L-147). An explicit install still selects
  // the packed version; the real router then stops for missing consent flags
  // (exit 3), which is not what this test is about.
  await run('install', '--non-interactive').catch((error: { code?: number }) => {
    if (error.code !== 3) throw error;
  });
  expect((await store.verifyRuntime('cli')).reference.version).toBe(running);
  await installVersion('0.0.1');
  expect((await run('--version')).stdout.trim()).toBe(running);
  expect((await store.verifyRuntime('cli')).reference.version).toBe(running);
  // mnemonik update refreshes the launcher's bootstrap copy from the release it installed.
  const bootstrapRoot = join(state, 'runtimes/bootstrap');
  const marker = '// refreshed by mnemonik update';
  expect(await readFile(join(bootstrapRoot, 'dist/bin.js'), 'utf8')).not.toContain(marker);
  expect(await updateCli(store, await signedRelease(prefix, '9.9.9', marker))).toMatchObject({
    status: 'UPDATED',
    oldVersion: running,
    newVersion: '9.9.9',
  });
  const bin = await readFile(join(bootstrapRoot, 'dist/bin.js'));
  expect(bin.toString()).toContain(marker);
  const digests = JSON.parse(await readFile(join(bootstrapRoot, 'bootstrap-digests.json'), 'utf8'));
  expect(digests['dist/bin.js']).toBe(hash(bin));
  for (const [name, digest] of Object.entries(digests))
    expect(hash(await readFile(join(bootstrapRoot, name)))).toBe(digest);
}, 240_000);
