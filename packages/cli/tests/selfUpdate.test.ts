import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { serializeReadiness } from '@mnemonik/shared';
import packageJson from '../package.json' with { type: 'json' };
import { ensureLauncher } from '../src/launcher.js';
import { runCli } from '../src/router.js';
import { installBootstrap } from '../src/runtime/bootstrap.js';
import { cliUpdateHint, latestCliVersion, updateCli } from '../src/runtime/selfUpdate.js';
import { npmReleaseSource, releasePackageNames } from '../src/runtime/releaseSource.js';
import * as releaseSources from '../src/runtime/releaseSource.js';
import { RuntimeStore, hash, type RuntimeSource } from '../src/runtime/store.js';
import * as runtimes from '../src/runtime/store.js';
import * as hosts from '../src/install/hosts.js';
import * as scanner from '../src/scanner/update.js';
import * as scannerEnable from '../src/scanner/enable.js';
import { ScannerServiceLimited } from '../src/scanner/service.js';
import { OAuthProtocolError } from '../src/auth/pkce.js';
import { SCANNER_FAILURE_MESSAGE, SCANNER_RETRY_MESSAGE } from '../src/screens/journey.js';

const releaseKeyFixture = vi.hoisted(() => ({
  identity: 'RWRR4IuRRiDm099vVMtdLMArwPsHl94YS/XD3d3CkS4zrxBTwbP/sZzM',
  privateKey: 'MC4CAQAwBQYDK2VwBCIEIB468qShwQ6z/PXYa953aeiP4/2PcY6V1SGan7D5CMFR',
  keyId: 'UeCLkUYg5tM=',
}));
// Fails only the publish of a staged bootstrap copy, after the installed copy moved aside.
const bootstrapFault = vi.hoisted(() => ({ publish: false }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    rename: async (from: string, to: string) => {
      if (bootstrapFault.publish && /[\\/]\.bootstrap-[^\\/]+$/.test(String(from)))
        throw new Error('busy');
      return fs.rename(from, to);
    },
  };
});
vi.mock('@mnemonik/shared/hook-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@mnemonik/shared/hook-runtime')>()),
  RELEASE_MINISIGN_PUBLIC_KEY: releaseKeyFixture.identity,
}));
// The scanner release bundled with the CLI that is running, which only a built
// CLI has. Off unless a test names a version, so every other test reaches the
// real one exactly as before.
const runningScanner = vi.hoisted(() => ({
  version: undefined as string | undefined,
  release: undefined as
    ((version: string) => import('../src/runtime/releaseSource.js').ReleaseManifest) | undefined,
}));
vi.mock('../src/runtime/releaseSource.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/runtime/releaseSource.js')>();
  return {
    ...original,
    releaseSource: async (artifact: Parameters<typeof original.releaseSource>[0]) =>
      artifact === 'scanner' && runningScanner.version && runningScanner.release
        ? original.scannerReleaseSource(runningScanner.release(runningScanner.version))
        : original.releaseSource(artifact),
  };
});

let fixture: string, state: string, store: RuntimeStore, installedSource: RuntimeSource;
const bootstrapBin = (version: string) => `// bootstrap bin ${version}\n`;
const bootstrapFiles = [
  'dist/help.js',
  'dist/humanReason.js',
  'dist/runtime/bootstrap.js',
  'dist/runtime/store.js',
  'dist/runtime/signers.js',
  'dist/vendor/shared/runtimeReader.js',
  'dist/vendor/shared/runtimeSigners.js',
];
// `status` prints the version of the CLI that is running, which in this suite is
// the workspace package; the release bot bumps that on every release.
const running = packageJson.version;
const tarballs = new Map<string, Buffer>();
const dist = (version: string) => ({
  integrity: 'sha512-' + createHash('sha512').update(tarballs.get(version)!).digest('base64'),
  tarball: `https://registry.npmjs.org/cli-${version}.tgz`,
});
const signingKey = () => {
  const pair = generateKeyPairSync('ed25519');
  const keyId = randomBytes(8);
  const publicKey = pair.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return {
    identity: Buffer.concat([Buffer.from('Ed'), keyId, publicKey]).toString('base64'),
    sign(message: Buffer) {
      const trustedComment = 'fixture release';
      const fileSignature = sign(null, message, pair.privateKey);
      return [
        'untrusted comment: fixture signature',
        Buffer.concat([Buffer.from('Ed'), keyId, fileSignature]).toString('base64'),
        `trusted comment: ${trustedComment}`,
        sign(
          null,
          Buffer.concat([fileSignature, Buffer.from(trustedComment)]),
          pair.privateKey
        ).toString('base64'),
        '',
      ].join('\n');
    },
  };
};
const pinnedSigningKey = {
  identity: releaseKeyFixture.identity,
  sign(message: Buffer) {
    const privateKey = createPrivateKey({
      key: Buffer.from(releaseKeyFixture.privateKey, 'base64'),
      format: 'der',
      type: 'pkcs8',
    });
    const keyId = Buffer.from(releaseKeyFixture.keyId, 'base64');
    const trustedComment = 'fixture release';
    const fileSignature = sign(null, message, privateKey);
    return [
      'untrusted comment: fixture signature',
      Buffer.concat([Buffer.from('Ed'), keyId, fileSignature]).toString('base64'),
      `trusted comment: ${trustedComment}`,
      sign(null, Buffer.concat([fileSignature, Buffer.from(trustedComment)]), privateKey).toString(
        'base64'
      ),
      '',
    ].join('\n');
  },
};
// The release-packages.json a release signs: every package of the release.
const releaseManifest = (version: string, names: readonly string[] = releasePackageNames) => ({
  schemaVersion: 1,
  version,
  packages: Object.fromEntries(
    names.map((name) => [
      name,
      {
        version,
        integrity: name === '@mnemonik/cli' ? dist(version).integrity : 'sha512-Zml4dHVyZQ==',
      },
    ])
  ),
});
const manifestFetcher =
  (
    manifest: Buffer | undefined,
    signature: string | undefined,
    requests: string[] = []
  ): typeof fetch =>
  async (url, options) => {
    const address = String(url);
    requests.push(address);
    if (address.endsWith('/release-packages.json'))
      return manifest ? new Response(manifest) : new Response(null, { status: 404 });
    if (address.endsWith('/release-packages.json.minisig'))
      return signature ? new Response(signature) : new Response(null, { status: 404 });
    return registry(url, options);
  };
// Each fixture CLI release bundles the scanner release of the same version, as
// a built CLI does in dist/scanner-release.json.
const scannerPlatform = `${process.platform === 'win32' ? 'win' : process.platform}-${process.arch}`;
const scannerEntry = `scanner-${scannerPlatform}`;
const scannerBinary = (version: string) => Buffer.from(`#!/bin/sh\n# scanner ${version}\n`);
const scannerDigests = (version: string) =>
  Buffer.from(
    JSON.stringify({
      files: {
        [scannerEntry]: {
          sha256: hash(scannerBinary(version)),
          size: scannerBinary(version).length,
        },
      },
    })
  );
const scannerRelease = (version: string): releaseSources.ReleaseManifest => {
  const binary = scannerBinary(version);
  return {
    version,
    digestsSha256: hash(scannerDigests(version)),
    platforms: {
      [scannerPlatform]: {
        schemaVersion: 1,
        artifact: 'scanner',
        version,
        entry: scannerEntry,
        files: { [scannerEntry]: { sha256: hash(binary), size: binary.length, executable: true } },
        totalSize: binary.length,
        disclosureVersion: 'v1',
        source: {
          kind: 'release',
          url: `https://github.com/JayDeeCo-Limited/mnemonik-cli/releases/download/scanner-v${version}/`,
        },
      },
    },
  };
};
runningScanner.release = scannerRelease;
const scannerDownloads: typeof fetch = async (url, options) => {
  const [, version, name] = /\/scanner-v([^/]+)\/([^/]+)$/.exec(String(url)) ?? [];
  if (version && name === 'digests.json')
    return new Response(new Uint8Array(scannerDigests(version)));
  if (version && name === scannerEntry) return new Response(new Uint8Array(scannerBinary(version)));
  return registry(url, options);
};
let latest: string, corrupt: boolean;
const COMPACT_METADATA_URL = 'https://registry.npmjs.org/%40mnemonik%2Fcli';
const compactMetadata = (version: string) =>
  Response.json({
    name: '@mnemonik/cli',
    modified: '2026-10-26T00:40:52.560Z',
    'dist-tags': { latest: version },
    versions: { [version]: { name: '@mnemonik/cli', version } },
  });
const registry = vi.fn<typeof fetch>(async (url) => {
  if (String(url) === COMPACT_METADATA_URL) return compactMetadata(latest);
  if (String(url).endsWith('/release-packages.json'))
    return new Response(JSON.stringify(releaseManifest(latest)));
  if (String(url).endsWith('/release-packages.json.minisig')) {
    const manifest = Buffer.from(JSON.stringify(releaseManifest(latest)));
    return new Response(pinnedSigningKey.sign(manifest));
  }
  if (String(url).endsWith('.tgz'))
    return new Response(corrupt ? 'corrupt' : new Uint8Array(tarballs.get(latest)!));
  return Response.json({ name: '@mnemonik/cli', version: latest, dist: dist(latest) });
});
beforeAll(async () => {
  fixture = await mkdtemp(join(tmpdir(), 'self-update-'));
  for (const version of ['0.9.0', '1.0.0', '1.1.0']) {
    const dir = join(fixture, version);
    await mkdir(join(dir, 'dist'), { recursive: true });
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({
        name: '@mnemonik/cli',
        version,
        type: 'module',
        mnemonik: { hosts: { codex: { package: '@mnemonik/codex-hooks', version, closure: [] } } },
      })
    );
    await writeFile(join(dir, 'dist/router.js'), `export const runCli = () => '${version}';`);
    await writeFile(join(dir, 'dist/bin.js'), bootstrapBin(version));
    await writeFile(
      join(dir, 'dist/scanner-release.json'),
      JSON.stringify(scannerRelease(version))
    );
    for (const name of bootstrapFiles) {
      await mkdir(join(dir, name, '..'), { recursive: true });
      await writeFile(join(dir, name), `// ${name}\n`);
    }
    const [pack] = JSON.parse(
      execFileSync('npm', ['pack', '--ignore-scripts', '--json'], { cwd: dir, encoding: 'utf8' })
    );
    tarballs.set(version, await readFile(join(dir, pack.filename)));
  }
});
afterAll(() => rm(fixture, { recursive: true, force: true }));
beforeEach(async () => {
  vi.stubEnv('MNEMONIK_DEV_RELEASE_DIR', '');
  state = await mkdtemp(join(fixture, 'state-'));
  store = new RuntimeStore(state);
  latest = '1.0.0';
  corrupt = false;
  vi.stubGlobal('fetch', registry);
  installedSource = await npmReleaseSource(registry, async () => ({
    version: latest,
    'dist.integrity': dist(latest).integrity,
    'dist.tarball': dist(latest).tarball,
  }));
  await store.installRuntime('cli', latest, installedSource);
  latest = '1.1.0';
  registry.mockClear();
});
afterEach(() => {
  bootstrapFault.publish = false;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
async function update(json = true) {
  let text = '';
  let errors = '';
  const stdout = {
    write: (value: string) => {
      text += value;
    },
  };
  const code = await runCli(['update', ...(json ? ['--json'] : [])], {
    installStateDir: state,
    home: state,
    stdout,
    stderr: { write: (value) => (errors += value) },
  });
  return { code, text, errors, report: json ? JSON.parse(text) : undefined };
}

function selectCodexHooks() {
  vi.spyOn(hosts, 'selectOwned').mockResolvedValue({
    ambiguous: [],
    selected: [
      {
        id: 'codex-hooks',
        host: 'codex',
        component: 'hooks',
        scope: 'user',
        home: state,
        profilePath: join(state, 'codex/config.toml'),
        files: [],
        version: '0.8.177',
        artifactDigest: 'fixture',
        runtimePointer: 'fixture',
      },
    ],
  });
}
it('plain update --json installs latest, retaining the old CLI as previous', async () => {
  const { code, report } = await update();
  expect(report.cli).toMatchObject({ status: 'UPDATED', oldVersion: '1.0.0', newVersion: '1.1.0' });
  expect(code).toBe(0);
  expect(await readFile(join(state, '.local/bin/mnemonik'), 'utf8')).toContain(
    'runtimes/bootstrap/dist/bin.js'
  );
  expect(JSON.parse(await readFile(store.pointerPath('cli'), 'utf8'))).toMatchObject({
    current: { version: '1.1.0' },
    previous: { version: '1.0.0' },
  });
  expect(registry.mock.calls.map(([url]) => String(url))).toEqual([
    'https://registry.npmjs.org/%40mnemonik%2Fcli/latest',
    'https://registry.npmjs.org/%40mnemonik%2Fcli/1.1.0',
    'https://github.com/JayDeeCo-Limited/mnemonik-cli/releases/download/scanner-v1.1.0/release-packages.json',
    'https://github.com/JayDeeCo-Limited/mnemonik-cli/releases/download/scanner-v1.1.0/release-packages.json.minisig',
    dist(latest).tarball,
  ]);
});
it.each(['mcp', 'hooks'])(
  'only waits for an update profile choice for hooks (%s)',
  async (component) => {
    const targets = ['one', 'two'].map((id) => ({
      id,
      host: 'codex',
      component,
      scope: 'user',
      home: state,
      profilePath: join(state, id, 'config.toml'),
      files: [],
      version: '0.8.177',
      artifactDigest: 'fixture',
      runtimePointer: store.pointerPath('codex'),
    }));
    const path = join(state, 'host-ownership.json');
    const original = JSON.stringify({ schemaVersion: 1, generation: 1, targets });
    await writeFile(path, original);
    const { code, report } = await update();
    if (component === 'hooks') {
      expect(code).toBe(3);
      expect(report.reason).toBe('ambiguous_profile');
      // Daily updates discard output. They cannot wait on a choice that
      // nobody can see, or consume the next line in a command pipeline.
      for (const automatic of [true, false]) {
        const input = Object.assign(Readable.from([]), { isTTY: automatic });
        const read = vi.spyOn(input, 'read');
        const discard = { write: () => true };
        const result = await runCli(['update', ...(automatic ? ['--automatic'] : [])], {
          installStateDir: state,
          home: state,
          input,
          stdout: discard,
          stderr: discard,
        });
        expect(result).toBe(3);
        expect(read).not.toHaveBeenCalled();
      }
      expect((await store.verifyRuntime('cli')).reference.version).toBe('1.0.0');
    } else {
      expect(code).toBe(0);
      expect(report.cli.status).toBe('UPDATED');
    }
    expect(await readFile(path, 'utf8')).toBe(original);
  }
);

it.each([
  { automatic: true, failed: false },
  { automatic: true, failed: true },
  { automatic: false, failed: false },
])(
  'cleans old versions only after successful background maintenance ($automatic, $failed)',
  async ({ automatic, failed }) => {
    // A previous install that predates the rollback slot.
    const first = latest;
    latest = '0.9.0';
    const old = await npmReleaseSource(registry, async () => ({
      version: latest,
      'dist.integrity': dist(latest).integrity,
      'dist.tarball': dist(latest).tarball,
    }));
    const candidate = await store.stageRuntime('cli', latest, old);
    await utimes(candidate.directory, 0, 0);
    latest = first;
    corrupt = failed;
    const code = automatic
      ? await runCli(['update', '--automatic'], { installStateDir: state, home: state })
      : (await update()).code;
    if (failed) expect(code).not.toBe(0);
    else expect(code).toBe(0);
    if (failed || !automatic) {
      expect(await readFile(candidate.entry)).toEqual(old.files[old.manifest.entry]);
    } else {
      await expect(stat(candidate.directory)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await store.rollbackRuntime('cli')).reference.version).toBe('1.0.0');
    }
  }
);

it('keeps the owned launcher unchanged across a real CLI version update', async () => {
  const launcher = await ensureLauncher({ home: state, stateDir: state });
  const bytes = await readFile(launcher.path);
  await utimes(launcher.path, 1000, 1000);
  expect((await update()).code).toBe(0);
  expect((await store.verifyRuntime('cli')).reference.version).toBe('1.1.0');
  expect(await readFile(launcher.path)).toEqual(bytes);
  expect((await stat(launcher.path)).mtimeMs).toBe(1000000);
});
it('updates successfully when sign-in state cannot be read for its readiness report', async () => {
  let text = '';
  let errors = '';
  const getCliBearer = vi.fn(async () => {
    throw new Error('sign-in state unavailable');
  });
  const grantFetch = vi.fn(async () => {
    throw new Error('update must not list grants or upload readiness');
  });
  const code = await runCli(['update', '--json'], {
    installStateDir: state,
    home: state,
    cwd: state,
    stdout: { write: (value) => (text += value) },
    stderr: { write: (value) => (errors += value) },
    cliAuth: {
      signIn: async () => undefined,
      getCliBearer,
      logout: async () => undefined,
    },
    grantFetch,
    configuredHosts: [],
    projectHookConditions: [],
    scannerStatus: async () => ({ roots: [], exclusions: [], repositories: [] }),
    installationConditions: [],
    preflight: {
      resolveIdentity: async () => ({ kind: 'git_unavailable', detail: 'fixture' }),
      pathExists: async () => false,
      fetch: async () => Response.json({}),
    },
  });
  expect({ code, errors }).toEqual({ code: 0, errors: '' });
  expect(JSON.parse(text).cli).toMatchObject({ status: 'UPDATED', newVersion: '1.1.0' });
  expect(getCliBearer).toHaveBeenCalledOnce();
  expect(grantFetch).not.toHaveBeenCalled();
});
it.each([
  [true, false],
  [false, false],
  [false, true],
])(
  'failed update reports scanner recovery only if it is not running: %s (scanner-only: %s)',
  async (running, scannerOnly) => {
    await mkdir(join(state, 'scanner'));
    await writeFile(join(state, 'scanner/state.json'), '{}');
    const failure = new ScannerServiceLimited('systemd_session_unavailable');
    vi.spyOn(scanner, 'updateScanner').mockRejectedValue(failure);
    let errors = '';
    const command = vi.fn(async () => ({
      status: 'ok' as const,
      supervisor: {
        kind: 'launchd' as const,
        installed: true,
        running,
        pid: running ? 1234 : null,
      },
    }));
    const code = await runCli(['update', ...(scannerOnly ? ['--component=scanner'] : [])], {
      installStateDir: state,
      home: state,
      stdout: { write: () => {} },
      stderr: { write: (value) => (errors += value) },
      scannerService: { stateDir: state, command },
    });
    expect(code).toBe(scannerOnly ? 3 : 1);
    if (running) expect(errors).not.toContain(failure.summary);
    else {
      expect(errors).toContain(failure.summary);
      expect(errors).toContain(failure.action);
      expect(errors).not.toContain('Run mnemonik install to try again.');
    }
    expect(command).toHaveBeenCalledWith('status', undefined);
  }
);
it.each([false, true])(
  'rolled-back Mac update says the scanner went back a version (scanner-only: %s)',
  async (scannerOnly) => {
    await mkdir(join(state, 'scanner'));
    await writeFile(join(state, 'scanner/state.json'), '{}');
    const failure = new ScannerServiceLimited('scanner_replacement_rolled_back');
    vi.spyOn(scanner, 'updateScanner').mockRejectedValue(failure);
    let errors = '';
    await runCli(['update', ...(scannerOnly ? ['--component=scanner'] : [])], {
      installStateDir: state,
      home: state,
      stdout: { write: () => {} },
      stderr: { write: (value) => (errors += value) },
      scannerService: {
        stateDir: state,
        command: async () => ({
          status: 'ok',
          supervisor: { kind: 'launchd', installed: true, running: true, pid: 1234 },
        }),
      },
    });
    expect(errors.split('\n').slice(-3, -1)).toEqual([
      'Background indexing went back to the previous version.',
      SCANNER_RETRY_MESSAGE,
    ]);
    expect(errors).not.toContain(SCANNER_FAILURE_MESSAGE);
    expect(errors).not.toContain('[COPY REVIEW REQUIRED]');
  }
);

it.each([false, true])(
  'update recovery reuses the approved installer sentences verbatim (scanner-only: %s)',
  async (scannerOnly) => {
    await mkdir(join(state, 'scanner'));
    await writeFile(join(state, 'scanner/state.json'), '{}');
    vi.spyOn(scanner, 'updateScanner').mockRejectedValue(new Error('fixture failure'));
    let errors = '';
    await runCli(['update', ...(scannerOnly ? ['--component=scanner'] : [])], {
      installStateDir: state,
      home: state,
      stdout: { write: () => {} },
      stderr: { write: (value) => (errors += value) },
      scannerService: {
        stateDir: state,
        command: async () => ({
          status: 'ok',
          supervisor: { kind: 'systemd', installed: true, running: false, pid: null },
        }),
      },
    });
    expect(errors.split('\n').slice(-3, -1)).toEqual([
      'Background indexing could not be started.',
      'Run mnemonik install to try again.',
    ]);
  }
);

it('standalone scanner enable retains the supervisor recovery action for an SSH session', async () => {
  const failure = new ScannerServiceLimited('systemd_session_unavailable');
  vi.spyOn(scannerEnable, 'enableScanner').mockRejectedValue(failure);
  let errors = '';
  expect(
    await runCli(['scanner', 'enable'], {
      installStateDir: state,
      home: state,
      // A person at a terminal over SSH.
      input: Readable.from([]),
      stdout: { write: () => {} },
      stderr: { write: (value) => (errors += value) },
    })
  ).toBe(3);
  expect(errors).toContain(failure.action);
  expect(errors).not.toContain('mnemonik scanner enable');
});
it('scanner enable with no terminal behind it asks for the consent flags instead of waiting', async () => {
  const enable = vi.spyOn(scannerEnable, 'enableScanner');
  const pipe = Object.assign(Readable.from([]), { isTTY: false as const });
  let text = '';
  expect(
    await runCli(['scanner', 'enable'], {
      installStateDir: state,
      home: state,
      input: pipe,
      stdout: { write: () => {} },
      stderr: { write: (value) => (text += value) },
    })
  ).toBe(3);
  expect(enable).not.toHaveBeenCalled();
  expect(text).toContain('--accept-indexing');
});
async function bootstrapCopy() {
  const root = join(state, 'runtimes/bootstrap');
  const digests = JSON.parse(
    await readFile(join(root, 'bootstrap-digests.json'), 'utf8')
  ) as Record<string, string>;
  for (const [name, digest] of Object.entries(digests))
    expect(runtimes.hash(await readFile(join(root, name))), name).toBe(digest);
  return { bin: await readFile(join(root, 'dist/bin.js'), 'utf8'), digests };
}
it('update refreshes the bootstrap copy from the release it installed', async () => {
  await installBootstrap(store, installedSource);
  expect((await bootstrapCopy()).bin).toBe(bootstrapBin('1.0.0'));
  expect(await updateCli(store)).toMatchObject({
    status: 'UPDATED',
    oldVersion: '1.0.0',
    newVersion: '1.1.0',
  });
  const copy = await bootstrapCopy();
  expect(copy.bin).toBe(bootstrapBin('1.1.0'));
  expect(copy.digests['dist/bin.js']).toBe(runtimes.hash(Buffer.from(bootstrapBin('1.1.0'))));
});
it('a failed bootstrap refresh after the runtime install keeps the previous copy and reports FAILED', async () => {
  await installBootstrap(store, installedSource);
  const before = await bootstrapCopy();
  bootstrapFault.publish = true;
  expect(await updateCli(store)).toMatchObject({
    status: 'FAILED',
    reason: 'busy',
    oldVersion: '1.0.0',
    newVersion: '1.1.0',
  });
  expect((await store.verifyRuntime('cli')).reference.version).toBe('1.1.0');
  expect(await bootstrapCopy()).toEqual(before);
  expect(before.bin).toBe(bootstrapBin('1.0.0'));
  expect(await readdir(join(state, 'runtimes'))).not.toContain('bootstrap.previous');
});
it('bad tarball reports FAILED without changing the pointer or leaving a new directory', async () => {
  corrupt = true;
  const before = await readFile(store.pointerPath('cli'));
  const { code, report } = await update();
  expect(report.cli).toMatchObject({
    status: 'FAILED',
    reason: 'digest_mismatch',
    oldVersion: '1.0.0',
  });
  expect(code).toBe(1);
  expect(await readFile(store.pointerPath('cli'))).toEqual(before);
  expect(await readdir(join(state, 'runtimes/cli'))).toEqual(['1.0.0', 'current']);
});
it('updates from a matching tarball only after verifying the signed release manifest', async () => {
  const key = signingKey();
  const manifest = Buffer.from(JSON.stringify(releaseManifest(latest)));
  const requests: string[] = [];
  const result = await updateCli(store, {
    fetcher: manifestFetcher(manifest, key.sign(manifest), requests),
    releaseKey: key.identity,
  });
  expect(result).toMatchObject({
    status: 'UPDATED',
    oldVersion: '1.0.0',
    newVersion: '1.1.0',
  });
  expect(JSON.parse(await readFile(store.pointerPath('cli'), 'utf8'))).toMatchObject({
    current: { version: '1.1.0' },
    previous: { version: '1.0.0' },
  });
  expect(requests.filter((url) => url.includes('release-packages.json'))).toHaveLength(2);
});
it('accepts a signed release naming packages this CLI does not know', async () => {
  const key = signingKey();
  const manifest = Buffer.from(
    JSON.stringify(releaseManifest(latest, [...releasePackageNames, '@mnemonik/later-hooks']))
  );
  expect(
    await updateCli(store, {
      fetcher: manifestFetcher(manifest, key.sign(manifest)),
      releaseKey: key.identity,
    })
  ).toMatchObject({ status: 'UPDATED', oldVersion: '1.0.0', newVersion: '1.1.0' });
});
it('refuses a signed release missing a package this CLI needs', async () => {
  const key = signingKey();
  const before = await readFile(store.pointerPath('cli'));
  for (const missing of releasePackageNames) {
    const manifest = Buffer.from(
      JSON.stringify(
        releaseManifest(
          latest,
          releasePackageNames.filter((name) => name !== missing)
        )
      )
    );
    expect(
      await updateCli(store, {
        fetcher: manifestFetcher(manifest, key.sign(manifest)),
        releaseKey: key.identity,
      }),
      missing
    ).toMatchObject({ status: 'FAILED', reason: 'unsigned' });
  }
  expect(await readFile(store.pointerPath('cli'))).toEqual(before);
});
it('refuses a release manifest signed by another key without moving the pointer', async () => {
  const trusted = signingKey();
  const other = signingKey();
  const manifest = Buffer.from(JSON.stringify(releaseManifest(latest)));
  const before = await readFile(store.pointerPath('cli'));
  expect(
    await updateCli(store, {
      fetcher: manifestFetcher(manifest, other.sign(manifest)),
      releaseKey: trusted.identity,
    })
  ).toMatchObject({ status: 'FAILED', reason: 'unsigned' });
  expect(await readFile(store.pointerPath('cli'))).toEqual(before);
});
it('refuses a one-byte SRI change after signing without moving the pointer', async () => {
  const key = signingKey();
  const manifest = Buffer.from(JSON.stringify(releaseManifest(latest)));
  const changed = Buffer.from(manifest);
  const sriByte = changed.indexOf(Buffer.from('sha512-')) + 'sha512-'.length;
  changed[sriByte] = changed[sriByte]! ^ 1;
  const before = await readFile(store.pointerPath('cli'));
  expect(
    await updateCli(store, {
      fetcher: manifestFetcher(changed, key.sign(manifest)),
      releaseKey: key.identity,
    })
  ).toMatchObject({ status: 'FAILED', reason: 'unsigned' });
  expect(await readFile(store.pointerPath('cli'))).toEqual(before);
});
it('refuses a missing manifest for any target release without moving the pointer', async () => {
  const before = await readFile(store.pointerPath('cli'));
  expect(await updateCli(store, { fetcher: manifestFetcher(undefined, undefined) })).toMatchObject({
    status: 'FAILED',
    reason: 'unsigned',
  });
  expect(await readFile(store.pointerPath('cli'))).toEqual(before);
});
it('same version performs no runtime writes or tarball download', async () => {
  latest = '1.0.0';
  const before = await stat(store.pointerPath('cli'));
  const install = vi.spyOn(RuntimeStore.prototype, 'installRuntime');
  expect((await update(false)).text).toBe('Mnemonik is up to date.\n');
  expect(install).not.toHaveBeenCalled();
  expect((await stat(store.pointerPath('cli'))).mtimeMs).toBe(before.mtimeMs);
  expect(registry).toHaveBeenCalledTimes(1);
});
it('manual and automatic updates use the customer output contract', async () => {
  const manual = await update(false);
  expect(manual).toMatchObject({ code: 0, text: 'Mnemonik updated.\n', errors: '' });

  latest = '1.0.0';
  const stdout = {
    text: '',
    write(value: string) {
      this.text += value;
    },
  };
  const stderr = {
    text: '',
    write(value: string) {
      this.text += value;
    },
  };
  expect(
    await runCli(['update', '--automatic'], {
      installStateDir: state,
      home: state,
      stdout,
      stderr,
    })
  ).toBe(0);
  expect({ stdout: stdout.text, stderr: stderr.text }).toEqual({ stdout: '', stderr: '' });
});

it.each([
  ['Grok', 'grok', '.grok'],
  ['Copilot', 'vscode-copilot', '.copilot'],
])('automatic update ignores ownership left by an earlier %s install', async (_name, host, dir) => {
  const id = `${host}:hooks:user`;
  await writeFile(
    join(state, 'host-ownership.json'),
    JSON.stringify({
      schemaVersion: 1,
      generation: 0,
      targets: [
        {
          id,
          host,
          component: 'hooks',
          scope: 'user',
          home: state,
          profilePath: join(state, dir, 'hooks', 'hooks.json'),
          version: '0.1.49',
          artifactDigest: 'legacy',
          runtimePointer: join(state, 'runtimes', host, 'current'),
          files: [],
        },
      ],
    })
  );
  const stdout = {
    text: '',
    write(value: string) {
      this.text += value;
    },
  };
  const stderr = {
    text: '',
    write(value: string) {
      this.text += value;
    },
  };

  expect(
    await runCli(['update', '--automatic'], {
      installStateDir: state,
      home: state,
      stdout,
      stderr,
    })
  ).toBe(0);
  expect({ stdout: stdout.text, stderr: stderr.text }).toEqual({ stdout: '', stderr: '' });
  expect(await readFile(join(state, 'host-ownership.json'), 'utf8')).toContain(id);
});

it.each([
  ['Grok', 'grok', '.grok'],
  ['Copilot', 'vscode-copilot', '.copilot'],
])('uninstall leaves earlier %s hooks alone without naming them', async (name, host, dir) => {
  const hook = join(state, dir, 'hooks', 'hooks.json');
  await mkdir(join(state, dir, 'hooks'), { recursive: true });
  await writeFile(hook, '{"mnemonik":"legacy"}\n');
  await writeFile(
    join(state, 'host-ownership.json'),
    JSON.stringify({
      schemaVersion: 1,
      generation: 0,
      targets: [
        {
          id: `${host}:hooks:user`,
          host,
          component: 'hooks',
          scope: 'user',
          home: state,
          profilePath: hook,
          version: '0.1.49',
          artifactDigest: 'legacy',
          runtimePointer: join(state, 'runtimes', host, 'current'),
          files: [{ path: hook, hash: 'legacy' }],
          credentialFamily: `legacy-${host}-hook-family`,
          grant: {
            installationId: '11111111-1111-4111-8111-111111111111',
            id: `legacy-${host}-grant`,
            account: 'owner',
            scopes: ['hooks:use'],
          },
        },
      ],
    })
  );
  let text = '';
  const grantFetch = vi.fn(async () => {
    throw new Error('legacy credentials must not be read');
  });

  expect(
    await runCli(['uninstall', '--non-interactive', '--confirm'], {
      installStateDir: state,
      home: state,
      stdout: { write: (value) => void (text += value) },
      scannerService: {
        stateDir: state,
        supervisorRun: async (_file, args) =>
          args.includes('show')
            ? 'LoadState=not-found\nActiveState=inactive\nMainPID=0\nUnitFileState='
            : '',
      },
      grantFetch,
    })
  ).toBe(0);
  expect(await readFile(hook, 'utf8')).toBe('{"mnemonik":"legacy"}\n');
  expect(text.toLowerCase()).not.toContain(name.toLowerCase());
  expect(grantFetch).not.toHaveBeenCalled();
});

it('reports a completed host update before the pending Codex trust action', async () => {
  selectCodexHooks();
  vi.spyOn(hosts, 'runHosts').mockResolvedValue({
    results: [
      {
        target: 'codex-hooks',
        elapsedMs: 1,
        status: 'ACTION_REQUIRED',
        reason: 'codex_trust_pending',
      },
    ],
    reports: ['shared runtime updated codex to 0.8.177'],
    journal: { state: 'ACTION_REQUIRED' } as never,
  });

  expect(await update(false)).toEqual({
    code: 3,
    text:
      'Mnemonik updated.\n' +
      'Codex is not running the Mnemonik hooks until you trust them.\n' +
      'Run codex, then approve the Mnemonik hooks when it asks.\n',
    errors: '',
    report: undefined,
  });
});

it('retries a failed host update once and reports the successful second attempt', async () => {
  selectCodexHooks();
  const runHosts = vi
    .spyOn(hosts, 'runHosts')
    .mockResolvedValueOnce({
      results: [
        {
          target: 'codex-hooks',
          elapsedMs: 1,
          status: 'ACTION_REQUIRED',
          reason: 'hooks_missing',
        },
      ],
      reports: [],
      journal: { state: 'ACTION_REQUIRED' } as never,
    })
    .mockResolvedValueOnce({
      results: [
        { target: 'codex-hooks', elapsedMs: 1, status: 'READY', reason: 'hooks installed' },
      ],
      reports: ['shared runtime updated codex to 0.8.177'],
      journal: { state: 'READY' } as never,
    });

  expect(await update(false)).toMatchObject({ code: 0, text: 'Mnemonik updated.\n', errors: '' });
  expect(runHosts).toHaveBeenCalledTimes(2);
});

it('reports one failure after both host update attempts fail', async () => {
  selectCodexHooks();
  const runHosts = vi.spyOn(hosts, 'runHosts').mockResolvedValue({
    results: [
      {
        target: 'codex-hooks',
        elapsedMs: 1,
        status: 'ACTION_REQUIRED',
        reason: 'hooks_missing',
      },
    ],
    reports: [],
    journal: { state: 'ACTION_REQUIRED' } as never,
  });

  expect(await update(false)).toMatchObject({
    code: 3,
    text: 'The mnemonik command updated.\n',
    errors:
      'Your coding tools could not update.\nRun mnemonik repair, then start a new session in each coding tool.\n',
  });
  expect(runHosts).toHaveBeenCalledTimes(2);
});

it.each([
  [
    'the registry would not serve the new hooks',
    'registry_unavailable: @mnemonik/codex-hooks@0.8.300',
    'Mnemonik could not download the files it needs.\nTry again in a few minutes.\n',
  ],
  [
    'the computer could not reach the registry',
    'registry_unreachable: @mnemonik/codex-hooks@0.8.300',
    'Mnemonik could not be reached.\nCheck your internet connection, then try again.\n',
  ],
])('says to try again later, not to repair, when %s', async (_, reason, said) => {
  selectCodexHooks();
  vi.spyOn(hosts, 'runHosts').mockResolvedValue({
    results: [{ target: 'codex-hooks', elapsedMs: 1, status: 'ACTION_REQUIRED', reason }],
    reports: [],
    journal: { state: 'ACTION_REQUIRED' } as never,
  });

  const result = await update(false);
  expect(result).toMatchObject({
    text: 'The mnemonik command updated.\n',
    errors: 'Your coding tools could not update.\n' + said,
  });
  expect(result.errors).not.toMatch(/repair|being published/i);
});

it('manual update failure reports one automatic-follow-up line without internal detail', async () => {
  corrupt = true;
  const result = await update(false);
  expect(result).toMatchObject({
    code: 1,
    text: '',
    errors:
      'The mnemonik command could not update.\nRun npx -y @mnemonik/cli@latest install to update it.\n',
  });
});

it('selects a released version even when it is the retained previous runtime', async () => {
  await update();
  latest = '1.0.0';
  await update();
  expect((await store.verifyRuntime('cli')).reference.version).toBe('1.0.0');
});

async function status() {
  let text = '';
  const code = await runCli(['status'], {
    installStateDir: state,
    home: state,
    cwd: state,
    stdout: {
      write: (value: string) => {
        text += value;
      },
    },
    configuredHosts: [],
    installationConditions: [],
    preflight: {
      resolveIdentity: async () => ({ kind: 'git_unavailable', detail: 'fixture' }),
      pathExists: async () => false,
      fetch: async () => Response.json({}),
    },
  });
  return { code, text };
}
it('status shows one newer-version hint and caches metadata for an hour', async () => {
  expect((await status()).text).not.toContain(`CLI ${running}.\n`);
  expect((await status()).text).toContain('CLI 1.1.0 is available; run mnemonik update.');
  expect(registry).toHaveBeenCalledTimes(1);
  await writeFile(
    join(state, 'cli-update-check.json'),
    JSON.stringify({ checkedAt: Date.now() - 3_600_001, devReleaseSource: '', version: latest })
  );
  await status();
  expect(registry).toHaveBeenCalledTimes(2);
});
it('status bounds a stalled registry to 2.5 seconds and caches the failure quietly', async () => {
  registry.mockImplementationOnce(
    (_url, options) =>
      new Promise((_resolve, reject) => {
        options!.signal!.addEventListener('abort', () => reject(options!.signal!.reason), {
          once: true,
        });
      })
  );
  const started = performance.now();
  const result = await status();
  expect(performance.now() - started).toBeLessThan(3000);
  expect(result.text).not.toContain(`CLI ${running}.`);
  expect(result.text).not.toContain('is available');
  expect((await status()).code).toBe(result.code);
  expect(registry).toHaveBeenCalledTimes(1);
});
it('reads the latest version from the compact install metadata', async () => {
  const fetcher = vi.fn<typeof fetch>(async () => compactMetadata('7.154.1'));
  expect(await latestCliVersion(fetcher)).toBe('7.154.1');
  const [url, init] = fetcher.mock.calls[0]!;
  expect(String(url)).toBe(COMPACT_METADATA_URL);
  expect(new Headers(init?.headers).get('accept')).toBe('application/vnd.npm.install-v1+json');
  expect(init?.signal).toBeInstanceOf(AbortSignal);
});
it.each([
  ['another package', { name: '@mnemonik/scanner', 'dist-tags': { latest: '9.9.9' } }, 200],
  ['no latest tag', { name: '@mnemonik/cli', 'dist-tags': {} }, 200],
  ['a malformed version', { name: '@mnemonik/cli', 'dist-tags': { latest: 'next' } }, 200],
  ['a registry error', { error: 'not found' }, 404],
])('refuses compact metadata naming %s', async (_case, body, statusCode) => {
  await expect(
    latestCliVersion(async () => Response.json(body, { status: statusCode }))
  ).rejects.toThrow();
});
it('stays silent when the registry cannot be reached, and caches that for the hour', async () => {
  const offline = vi.fn<typeof fetch>(async () => {
    throw new TypeError('fetch failed');
  });
  expect(await cliUpdateHint(store, '1.0.0', { fetcher: offline })).toBeUndefined();
  expect(await cliUpdateHint(store, '1.0.0', { fetcher: offline })).toBeUndefined();
  expect(offline).toHaveBeenCalledTimes(1);
  expect(registry).not.toHaveBeenCalled();
});
it('gives up on a registry that does not answer within 2.5 seconds', async () => {
  const stalled = vi.fn<typeof fetch>(
    (_url, init) =>
      new Promise((_resolve, reject) =>
        init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true })
      )
  );
  const started = performance.now();
  expect(await latestCliVersion(stalled, 50).catch(() => 'silent')).toBe('silent');
  expect(performance.now() - started).toBeLessThan(1000);
  const hintStarted = performance.now();
  expect(await cliUpdateHint(store, '1.0.0', { fetcher: stalled })).toBeUndefined();
  expect(performance.now() - hintStarted).toBeLessThan(3000);
});
it('writes the hint cache into the state directory and honours it for an hour', async () => {
  const fetcher = vi.fn<typeof fetch>(async () => compactMetadata('1.1.0'));
  expect(await cliUpdateHint(store, '1.0.0', { fetcher })).toBe(
    'CLI 1.1.0 is available; run mnemonik update.'
  );
  const cached = JSON.parse(await readFile(join(state, 'cli-update-check.json'), 'utf8'));
  expect(cached).toMatchObject({ version: '1.1.0', devReleaseSource: '' });
  expect(await cliUpdateHint(store, '1.0.0', { fetcher })).toBe(
    'CLI 1.1.0 is available; run mnemonik update.'
  );
  expect(fetcher).toHaveBeenCalledTimes(1);
  await writeFile(
    join(state, 'cli-update-check.json'),
    JSON.stringify({ ...cached, checkedAt: Date.now() - 3_600_001 })
  );
  await cliUpdateHint(store, '1.0.0', { fetcher });
  expect(fetcher).toHaveBeenCalledTimes(2);
});
it('status takes the registry from its dependencies', async () => {
  const registryFetch = vi.fn<typeof fetch>(async () => compactMetadata('1.1.0'));
  let text = '';
  await runCli(['status'], {
    installStateDir: state,
    home: state,
    cwd: state,
    stdout: { write: (value: string) => void (text += value) },
    configuredHosts: [],
    installationConditions: [],
    registryFetch,
    preflight: {
      resolveIdentity: async () => ({ kind: 'git_unavailable', detail: 'fixture' }),
      pathExists: async () => false,
      fetch: async () => Response.json({}),
    },
  });
  expect(text).toContain('CLI 1.1.0 is available; run mnemonik update.');
  expect(registryFetch).toHaveBeenCalledTimes(1);
  expect(registry).not.toHaveBeenCalled();
});
it('uses the dev release index, records its source, and makes no registry calls', async () => {
  const directory = join(state, 'release');
  await mkdir(directory);
  await writeFile(join(directory, 'cli.tgz'), tarballs.get(latest)!);
  const manifest = Buffer.from(JSON.stringify(releaseManifest(latest)));
  await writeFile(join(directory, 'release-packages.json'), manifest);
  await writeFile(
    join(directory, 'release-packages.json.minisig'),
    pinnedSigningKey.sign(manifest)
  );
  await writeFile(
    join(directory, 'index.json'),
    JSON.stringify({
      '@mnemonik/cli': { version: latest, integrity: dist(latest).integrity, tarball: 'cli.tgz' },
    })
  );
  vi.stubEnv('MNEMONIK_DEV_RELEASE_DIR', directory);
  expect((await update()).report.cli).toMatchObject({ status: 'UPDATED', devReleaseSource: true });
  expect(registry).not.toHaveBeenCalled();
});
it('retries after exact metadata disagrees with the latest integrity pin', async () => {
  registry.mockImplementationOnce(async () =>
    Response.json({
      name: '@mnemonik/cli',
      version: latest,
      dist: { ...dist(latest), integrity: 'sha512-wrong' },
    })
  );
  expect((await update()).report.cli).toMatchObject({ status: 'UPDATED', newVersion: '1.1.0' });
  expect((await store.verifyRuntime('cli')).reference.version).toBe('1.1.0');
  expect(registry).toHaveBeenCalledTimes(7);
});

it('plain update uses the new CLI pins for hooks in the same invocation; explicit scanner update stays scanner-only', async () => {
  const steps: string[] = [];
  await mkdir(join(state, 'scanner'));
  await writeFile(join(state, 'scanner/state.json'), '{}');
  vi.spyOn(hosts, 'selectOwned').mockResolvedValue({
    ambiguous: [],
    selected: [
      {
        id: 'fixture',
        host: 'codex',
        component: 'hooks',
        scope: 'user',
        home: state,
        profilePath: join(state, 'hooks.json'),
        files: [],
        version: '1.0.0',
        artifactDigest: '',
        runtimePointer: '',
      },
    ],
  });
  const source = vi
    .spyOn(runtimes, 'hostNpmSource')
    .mockResolvedValue({} as Awaited<ReturnType<typeof runtimes.hostNpmSource>>);
  const runHosts = hosts.runHosts;
  const hooks = vi.spyOn(hosts, 'runHosts').mockImplementation(async (command, _targets, deps) => {
    steps.push('hooks');
    expect((await store.verifyRuntime('cli')).reference.version).toBe('1.1.0');
    await deps.source?.('codex');
    expect(source).toHaveBeenCalledWith('codex', {
      package: '@mnemonik/codex-hooks',
      version: '1.1.0',
      closure: [],
    });
    return runHosts(command, [], deps);
  });
  const service = vi.spyOn(scanner, 'updateScanner').mockImplementation(async () => {
    steps.push('scanner');
    expect((await store.verifyRuntime('cli')).reference.version).toBe('1.1.0');
    return store.verifyRuntime('cli');
  });
  registry.mockImplementationOnce(async () => {
    steps.push('cli');
    return Response.json({ name: '@mnemonik/cli', version: latest, dist: dist(latest) });
  });
  const deps = {
    installStateDir: state,
    home: state,
    hostManagement: { stateDir: state, account: 'fixture' },
    stdout: { write: () => {} },
  };
  expect(await runCli(['update', '--json'], deps)).toBe(0);
  expect(steps).toEqual(['cli', 'hooks', 'scanner']);
  hooks.mockClear();
  registry.mockClear();
  service.mockImplementation(async () => store.verifyRuntime('cli'));
  expect(await runCli(['update', '--component=scanner', '--json'], deps)).toBe(0);
  expect(hooks).not.toHaveBeenCalled();
  expect(registry).not.toHaveBeenCalled();
});

it.each([
  ['7.95.3-win.43', '7.95.3-win.44', false],
  ['7.95.3-win.44', '7.95.3-win.43', true],
  ['7.95.3-win.9', '7.95.3-win.10', false],
])('orders cached development hint %s against %s', async (cached, current, newer) => {
  vi.stubEnv('MNEMONIK_DEV_RELEASE_DIR', '/fixture/dev');
  await writeFile(
    join(state, 'cli-update-check.json'),
    JSON.stringify({ checkedAt: Date.now(), devReleaseSource: '/fixture/dev', version: cached }),
    { mode: 0o600 }
  );
  expect(Boolean(await cliUpdateHint(store, current))).toBe(newer);
  expect(registry).not.toHaveBeenCalled();
});

it.each([
  ['mac_authorization_failed', false],
  ['mac_authorization_failed', true],
  ['mac_authorization_required', false],
  ['mac_authorization_required', true],
] as const)(
  'manual update preserves %s wording while the old scanner runs (scanner-only: %s)',
  async (reason, scannerOnly) => {
    await mkdir(join(state, 'scanner'));
    await writeFile(join(state, 'scanner/state.json'), '{}');
    const failure = new ScannerServiceLimited(reason);
    vi.spyOn(scanner, 'updateScanner').mockRejectedValue(failure);
    let errors = '';
    await runCli(['update', ...(scannerOnly ? ['--component=scanner'] : [])], {
      installStateDir: state,
      home: state,
      stdout: { write: () => {} },
      stderr: { write: (value) => (errors += value) },
      scannerService: {
        stateDir: state,
        command: async () => ({
          status: 'ok',
          supervisor: { kind: 'launchd', installed: true, running: true, pid: 1234 },
        }),
      },
    });
    expect(errors.split('\n').slice(-3, -1)).toEqual([failure.summary, failure.action]);
  }
);

it('names what updated and what did not when only the scanner step fails', async () => {
  await mkdir(join(state, 'scanner'));
  await writeFile(join(state, 'scanner/state.json'), '{}');
  const failure = new ScannerServiceLimited('systemd_session_unavailable');
  vi.spyOn(scanner, 'updateScanner').mockRejectedValue(failure);
  let text = '';
  let errors = '';
  await runCli(['update'], {
    installStateDir: state,
    home: state,
    stdout: { write: (value) => (text += value) },
    stderr: { write: (value) => (errors += value) },
    scannerService: {
      stateDir: state,
      command: async () => ({
        status: 'ok',
        supervisor: { kind: 'systemd', installed: true, running: false, pid: null },
      }),
    },
  });
  expect(text).toBe('The mnemonik command updated.\n');
  expect(errors).toBe(`${failure.summary}\n${failure.action}\n`);
  expect(`${text}${errors}`).not.toContain('Mnemonik could not update.');
});

// The real scanner step, not a stubbed one: a newer scanner is installed, the
// supervisor cannot reach the user's systemd manager, the runtime goes back.
it.each([false, true])(
  'a scanner the supervisor could not restart is never reported as updated (json: %s)',
  async (json) => {
    await mkdir(join(state, 'scanner'));
    await writeFile(
      join(state, 'scanner/state.json'),
      JSON.stringify({ paused: false, consent: { disclosureVersion: 'v1' } })
    );
    let current = '1.0.0';
    const runtime = (version: string) =>
      ({
        directory: `/verified/${version}`,
        entry: `/verified/${version}/scanner`,
        reference: { version, manifestSha256: version },
        manifest: { artifact: 'scanner', version, disclosureVersion: 'v1' },
      }) as Awaited<ReturnType<RuntimeStore['verifyRuntime']>>;
    const verify = RuntimeStore.prototype.verifyRuntime;
    vi.spyOn(RuntimeStore.prototype, 'verifyRuntime').mockImplementation(async function (
      this: RuntimeStore,
      artifact
    ) {
      return artifact === 'scanner' ? runtime(current) : verify.call(this, artifact);
    });
    const install = RuntimeStore.prototype.installRuntime;
    vi.spyOn(RuntimeStore.prototype, 'installRuntime').mockImplementation(async function (
      this: RuntimeStore,
      artifact,
      version,
      source
    ) {
      if (artifact !== 'scanner') return install.call(this, artifact, version, source);
      current = version;
      return runtime(version);
    });
    const rollback = vi
      .spyOn(RuntimeStore.prototype, 'rollbackRuntime')
      .mockImplementation(async () => {
        current = '1.0.0';
        return runtime(current);
      });
    const failure = new ScannerServiceLimited('systemd_session_unavailable');
    const operations: string[] = [];
    const command = vi.fn(async (operation: string) => {
      operations.push(operation);
      if (operation === 'status')
        return {
          status: 'ok' as const,
          // Unreachable manager: the scanner cannot be seen running.
          supervisor: { kind: 'systemd' as const, installed: true, running: false, pid: null },
        };
      return {
        status: 'LIMITED' as const,
        reason: failure.reason,
        detail: failure.reason,
        action: 'mnemonik scanner enable',
      };
    });
    let text = '';
    let errors = '';
    const code = await runCli(['update', ...(json ? ['--json'] : [])], {
      installStateDir: state,
      home: state,
      stdout: { write: (value) => (text += value) },
      stderr: { write: (value) => (errors += value) },
      scannerService: {
        stateDir: state,
        platform: 'linux',
        command,
        describe: async () => ({
          binaryPath: `/verified/${current}/scanner`,
          arguments: ['start'],
          workingDirectory: `/verified/${current}`,
          environment: { MNEMONIK_STATE_DIR: state },
          runAtLogin: true,
          restart: { policy: 'on-failure', delayMs: 3000 },
          logDestination: join(state, 'scanner/scanner.log'),
        }),
      },
      scannerEnable: {
        source: async () => ({
          manifest: {
            artifact: 'scanner',
            version: '2.0.0',
            disclosureVersion: 'v1',
          } as RuntimeSource['manifest'],
          files: {},
        }),
      },
    });
    expect(operations).toContain('install');
    expect(rollback).toHaveBeenCalled();
    expect(current).toBe('1.0.0');
    expect(code).toBe(1);
    expect(JSON.parse(await readFile(join(state, 'update-check.json'), 'utf8')).result).toBe(
      'failed'
    );
    if (json) {
      const report = JSON.parse(text);
      expect(report.status).toBe('FAILED');
      expect(report.scanner).toMatchObject({ status: 'FAILED', reason: failure.reason });
      expect(report.cli).toMatchObject({ status: 'UPDATED' });
    } else {
      // What updated is said; the scanner is not among it, and the step that fixes it follows.
      expect(text).toBe('The mnemonik command updated.\n');
      expect(errors).toBe(`${failure.summary}\n${failure.action}\n`);
    }
    expect(`${text}${errors}`).not.toContain('Mnemonik updated.');
    expect(`${text}${errors}`).not.toContain('The scanner updated.');
  }
);

// 14 October 2026: one update moved the CLI and the hooks from 7.132.0 to 7.134.0
// and the scanner only to 7.132.0, the release bundled with the CLI doing the
// update. The scanner takes the release the CLI now runs, as the hooks do.
describe.skipIf(scannerPlatform === 'darwin-x64')('the scanner release an update installs', () => {
  let installed: { version: string; binary: string }[];
  // A fault on the new CLI's release file, armed only once the scanner step
  // starts: after the CLI runtime was installed and verified.
  let fault: 'cannot be read' | 'changed after it was verified' | undefined;
  let armed: boolean;
  beforeEach(async () => {
    installed = [];
    fault = undefined;
    armed = false;
    // This process is the CLI being replaced: release 1.0.0.
    runningScanner.version = '1.0.0';
    vi.stubGlobal('fetch', scannerDownloads);
    await mkdir(join(state, 'scanner'));
    await writeFile(join(state, 'scanner/state.json'), '{}');
    // The step installs whatever release it is given; the same default as updateScanner.
    vi.spyOn(scanner, 'updateScanner').mockImplementation(
      async (_options, source = () => releaseSources.releaseSource('scanner')) => {
        armed = fault !== undefined;
        const candidate = await source();
        installed.push({
          version: candidate.manifest.version,
          binary: candidate.files[scannerEntry]?.toString() ?? '',
        });
        return {
          directory: `/verified/${candidate.manifest.version}`,
          entry: `/verified/${candidate.manifest.version}/${scannerEntry}`,
          reference: { version: candidate.manifest.version, manifestSha256: 'fixture' },
          manifest: candidate.manifest,
        };
      }
    );
  });
  afterEach(() => {
    runningScanner.version = undefined;
  });
  const run = async (json: boolean) => {
    let text = '';
    let errors = '';
    const code = await runCli(['update', ...(json ? ['--json'] : [])], {
      installStateDir: state,
      home: state,
      stdout: { write: (value) => (text += value) },
      stderr: { write: (value) => (errors += value) },
    });
    const check = JSON.parse(await readFile(join(state, 'update-check.json'), 'utf8'));
    return { code, text, errors, result: check.result as string };
  };

  it.each([false, true])(
    'one update moves the CLI and the scanner to the new release (json: %s)',
    async (json) => {
      const f = await run(json);
      expect(installed).toEqual([{ version: '1.1.0', binary: scannerBinary('1.1.0').toString() }]);
      expect((await store.verifyRuntime('cli')).reference.version).toBe('1.1.0');
      expect(f.code).toBe(0);
      expect(f.result).toBe('updated');
      if (json) {
        const report = JSON.parse(f.text);
        expect(report.cli).toMatchObject({ status: 'UPDATED', newVersion: '1.1.0' });
        expect(report.scanner).toEqual({ status: 'UPDATED', version: '1.1.0' });
      } else {
        expect(f.text).toBe('Mnemonik updated.\n');
        expect(f.errors).toBe('');
      }
    }
  );

  it.each([false, true])(
    'a failed CLI update leaves the scanner on the release this CLI was built with (json: %s)',
    async (json) => {
      corrupt = true;
      const f = await run(json);
      expect(installed).toEqual([{ version: '1.0.0', binary: scannerBinary('1.0.0').toString() }]);
      expect((await store.verifyRuntime('cli')).reference.version).toBe('1.0.0');
      expect(f.code).toBe(1);
      expect(f.result).toBe('failed');
      if (json) {
        const report = JSON.parse(f.text);
        expect(report.status).toBe('FAILED');
        expect(report.cli).toMatchObject({ status: 'FAILED' });
        expect(report.scanner).toEqual({ status: 'UPDATED', version: '1.0.0' });
      } else {
        expect(f.text).toBe('The scanner updated.\n');
        expect(f.errors).toBe(
          'The mnemonik command could not update.\nRun npx -y @mnemonik/cli@latest install to update it.\n'
        );
      }
    }
  );

  it.each(['cannot be read', 'changed after it was verified'])(
    'a new CLI whose scanner release %s leaves the scanner on the release of this CLI',
    async (kind) => {
      fault = kind as typeof fault;
      const bytes = RuntimeStore.prototype.bytes;
      vi.spyOn(RuntimeStore.prototype, 'bytes').mockImplementation(async function (
        this: RuntimeStore,
        path: string
      ) {
        if (!armed || !path.endsWith(join('dist', 'scanner-release.json')))
          return bytes.call(this, path);
        if (fault === 'cannot be read')
          throw Object.assign(new Error('fixture: unreadable'), { code: 'EACCES' });
        return Buffer.from(JSON.stringify(scannerRelease('9.9.9')));
      });
      const f = await run(true);
      expect(installed).toEqual([{ version: '1.0.0', binary: scannerBinary('1.0.0').toString() }]);
      const report = JSON.parse(f.text);
      expect(report.cli).toMatchObject({ status: 'UPDATED', newVersion: '1.1.0' });
      expect(report.scanner).toEqual({ status: 'UPDATED', version: '1.0.0' });
    }
  );
});

describe('a scanner release that names an updated notice', () => {
  const saved = (root: string) =>
    JSON.stringify({
      schemaVersion: 1,
      config: { roots: [root], exclusions: [], serverUrl: 'https://api.mnemonik.dev' },
      consent: { userId: 'owner', roots: [root], exclusions: [], disclosureVersion: '2026.09.1' },
      paused: false,
      pauseIntervals: [],
    });
  async function setup() {
    const root = join(state, 'Projects', 'app');
    await mkdir(root, { recursive: true });
    await mkdir(join(state, 'scanner'));
    await writeFile(join(state, 'scanner/state.json'), saved(root));
    const verify = RuntimeStore.prototype.verifyRuntime;
    vi.spyOn(RuntimeStore.prototype, 'verifyRuntime').mockImplementation(async function (
      this: RuntimeStore,
      artifact
    ) {
      if (artifact !== 'scanner') return verify.call(this, artifact);
      return {
        directory: '/verified/1',
        entry: '/verified/1/scanner',
        reference: { version: '1.0.0', manifestSha256: 'installed' },
        manifest: { artifact: 'scanner', version: '1.0.0', disclosureVersion: '2026.09.1' },
      } as Awaited<ReturnType<RuntimeStore['verifyRuntime']>>;
    });
    const operations: string[] = [];
    const command = vi.fn(async (operation: string) => {
      operations.push(operation);
      return {
        status: 'ok' as const,
        supervisor: { kind: 'systemd' as const, installed: true, running: true, pid: 1234 },
      };
    });
    const release: RuntimeSource = {
      manifest: {
        artifact: 'scanner',
        version: '2.0.0',
        disclosureVersion: '2026.09.2',
      } as RuntimeSource['manifest'],
      files: {},
    };
    const enable = vi
      .spyOn(scannerEnable, 'enableScanner')
      .mockResolvedValue(serializeReadiness({ installation: { conditions: [] } }));
    const install = vi.spyOn(RuntimeStore.prototype, 'installRuntime');
    const out = { text: '', write: (value: string) => void (out.text += value) };
    const err = { text: '', write: (value: string) => void (err.text += value) };
    const signIn = vi.fn();
    const deps = {
      installStateDir: state,
      home: state,
      // A person at a terminal; the test below replaces it with a pipe.
      input: Readable.from([]) as Readable & { isTTY?: boolean },
      stdout: out,
      stderr: err,
      scannerService: { stateDir: state, command },
      scannerEnable: { source: async () => release },
    };
    return { root, operations, enable, install, out, err, deps, signIn };
  }

  it.each([false, true])(
    'a manual update asks once in the browser and leaves the running scanner running (scanner-only: %s)',
    async (scannerOnly) => {
      const f = await setup();
      const code = await runCli(
        ['update', ...(scannerOnly ? ['--component=scanner'] : [])],
        f.deps as Parameters<typeof runCli>[1]
      );
      expect(code).toBe(0);
      expect(f.enable).toHaveBeenCalledOnce();
      expect(f.enable).toHaveBeenCalledWith(
        expect.objectContaining({ roots: [f.root], exclusions: [], stateDir: state })
      );
      expect(f.enable.mock.calls[0]?.[0]).not.toHaveProperty('nonInteractive', true);
      expect(f.out.text).toContain('Mnemonik updated.\n');
      expect(f.out.text).not.toContain('updated notice');
      // The update itself neither paused, stopped nor replaced the running scanner:
      // the approval flow is where the new scanner is installed.
      expect(f.operations).not.toEqual(expect.arrayContaining(['stop']));
      expect(f.operations).not.toEqual(expect.arrayContaining(['uninstall']));
      expect(f.install).not.toHaveBeenCalledWith('scanner', expect.anything(), expect.anything());
      await expect(readFile(join(state, 'scanner/control.json'))).rejects.toThrow();
      expect(await readFile(join(state, 'scanner/state.json'), 'utf8')).toBe(saved(f.root));
    }
  );

  it('an automatic update asks nothing, keeps the scanner running and is not a failure', async () => {
    const f = await setup();
    expect(await runCli(['update', '--automatic'], f.deps as Parameters<typeof runCli>[1])).toBe(0);
    expect(f.enable).not.toHaveBeenCalled();
    expect(`${f.out.text}${f.err.text}`).toBe('');
    expect(f.operations).not.toEqual(expect.arrayContaining(['stop']));
    await expect(readFile(join(state, 'scanner/control.json'))).rejects.toThrow();
    expect(await readFile(join(state, 'scanner/state.json'), 'utf8')).toBe(saved(f.root));
    // Held, not current: the console and status say a scanner update is waiting.
    const check = JSON.parse(await readFile(join(state, 'update-check.json'), 'utf8'));
    expect(check.result).toBe('consent_pending');
  });

  it('a release naming 2026.09.1 installs over an acceptance of the withdrawn 2026.09.2 wording', async () => {
    const f = await setup();
    const statePath = join(state, 'scanner/state.json');
    const withdrawn = JSON.parse(await readFile(statePath, 'utf8'));
    withdrawn.consent.disclosureVersion = '2026.09.2';
    await writeFile(statePath, JSON.stringify(withdrawn));
    f.deps.scannerEnable.source = async () => ({
      manifest: {
        artifact: 'scanner',
        version: '2.0.0',
        disclosureVersion: '2026.09.1',
      } as RuntimeSource['manifest'],
      files: {},
    });
    const installed = vi.spyOn(runtimes, 'updateRuntime').mockImplementation(async (options) => {
      const candidate = await options.source();
      return {
        reference: { version: candidate.manifest.version, manifestSha256: 'new' },
        manifest: candidate.manifest,
      } as Awaited<ReturnType<typeof runtimes.updateRuntime>>;
    });
    expect(
      await runCli(
        ['update', '--component=scanner', '--json'],
        f.deps as Parameters<typeof runCli>[1]
      )
    ).toBe(0);
    expect(installed).toHaveBeenCalledOnce();
    expect(JSON.parse(f.out.text)).toMatchObject({ status: 'updated', version: '2.0.0' });
    expect(f.enable).not.toHaveBeenCalled();
  });

  const link = 'https://auth.mnemonik.ai/oauth/device?user_code=ABCD-EFGH';
  /** The browser approval as enableScanner runs it: the link is issued, then the person answers. */
  const approvalIssued =
    (answer: () => Promise<ReturnType<typeof serializeReadiness>>) =>
    async (options: Parameters<typeof scannerEnable.enableScanner>[0]) => {
      options.onApprovalLink?.(link, Date.parse('2026-09-28T00:10:00.000Z'));
      return answer();
    };

  it.each([
    ['no terminal (a pipe, no flag)', false, []],
    ['--non-interactive at a terminal', true, ['--non-interactive']],
  ] as const)(
    'an agent update (%s) starts the approval over the approved folders, hands over the link and completes',
    async (_case, terminal, flags) => {
      const f = await setup();
      // A script, a pipe or an agent's shell: stdin is not a TTY.
      const input = terminal
        ? f.deps.input
        : Object.assign(Readable.from([]), { isTTY: false as const });
      f.enable.mockImplementation(
        approvalIssued(async () => serializeReadiness({ installation: { conditions: [] } }))
      );
      const code = await runCli(['update', ...flags], {
        ...f.deps,
        input,
      } as Parameters<typeof runCli>[1]);
      expect(code).toBe(0);
      expect(f.enable).toHaveBeenCalledOnce();
      expect(f.enable).toHaveBeenCalledWith(
        expect.objectContaining({
          roots: [f.root],
          exclusions: [],
          nonInteractive: true,
          onApprovalLink: expect.any(Function),
        })
      );
      expect(f.out.text).toBe(
        // The link stands on its own line, as every approval link does.
        'Give the person this link to approve the updated notice:\n\n' +
          `${link}\n\n` +
          'Mnemonik updated.\n'
      );
      expect(JSON.parse(await readFile(join(state, 'update-check.json'), 'utf8')).result).toBe(
        'updated'
      );
    }
  );

  it('an agent update whose approval expires exits 3 and says what the agent does next', async () => {
    const f = await setup();
    f.enable.mockImplementation(
      approvalIssued(async () => {
        throw new OAuthProtocolError('expired_token', 'expired');
      })
    );
    const code = await runCli(
      ['update', '--non-interactive'],
      f.deps as Parameters<typeof runCli>[1]
    );
    expect(code).toBe(3);
    expect(f.out.text).toBe(
      'Give the person this link to approve the updated notice:\n\n' +
        `${link}\n\n` +
        'Mnemonik updated.\n' +
        'The approval request for the updated notice expired.\n' +
        'Run mnemonik update again and give the person the new approval link.\n'
    );
    expect(JSON.parse(await readFile(join(state, 'update-check.json'), 'utf8')).result).toBe(
      'consent_pending'
    );
    // The running scanner and its saved approval are left as they were.
    expect(await readFile(join(state, 'scanner/state.json'), 'utf8')).toBe(saved(f.root));
  });

  it('with --json the link arrives as its own line first, then the result', async () => {
    const f = await setup();
    f.enable.mockImplementation(
      approvalIssued(async () => serializeReadiness({ installation: { conditions: [] } }))
    );
    expect(
      await runCli(
        ['update', '--component=scanner', '--json'],
        f.deps as Parameters<typeof runCli>[1]
      )
    ).toBe(0);
    const lines = f.out.text
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(lines).toEqual([
      {
        status: 'awaiting_approval',
        reason: 'scanner_update_consent_required',
        approvalUrl: link,
        expiresAt: '2026-09-28T00:10:00.000Z',
      },
      { status: 'updated' },
    ]);
  });

  it('with --json an expired approval exits 3 with its reason and the command to run again', async () => {
    const f = await setup();
    f.enable.mockRejectedValue(new OAuthProtocolError('expired_token', 'expired'));
    expect(
      await runCli(
        ['update', '--component=scanner', '--json'],
        f.deps as Parameters<typeof runCli>[1]
      )
    ).toBe(3);
    expect(JSON.parse(f.out.text)).toEqual({
      status: 'ACTION_REQUIRED',
      reason: 'scanner_approval_expired',
      action: 'mnemonik update',
      approval: expect.stringContaining('approvalUrl'),
    });
  });

  it('an update finds a scanner paused for an updated notice and asks for the approval', async () => {
    const f = await setup();
    // No newer release: the running scanner paused itself for the notice.
    f.deps.scannerEnable.source = async () => ({
      manifest: {
        artifact: 'scanner',
        version: '1.0.0',
        disclosureVersion: '2026.09.1',
      } as RuntimeSource['manifest'],
      files: {},
    });
    await writeFile(
      join(state, 'scanner/status.json'),
      JSON.stringify({
        recordedAt: Date.now(),
        snapshot: {
          version: '1.0.0',
          lifecycle: { state: 'paused', reason: 'consent_required', pid: null, pauseIntervals: [] },
          heartbeat: { lastSuccess: null },
          roots: [],
          exclusions: [],
        },
      })
    );
    expect(await runCli(['update'], f.deps as Parameters<typeof runCli>[1])).toBe(0);
    expect(f.enable).toHaveBeenCalledWith(expect.objectContaining({ roots: [f.root] }));
    expect(f.out.text).toContain('Mnemonik updated.\n');
  });

  /** What a scanner approval killed while it waited on the browser leaves behind. */
  async function interruptedApproval(root: string, status: 'planned' | 'staged') {
    const runId = '0a342b58-ddd3-4d1a-a792-041e9b6071a5';
    const dir = join(state, 'install', runId);
    await mkdir(dir, { recursive: true });
    const statePath = join(state, 'scanner/state.json');
    const bytes = await readFile(statePath);
    await writeFile(join(dir, '0.before'), bytes);
    await writeFile(join(dir, '0.proposed'), bytes);
    const digest = createHash('sha256').update(bytes).digest('hex');
    await writeFile(
      join(dir, 'journal.json'),
      JSON.stringify({
        schemaVersion: 1,
        runId,
        generation: 62,
        account: 'scanner',
        joined: true,
        hostRequest: { command: 'install', selections: [], allowMigration: false },
        hosts: [],
        components: ['scanner'],
        scopes: {},
        roots: [root],
        credentials: [],
        declaredTargets: [statePath],
        targets: [
          {
            id: '0',
            path: statePath,
            beforeHash: digest,
            proposedHash: digest,
            backup: join(dir, '0.before'),
            proposed: join(dir, '0.proposed'),
            mode: 0o600,
            status,
            staging: 'inactive',
            kind: 'runtime',
            group: 'scanner:0',
          },
        ],
        projects: [],
        services: [{ id: 'scanner', before: '{}', started: true }],
        mutations: [
          { sequence: 1, event: 'journal_created' },
          { sequence: 2, event: 'planned', target: '0' },
          { sequence: 3, event: 'service_start_intent', target: 'scanner' },
        ],
        reports: [],
        phase: 'preparing',
        state: 'ACTION_REQUIRED',
      })
    );
    await writeFile(join(state, 'install-owner.json'), JSON.stringify({ generation: 62, runId }));
    return join(dir, 'journal.json');
  }

  it('the CLI updated, an abandoned approval is closed, and only the scanner waits: no failure line', async () => {
    const f = await setup();
    f.enable.mockRejectedValue(new OAuthProtocolError('expired_token', 'expired'));
    const journal = await interruptedApproval(f.root, 'planned');
    const code = await runCli(
      ['update', '--non-interactive'],
      f.deps as Parameters<typeof runCli>[1]
    );
    expect(f.err.text).toBe('');
    expect(f.out.text).toBe(
      'Mnemonik updated.\n' +
        'The approval request for the updated notice expired.\n' +
        'Run mnemonik update again and give the person the new approval link.\n'
    );
    expect(code).toBe(3);
    expect(JSON.parse(await readFile(journal, 'utf8'))).toMatchObject({ phase: 'complete' });
    expect(JSON.parse(await readFile(join(state, 'update-check.json'), 'utf8')).result).toBe(
      'consent_pending'
    );
  });

  it('an earlier run that changed something names the coding tools and the step, never the generic line', async () => {
    const f = await setup();
    f.enable.mockRejectedValue(new OAuthProtocolError('expired_token', 'expired'));
    const journal = await interruptedApproval(f.root, 'staged');
    const code = await runCli(
      ['update', '--non-interactive'],
      f.deps as Parameters<typeof runCli>[1]
    );
    expect(code).toBe(3);
    expect(f.out.text).toBe(
      'The mnemonik command updated.\n' +
        'The approval request for the updated notice expired.\n' +
        'Run mnemonik update again and give the person the new approval link.\n'
    );
    expect(f.err.text).toBe(
      'Your coding tools could not update.\n' +
        'An earlier installation on this computer did not finish.\n' +
        'Run mnemonik install to finish or remove it.\n'
    );
    expect(`${f.out.text}${f.err.text}`).not.toContain('Mnemonik could not update.');
    // Left for install to finish or undo.
    expect(JSON.parse(await readFile(journal, 'utf8'))).toMatchObject({ phase: 'preparing' });
  });

  it('an approval still waiting in another run keeps its journal', async () => {
    const f = await setup();
    const journal = await interruptedApproval(f.root, 'planned');
    const { closeUntouchedScannerRun, interrupted, withInstall } =
      await import('../src/install/journal.js');
    const [pending] = await interrupted(state);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let running!: () => void;
    const started = new Promise<void>((resolve) => (running = resolve));
    const live = withInstall(state, pending!.data, pending, async () => {
      running();
      await held;
    });
    await started;
    await expect(closeUntouchedScannerRun(state)).rejects.toThrow();
    expect(JSON.parse(await readFile(journal, 'utf8'))).toMatchObject({ phase: 'preparing' });
    release();
    await live;
    expect(await closeUntouchedScannerRun(state)).toBe(true);
    expect(JSON.parse(await readFile(journal, 'utf8'))).toMatchObject({ phase: 'complete' });
  });

  it('a manual update the person does not approve says what is waiting', async () => {
    const f = await setup();
    f.enable.mockRejectedValue(new Error('consent_declined'));
    expect(await runCli(['update'], f.deps as Parameters<typeof runCli>[1])).toBe(3);
    expect(f.enable).toHaveBeenCalledOnce();
    // The person said no in the browser: said plainly, with no command to run.
    expect(f.out.text).toBe('Mnemonik updated.\nThe updated notice was not approved.\n');
    expect(await readFile(join(state, 'scanner/state.json'), 'utf8')).toBe(saved(f.root));
  });
});
