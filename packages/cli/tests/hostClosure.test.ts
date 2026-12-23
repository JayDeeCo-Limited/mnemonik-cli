import childProcess, { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  hostNpmSource,
  RuntimeStore,
  type HostArtifact,
  type HostPackagePin,
} from '../src/runtime/store.js';
import { packedHosts } from './fixtures/hostRuntime.js';

const repo = resolve('../..');
const exactVersion = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/;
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

describe('release-pinned host closures', () => {
  let fixture: Awaited<ReturnType<typeof packedHosts>>;
  beforeAll(async () => {
    fixture = await packedHosts();
    // Packing every host's closure; the same bound as the other packing suites.
  }, 120_000);
  afterAll(async () => {
    if (fixture) await rm(fixture.root, { recursive: true, force: true });
  });

  it('rebuilds and checks every hook in an isolated release workspace', async () => {
    // The generator rebuilds dist; other package suites pack the live workspace.
    const scratch = await mkdtemp(join(tmpdir(), 'host-closure-workspace-'));
    const liveArtifact = join(repo, 'packages/codex-hooks/dist/hook.js');
    const before = await stat(liveArtifact);
    try {
      await mkdir(join(scratch, 'scripts'));
      await cp(join(repo, 'scripts/host-closure.mjs'), join(scratch, 'scripts/host-closure.mjs'));
      await cp(join(repo, 'package-lock.json'), join(scratch, 'package-lock.json'));
      await writeFile(
        join(scratch, 'package.json'),
        JSON.stringify({ private: true, workspaces: ['packages/*'] })
      );
      await symlink(join(repo, 'node_modules'), join(scratch, 'node_modules'), 'dir');
      for (const name of [
        'cli',
        'shared',
        'credentials',
        'local-setup',
        'claude-code-hooks',
        'codex-hooks',
        'cursor-hooks',
        'antigravity-hooks',
        'hermes-hooks',
      ])
        await cp(join(repo, 'packages', name), join(scratch, 'packages', name), {
          recursive: true,
          filter: (path) => basename(path) !== 'node_modules',
        });
      try {
        execFileSync(process.execPath, ['scripts/host-closure.mjs', '--check'], {
          cwd: scratch,
          stdio: 'pipe',
          encoding: 'utf8',
        });
      } catch (error) {
        // The script's stderr names the failing build or pack; without it the
        // failure is one opaque line (CI run 35407482477).
        const { stderr, stdout } = error as { stderr?: string; stdout?: string };
        throw new Error(`host-closure --check failed\n${stdout ?? ''}${stderr ?? ''}`);
      }
      expect((await stat(liveArtifact)).mtimeMs).toBe(before.mtimeMs);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
    // The release check builds and packs all the workspaces. Use the same
    // bound as packedHosts above, separate from the lockfile assertions.
  }, 120_000);

  it('is regenerated from the lockfile without ranges or dependency drift', async () => {
    const lock = JSON.parse(await readFile(join(repo, 'package-lock.json'), 'utf8')) as {
      packages: Record<string, { name?: string; version?: string; integrity?: string }>;
    };
    const cli = JSON.parse(await readFile(join(repo, 'packages/cli/package.json'), 'utf8')) as {
      mnemonik: { hosts: Record<HostArtifact, HostPackagePin> };
    };
    const expectedNames: Record<string, string[]> = {
      'claude-code': [
        '@mnemonik/claude-code-hooks',
        '@mnemonik/credentials',
        '@mnemonik/local-setup',
        '@mnemonik/shared',
        '@vue/compiler-core',
        '@babel/parser',
        '@babel/types',
        '@babel/helper-string-parser',
        '@babel/helper-validator-identifier',
        '@vue/shared',
        'entities',
        'estree-walker',
        'source-map-js',
        '@vue/compiler-sfc',
        '@vue/compiler-dom',
        '@vue/compiler-ssr',
        'magic-string',
        '@jridgewell/sourcemap-codec',
        'postcss',
        'nanoid',
        'picocolors',
        'ignore',
        'smol-toml',
        'svelte',
        '@jridgewell/remapping',
        '@jridgewell/gen-mapping',
        '@jridgewell/trace-mapping',
        '@jridgewell/resolve-uri',
        '@sveltejs/acorn-typescript',
        '@types/estree',
        'acorn',
        'aria-query',
        'axobject-query',
        'clsx',
        'devalue',
        'esm-env',
        'esrap',
        'is-reference',
        'locate-character',
        'zimmerframe',
        'web-tree-sitter',
        'proper-lockfile',
        'graceful-fs',
        'retry',
        'signal-exit',
      ],
      codex: [],
      cursor: [],
      antigravity: [],
      hermes: [],
    };
    expectedNames.codex = ['@mnemonik/codex-hooks', ...expectedNames['claude-code']!.slice(1)];
    expectedNames.cursor = ['@mnemonik/cursor-hooks', ...expectedNames['claude-code']!.slice(1)];
    expectedNames.antigravity = [
      '@mnemonik/antigravity-hooks',
      ...expectedNames['claude-code']!.slice(1),
    ];
    expectedNames.hermes = ['@mnemonik/hermes-hooks', ...expectedNames['claude-code']!.slice(1)];
    expect(Object.keys(cli.mnemonik.hosts)).toEqual([
      'claude-code',
      'codex',
      'cursor',
      'antigravity',
      'hermes',
    ]);
    for (const [host, pin] of Object.entries(cli.mnemonik.hosts) as Array<
      [HostArtifact, HostPackagePin]
    >) {
      expect(pin.closure.map(({ name }) => name)).toEqual(expectedNames[host]);
      expect(pin.closure[0]).toMatchObject({ name: pin.package, version: pin.version });
      for (const entry of pin.closure) {
        expect(entry.version).toMatch(exactVersion);
        expect(entry.integrity).toMatch(/^sha(?:256|512)-[A-Za-z0-9+/=]+$/);
        expect(
          Object.values(lock.packages).some(
            (locked) => locked.name === entry.name && locked.version === entry.version
          ) ||
            Object.entries(lock.packages).some(
              ([path, locked]) =>
                path.endsWith(`node_modules/${entry.name}`) &&
                locked.version === entry.version &&
                locked.integrity === entry.integrity
            )
        ).toBe(true);
      }
    }
  }, 30_000);

  // Verify the expanded real closure, including every file fsync, within a bounded 30s.
  it('installs exact packages and refuses a closure integrity mismatch before installation', async () => {
    const state = await mkdtemp(join(tmpdir(), 'host-closure-'));
    try {
      fixture.requests.length = 0;
      const source = await hostNpmSource('codex', fixture.pins.codex, fixture.fetcher);
      expect(fixture.requests).toEqual(
        fixture.pins.codex.closure.flatMap(({ name, version }) => [
          `/${encodeURIComponent(name)}/${version}`,
          `/${encodeURIComponent(name)}/archive.tgz`,
        ])
      );
      const installed = await new RuntimeStore(state).installRuntime(
        'codex',
        fixture.pins.codex.version,
        source
      );
      expect(installed.manifest.source).toMatchObject({
        kind: 'npm',
        packages: fixture.pins.codex.closure,
      });

      // Resolve from the installed packed closure, outside the repository's node_modules.
      const proof = execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '--eval',
          `
        const {parse} = await import('svelte/compiler');
        const shared = await import('@mnemonik/shared');
        const ast = parse('<script>function leaf() {}</script><p>hello</p>', {modern:true});
        console.log(JSON.stringify({component:!!ast.instance, shared:typeof shared.scrubSourceSecrets}));
      `,
        ],
        { cwd: installed.directory, env: { ...process.env, NODE_PATH: '' }, encoding: 'utf8' }
      );
      expect(JSON.parse(proof)).toEqual({ component: true, shared: 'function' });

      const bad = structuredClone(fixture.pins.codex);
      bad.closure[1]!.integrity = 'sha512-' + Buffer.alloc(64).toString('base64');
      const empty = join(state, 'empty');
      await expect(
        (async () => {
          const candidate = await hostNpmSource('codex', bad, fixture.fetcher);
          return new RuntimeStore(empty).installRuntime('codex', bad.version, candidate);
        })()
      ).rejects.toMatchObject({ reason: 'digest_mismatch' });
      await expect(readFile(join(empty, 'runtimes/codex/current'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      await rm(state, { recursive: true, force: true });
    }
  }, 30_000);

  it.each(['prepare', 'preinstall', 'install', 'postinstall', 'optionalDependencies'] as const)(
    'accepts only inert prepare metadata and retains the %s boundary without running package scripts or npm install',
    async (hook) => {
      const root = await mkdtemp(join(tmpdir(), 'host-lifecycle-'));
      const marker = join(root, 'executed');
      const name = '@mnemonik/codex-hooks',
        version = '1.2.3';
      try {
        const scripts = {
          prepare: 'node prepare.cjs',
          ...(hook !== 'prepare' && hook !== 'optionalDependencies'
            ? { [hook]: 'node prepare.cjs' }
            : {}),
        };
        await writeFile(
          join(root, 'package.json'),
          JSON.stringify({
            name,
            version,
            scripts,
            ...(hook === 'optionalDependencies'
              ? { optionalDependencies: { other: '1.0.0' } }
              : {}),
          })
        );
        await writeFile(
          join(root, 'prepare.cjs'),
          `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');`
        );
        await mkdir(join(root, 'dist'));
        await writeFile(join(root, 'dist/hook.js'), 'throw new Error("must not execute");');
        // Fixed synthetic control only; genuine dependency tarballs and pinned bytes stay unchanged.
        const [packed] = JSON.parse(
          execFileSync(
            'npm',
            ['pack', root, '--ignore-scripts', '--json', '--pack-destination', root],
            { encoding: 'utf8' }
          )
        ) as Array<{ filename: string }>;
        if (!packed) throw new Error('missing fixed lifecycle package');
        const tarball = await readFile(join(root, packed.filename));
        const integrity = 'sha512-' + createHash('sha512').update(tarball).digest('base64');
        const pin: HostPackagePin = {
          package: name,
          version,
          closure: [{ name, version, integrity }],
        };
        const address = `https://registry.npmjs.org/${encodeURIComponent(name)}/archive.tgz`;
        const requests: string[] = [];
        const fetcher: typeof fetch = async (input) => {
          requests.push(String(input));
          return String(input) === address
            ? new Response(new Uint8Array(tarball))
            : Response.json({ name, version, dist: { integrity, tarball: address } });
        };
        await expect(stat(marker)).rejects.toMatchObject({ code: 'ENOENT' });
        const methods = [
          'exec',
          'execFile',
          'execSync',
          'execFileSync',
          'spawn',
          'spawnSync',
          'fork',
        ] as const;
        const processes = methods.map((method) =>
          vi.spyOn(childProcess, method).mockImplementation(() => {
            throw new Error('hostNpmSource must not start a process');
          })
        );
        syncBuiltinESMExports();
        try {
          if (hook === 'prepare') {
            const source = await hostNpmSource('codex', pin, fetcher);
            expect(
              JSON.parse(source.files[`node_modules/${name}/package.json`]!.toString()).scripts
            ).toEqual(scripts);
            expect(source.files[`node_modules/${name}/prepare.cjs`]?.toString()).toContain(marker);
          } else
            await expect(hostNpmSource('codex', pin, fetcher)).rejects.toMatchObject({
              reason: 'unsigned',
            });
          expect(processes.every((process) => process.mock.calls.length === 0)).toBe(true);
          expect(requests).toEqual([
            `https://registry.npmjs.org/${encodeURIComponent(name)}/${version}`,
            address,
          ]);
          await expect(stat(marker)).rejects.toMatchObject({ code: 'ENOENT' });
        } finally {
          for (const process of processes) process.mockRestore();
          syncBuiltinESMExports();
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    10_000
  );

  it('checks the hook package against its signed release entry before registry access', async () => {
    const key = signingKey();
    const pin = { ...structuredClone(fixture.pins.codex), releaseVersion: '1.2.3' };
    const packages = Object.fromEntries(
      [
        '@mnemonik/cli',
        '@mnemonik/claude-code-hooks',
        '@mnemonik/codex-hooks',
        '@mnemonik/cursor-hooks',
        '@mnemonik/antigravity-hooks',
        '@mnemonik/hermes-hooks',
      ].map((name) => [name, { version: '1.2.3', integrity: 'sha512-Zml4dHVyZQ==' }])
    );
    const manifest = Buffer.from(
      JSON.stringify({ schemaVersion: 1, version: pin.releaseVersion, packages })
    );
    fixture.requests.length = 0;
    await expect(
      hostNpmSource(
        'codex',
        pin,
        async (input, init) => {
          const address = String(input);
          if (address.endsWith('/release-packages.json')) return new Response(manifest);
          if (address.endsWith('/release-packages.json.minisig'))
            return new Response(key.sign(manifest));
          return fixture.fetcher(input, init);
        },
        key.identity
      )
    ).rejects.toMatchObject({ reason: 'digest_mismatch' });
    expect(fixture.requests).toEqual([]);
  });

  it('names an entry the registry does not serve and never requests a range version', async () => {
    const missing = fixture.pins.codex.closure[1]!;
    const missingPath = `/${encodeURIComponent(missing.name)}/${missing.version}`;
    await expect(
      hostNpmSource(
        'codex',
        fixture.pins.codex,
        async (input, init) =>
          new URL(String(input)).pathname === missingPath
            ? new Response(null, { status: 404 })
            : fixture.fetcher(input, init),
        undefined,
        [0, 0]
      )
    ).rejects.toMatchObject({
      reason: 'registry_unavailable',
      message: `registry_unavailable: ${missing.name}@${missing.version}`,
    });

    fixture.requests.length = 0;
    await hostNpmSource('codex', fixture.pins.codex, fixture.fetcher);
    const versions = fixture.requests
      .filter((path) => !path.endsWith('/archive.tgz'))
      .map((path) => decodeURIComponent(path.split('/').at(-1)!));
    expect(versions.every((version) => exactVersion.test(version))).toBe(true);
    expect(fixture.requests.join('\n')).not.toMatch(/%5e|~|%3e|%3c|%2a|[><*]/i);
    expect(versions.join('/')).not.toMatch(/(?:^|\/)x(?:\/|$)/i);
  });

  // npm's CDN answered 404 for a hook tarball for minutes after its release was
  // published, and every update in that window rolled the hooks back.
  it('fetches a just-published hook tarball again until npm serves it', async () => {
    const pin = fixture.pins.cursor;
    const tarball = `/${encodeURIComponent(pin.package)}/archive.tgz`;
    let refused = 0;
    const source = await hostNpmSource(
      'cursor',
      pin,
      async (input, init) =>
        new URL(String(input)).pathname === tarball && refused++ < 2
          ? new Response(null, { status: 404 })
          : fixture.fetcher(input, init),
      undefined,
      [0, 0]
    );
    expect(refused).toBe(3);
    expect(source.manifest.version).toBe(pin.version);
  });

  it('says the registry is unavailable after the retries, naming the package', async () => {
    const pin = fixture.pins.cursor;
    const tarball = `/${encodeURIComponent(pin.package)}/archive.tgz`;
    let asked = 0;
    await expect(
      hostNpmSource(
        'cursor',
        pin,
        async (input, init) => {
          if (new URL(String(input)).pathname !== tarball) return fixture.fetcher(input, init);
          asked += 1;
          return new Response(null, { status: 404 });
        },
        undefined,
        [0, 0]
      )
    ).rejects.toMatchObject({
      reason: 'registry_unavailable',
      message: `registry_unavailable: ${pin.package}@${pin.version}`,
    });
    expect(asked).toBe(3);
  });

  it('says the registry is unreachable when the computer cannot reach it, naming the package', async () => {
    const pin = fixture.pins.cursor;
    const tarball = `/${encodeURIComponent(pin.package)}/archive.tgz`;
    let asked = 0;
    await expect(
      hostNpmSource(
        'cursor',
        pin,
        async (input, init) => {
          if (new URL(String(input)).pathname !== tarball) return fixture.fetcher(input, init);
          asked += 1;
          throw new TypeError('fetch failed');
        },
        undefined,
        [0, 0]
      )
    ).rejects.toMatchObject({
      reason: 'registry_unreachable',
      message: `registry_unreachable: ${pin.package}@${pin.version}`,
    });
    expect(asked).toBe(3);
  });
});
