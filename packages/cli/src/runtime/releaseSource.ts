import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFile, realpath } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { stateDirectory } from '@mnemonik/local-setup';
import type { ReadinessDocument } from '@mnemonik/shared';
import { RELEASE_MINISIGN_PUBLIC_KEY, verifyMinisign } from '@mnemonik/shared/hook-runtime';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { unpack } from './bootstrap.js';
import {
  hash,
  RuntimeError,
  safePath,
  type Artifact,
  type Manifest,
  type RuntimeSource,
  type RuntimeStore,
  type Verified,
} from './store.js';

export interface ReleaseManifest {
  version: string;
  digestsSha256: string;
  platforms: Record<string, Manifest>;
}
/**
 * The packages this CLI needs signed in a release. It reads them from release-packages.json,
 * which carries every package of the release and may name more than these. release-manifest.json
 * stays at the four names that CLIs released before Antigravity require exactly
 * (scripts/release-artifacts.mjs), so those CLIs can still update.
 */
export const releasePackageNames = [
  '@mnemonik/cli',
  '@mnemonik/claude-code-hooks',
  '@mnemonik/codex-hooks',
  '@mnemonik/cursor-hooks',
  '@mnemonik/antigravity-hooks',
  '@mnemonik/hermes-hooks',
] as const;
export interface SignedReleaseManifest {
  schemaVersion: 1;
  version: string;
  packages: Record<string, { version: string; integrity: string }>;
}
type Fetch = typeof fetch;
const releaseRoot = 'https://github.com/JayDeeCo-Limited/mnemonik-cli/releases/download/';
const redirects = new Set([
  'release-assets.githubusercontent.com',
  'objects.githubusercontent.com',
]);
function permitted(url: URL): boolean {
  return (
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    !url.port &&
    !url.hash &&
    ((url.origin === 'https://github.com' && url.href.startsWith(releaseRoot)) ||
      url.origin === 'https://registry.npmjs.org' ||
      url.origin === 'https://api.mnemonik.dev')
  );
}

/** Development sources retain all digest/signature checks and never accept an arbitrary URL. */
export function devReleaseActive(): boolean {
  if (process.env.MNEMONIK_DEV_RELEASE_DIR) return true;
  try {
    return (
      JSON.parse(readFileSync(join(stateDirectory(), 'host-ownership.json'), 'utf8'))
        .devReleaseSource === true
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
export function devReadiness(
  document: ReadinessDocument
): ReadinessDocument & { devReleaseSource?: true } {
  if (!devReleaseActive()) return document;
  return {
    ...document,
    devReleaseSource: true,
    installation: {
      ...document.installation,
      state: document.installation.state === 'READY' ? 'LIMITED' : document.installation.state,
      reasons: [...new Set([...document.installation.reasons, 'dev_release_source'])],
    },
  };
}
async function devBytes(url: URL): Promise<Buffer | undefined> {
  const directory = process.env.MNEMONIK_DEV_RELEASE_DIR;
  if (!directory) return undefined;
  const local = async (name: string) => {
    if (!/^[a-zA-Z0-9._-]+$/.test(name)) throw new RuntimeError('permission');
    const root = await realpath(resolve(directory));
    const path = join(root, name);
    if ((await realpath(path)) !== path) throw new RuntimeError('permission');
    return readFile(path);
  };
  if (url.href.startsWith(releaseRoot)) return local(url.pathname.split('/').at(-1) ?? '');
  if (url.origin !== 'https://registry.npmjs.org') return undefined;
  const parts = url.pathname.slice(1).split('/').map(decodeURIComponent);
  if (parts[0] === '@mnemonik' && parts[1] === '-') return local(parts[2] ?? '');
  const index = JSON.parse(
    (
      await local('index.json').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return Buffer.from('{}');
        throw error;
      })
    ).toString()
  ) as Record<string, { version: string; tarball: string; integrity: string }>;
  const pinned = index[parts[0] ?? ''];
  if (pinned) {
    if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(pinned.version)) throw new RuntimeError('permission');
    await local(pinned.tarball); // Check directory containment before issuing local metadata.
    return Buffer.from(
      JSON.stringify({
        name: parts[0],
        version: pinned.version,
        dist: {
          integrity: pinned.integrity,
          tarball: `https://registry.npmjs.org/@mnemonik/-/${pinned.tarball}`,
        },
      })
    );
  }
  if (!parts[0]?.startsWith('@mnemonik/')) return undefined;
  const [name, version] = parts;
  if (!/^@mnemonik\/[a-z0-9-]+$/.test(name) || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version ?? ''))
    throw new RuntimeError('permission');
  const filename = `${name.slice(1).replace('/', '-')}-${version}.tgz`;
  const bytes = await local(filename);
  return Buffer.from(
    JSON.stringify({
      name,
      version,
      dist: {
        integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64'),
        tarball: `https://registry.npmjs.org/@mnemonik/-/${filename}`,
      },
    })
  );
}

/** Validate before each request; only GitHub release downloads get one pinned CDN hop. */
export async function releaseBytes(
  address: string,
  fetcher: Fetch = fetch,
  stallTimeoutMs?: number
): Promise<Buffer> {
  const url = new URL(address);
  if (!permitted(url)) throw new RuntimeError('permission');
  const development = await devBytes(url);
  if (development) return development;
  const controller = stallTimeoutMs === undefined ? undefined : new AbortController();
  const signal = controller?.signal ?? AbortSignal.timeout(60_000);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const progress = () => {
    if (!controller) return;
    clearTimeout(timer);
    timer = setTimeout(
      () =>
        controller.abort(
          new DOMException('The operation was aborted due to timeout', 'TimeoutError')
        ),
      stallTimeoutMs
    );
  };
  const stalled = controller
    ? new Promise<never>((_, reject) =>
        controller.signal.addEventListener('abort', () => reject(controller.signal.reason), {
          once: true,
        })
      )
    : undefined;
  const options = { redirect: 'manual' as const, signal };
  progress();
  try {
    let response = await fetcher(url, options);
    progress();
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      const next = location ? new URL(location, url) : undefined;
      if (
        !url.href.startsWith(releaseRoot) ||
        !next ||
        next.protocol !== 'https:' ||
        next.username ||
        next.password ||
        next.port ||
        next.hash ||
        !redirects.has(next.hostname)
      )
        throw new RuntimeError('permission');
      response = await fetcher(next, options);
      progress();
    }
    if (response.status >= 300 && response.status < 400) throw new RuntimeError('permission');
    if (!response.ok)
      throw new RuntimeError(response.status === 404 ? 'manifest_missing' : 'permission');
    if (!stalled || !response.body) return Buffer.from(await response.arrayBuffer());
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let length = 0;
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), stalled]);
      if (done) break;
      if (value.byteLength) {
        const chunk = Buffer.from(value);
        chunks.push(chunk);
        length += chunk.length;
        progress();
      }
    }
    return Buffer.concat(chunks, length);
  } finally {
    clearTimeout(timer);
  }
}

export async function signedReleaseManifest(
  version: string,
  fetcher: Fetch = fetch,
  identity = RELEASE_MINISIGN_PUBLIC_KEY
): Promise<SignedReleaseManifest> {
  if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)) throw new RuntimeError('unsigned');
  const base = `${releaseRoot}scanner-v${version}/release-packages.json`;
  let bytes: Buffer;
  try {
    bytes = await releaseBytes(base, fetcher);
  } catch (error) {
    if (
      (error instanceof RuntimeError && error.reason === 'manifest_missing') ||
      ((error as NodeJS.ErrnoException).code === 'ENOENT' && process.env.MNEMONIK_DEV_RELEASE_DIR)
    )
      throw new RuntimeError('unsigned');
    throw error;
  }
  let signature: Buffer;
  try {
    signature = await releaseBytes(base + '.minisig', fetcher);
    verifyMinisign(bytes, signature.toString(), identity);
  } catch {
    throw new RuntimeError('unsigned');
  }
  let manifest: SignedReleaseManifest;
  try {
    manifest = JSON.parse(bytes.toString()) as SignedReleaseManifest;
  } catch {
    throw new RuntimeError('unsigned');
  }
  if (
    !manifest ||
    typeof manifest !== 'object' ||
    Array.isArray(manifest) ||
    !manifest.packages ||
    typeof manifest.packages !== 'object' ||
    Array.isArray(manifest.packages)
  )
    throw new RuntimeError('unsigned');
  const names = Object.keys(manifest.packages).sort();
  if (
    manifest.schemaVersion !== 1 ||
    manifest.version !== version ||
    // A later release may sign packages this CLI does not know; it needs only its own.
    releasePackageNames.some((name) => !names.includes(name)) ||
    names.some((name) => {
      const entry = manifest.packages[name];
      return (
        !entry ||
        !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(entry.version) ||
        !/^(sha512|sha256)-[A-Za-z0-9+/=]+$/.test(entry.integrity)
      );
    }) ||
    manifest.packages['@mnemonik/cli']?.version !== version
  )
    throw new RuntimeError('unsigned');
  return manifest;
}

export async function scannerReleaseSource(
  trusted: ReleaseManifest,
  fetcher: Fetch = fetch,
  platform = `${process.platform === 'win32' ? 'win' : process.platform}-${process.arch}`
): Promise<RuntimeSource> {
  if (platform === 'darwin-x64') throw new Error('scanner_unsupported_mac_x64');
  if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(trusted.version)) throw new RuntimeError('permission');
  const manifest = trusted.platforms[platform];
  const base = `${releaseRoot}scanner-v${trusted.version}/`;
  if (
    !manifest ||
    manifest.artifact !== 'scanner' ||
    manifest.version !== trusted.version ||
    manifest.source.kind !== 'release' ||
    manifest.source.url !== base
  )
    throw new RuntimeError('manifest_missing');
  const bytes = await releaseBytes(base + 'digests.json', fetcher);
  if (hash(bytes) !== trusted.digestsSha256) throw new RuntimeError('digest_mismatch');
  const index = JSON.parse(bytes.toString()) as {
    files: Record<string, { sha256: string; size: number }>;
  };
  const files: Record<string, Buffer> = {};
  for (const [name, expected] of Object.entries(manifest.files)) {
    safePath(name);
    const indexed = index.files[name];
    if (!indexed || indexed.sha256 !== expected.sha256 || indexed.size !== expected.size)
      throw new RuntimeError('digest_mismatch');
    const content = await releaseBytes(
      base + name,
      fetcher,
      name === manifest.entry ? 60_000 : undefined
    );
    if (hash(content) !== expected.sha256 || content.length !== expected.size)
      throw new RuntimeError('digest_mismatch');
    files[name] = content;
  }
  // RuntimeStore performs platform signature verification before installing/executing these bytes.
  return { manifest, files };
}

interface NpmDist {
  version: string;
  'dist.integrity': string;
  'dist.tarball': string;
}
export async function npmReleaseSource(
  fetcher: Fetch = fetch,
  view: () => Promise<NpmDist> = async () => {
    // Invoke npm's JS entry using Node on Windows too; never run a shell command built from metadata.
    const args = [
      'view',
      '@mnemonik/cli@latest',
      'version',
      'dist.integrity',
      'dist.tarball',
      '--json',
      '--registry=https://registry.npmjs.org',
      '--@mnemonik:registry=https://registry.npmjs.org',
      '--proxy=null',
      '--https-proxy=null',
    ];
    const windowsNpm = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    const { stdout } = await promisify(execFile)(
      process.platform === 'win32' ? process.execPath : 'npm',
      process.platform === 'win32' ? [windowsNpm, ...args] : args,
      { env: { ...process.env, NPM_CONFIG_IGNORE_SCRIPTS: 'true' } }
    );
    return JSON.parse(stdout) as NpmDist;
  }
): Promise<RuntimeSource> {
  const dist = await view();
  const tarball = await releaseBytes(dist['dist.tarball'], fetcher);
  const match = /^(sha512|sha256)-([A-Za-z0-9+/=]+)$/.exec(dist['dist.integrity']);
  if (
    !match ||
    createHash(match[1] ?? 'sha512')
      .update(tarball)
      .digest('base64') !== match[2]
  )
    throw new RuntimeError('digest_mismatch');
  const contents = unpack(tarball);
  const pkg = JSON.parse(contents['package.json']?.toString() ?? '{}') as {
    name: string;
    version: string;
    dependencies?: Record<string, string>;
    scripts?: Record<string, string>;
  };
  // The public build bundles the complete runtime. Reject packages that need an unverified fetch.
  if (
    pkg.name !== '@mnemonik/cli' ||
    pkg.version !== dist.version ||
    Object.keys(pkg.dependencies ?? {}).length ||
    ['preinstall', 'install', 'postinstall', 'prepare'].some((key) =>
      Object.hasOwn(pkg.scripts ?? {}, key)
    )
  )
    throw new RuntimeError('unsigned');
  const prefix = 'node_modules/@mnemonik/cli/';
  const files = Object.fromEntries(
    Object.entries(contents).map(([name, bytes]) => [prefix + name, bytes])
  );
  return {
    files,
    manifest: {
      schemaVersion: 1,
      artifact: 'cli',
      version: pkg.version,
      entry: prefix + 'dist/router.js',
      totalSize: tarballFilesSize(files),
      files: Object.fromEntries(
        Object.entries(files).map(([name, bytes]) => [
          name,
          { sha256: hash(bytes), size: bytes.length, executable: false },
        ])
      ),
      source: {
        kind: 'npm',
        launchedFrom: '@mnemonik/cli@latest',
        packages: [
          {
            name: pkg.name,
            version: pkg.version,
            integrity: dist['dist.integrity'],
            tarball: dist['dist.tarball'],
            tarballSha256: hash(tarball),
          },
        ],
      },
    },
  };
}
const tarballFilesSize = (files: Record<string, Buffer>): number =>
  Object.values(files).reduce((sum, b) => sum + b.length, 0);

const trustedScannerRelease = async (): Promise<ReleaseManifest> =>
  JSON.parse(
    await readFile(
      process.env.MNEMONIK_DEV_RELEASE_DIR
        ? join(process.env.MNEMONIK_DEV_RELEASE_DIR, 'scanner-release.json')
        : new URL('../scanner-release.json', import.meta.url),
      'utf8'
    )
  ) as ReleaseManifest;

/** Where a CLI runtime keeps the scanner release it was built with. */
const bundledScannerReleasePath = 'node_modules/@mnemonik/cli/dist/scanner-release.json';
/**
 * The scanner release bundled with a CLI runtime that was verified on install,
 * so an update that also replaces the CLI installs the scanner of the release
 * the CLI now runs, as the hooks already do. The file is read through the store
 * and must still match the digest the runtime's manifest records for it; that
 * manifest is the file's trust. Undefined when the runtime does not carry one
 * that matches, or a development release source is active (it names its own),
 * and the caller then uses the release this process was built with.
 */
export async function bundledScannerRelease(
  store: Pick<RuntimeStore, 'bytes'>,
  cli: Verified | undefined
): Promise<ReleaseManifest | undefined> {
  if (!cli || process.env.MNEMONIK_DEV_RELEASE_DIR) return undefined;
  try {
    const expected = cli.manifest.files[bundledScannerReleasePath];
    if (!expected) return undefined;
    const bytes = await store.bytes(join(cli.directory, bundledScannerReleasePath));
    if (bytes.length !== expected.size || hash(bytes) !== expected.sha256) return undefined;
    return JSON.parse(bytes.toString()) as ReleaseManifest;
  } catch {
    return undefined;
  }
}

/** Supply this as runtimeUpdate.source; the update path restarts managed services. */
export async function releaseSource(artifact: Artifact): Promise<RuntimeSource> {
  if (artifact === 'cli') return npmReleaseSource();
  return scannerReleaseSource(await trustedScannerRelease());
}

/**
 * The disclosure version the scanner this CLI installs expects its consent to
 * carry, read from the release manifest bundled with the CLI (no download).
 * Undefined when the manifest predates the field or cannot be read.
 */
export async function expectedScannerDisclosureVersion(
  platform = `${process.platform === 'win32' ? 'win' : process.platform}-${process.arch}`
): Promise<string | undefined> {
  const trusted = await trustedScannerRelease().catch(() => undefined);
  const version = trusted?.platforms?.[platform]?.disclosureVersion;
  return typeof version === 'string' ? version : undefined;
}
