import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  COMPANION_SIGNED_IN,
  hermesLoginSteps,
  HERMES_RESTART_LATER,
  HERMES_RESTART_QUESTION,
  maintenanceExitCode,
  runCli,
  type CliDependencies,
} from '../src/router.js';
import { helpScreen } from '../src/help.js';
import { createCliAuth } from '../src/auth/index.js';
import { isReadinessDocument, serializeReadiness } from '@mnemonik/shared';

const resolution = {
  kind: 'absent' as const,
  root: '/tmp/project',
  repository: { kind: 'plain' as const, root: '/tmp/project' },
  nested: [],
};

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function fixture(): { deps: CliDependencies; stdout: { text: string }; stderr: { text: string } } {
  const home = mkdtempSync(join(tmpdir(), 'router-home-'));
  homes.push(home);
  const stdout = {
    text: '',
    write(chunk: string) {
      this.text += chunk;
    },
  };
  const stderr = {
    text: '',
    write(chunk: string) {
      this.text += chunk;
    },
  };
  return {
    stdout,
    stderr,
    deps: {
      input: Readable.from('\n'.repeat(7)),
      stdout,
      stderr,
      cwd: '/tmp/project',
      home,
      installStateDir: join(home, 'state'),
      preflight: {
        nodeVersion: '24.21.0',
        platform: 'linux',
        resolveIdentity: async () => resolution,
        fetch: async () => new Response('{}', { status: 200 }),
        pathExists: async () => false,
      },
      cliAuth: {
        signIn: async () => undefined,
        getCliBearer: async () => 'access-token',
        logout: async () => undefined,
      },
    },
  };
}

describe('command router', () => {
  it('prints scanner roots as plain lines unless --json is present', async () => {
    const { mkdtemp, mkdir, rm, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const stateDir = await mkdtemp(join(tmpdir(), 'roots-list-'));
    try {
      await mkdir(join(stateDir, 'scanner'), { recursive: true });
      await writeFile(
        join(stateDir, 'scanner/state.json'),
        JSON.stringify({ config: { roots: ['/repo/one', '/repo/two'] } })
      );
      const f = fixture();
      f.deps.installStateDir = stateDir;
      expect(await runCli(['roots', 'list'], f.deps)).toBe(0);
      expect(f.stdout.text).toBe('/repo/one\n/repo/two\n');
      expect(f.stdout.text).not.toContain('[');

      f.stdout.text = '';
      expect(await runCli(['roots', 'list', '--json'], f.deps)).toBe(0);
      expect(JSON.parse(f.stdout.text)).toEqual(['/repo/one', '/repo/two']);
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it('advertises add and remove while keeping roots as a hidden alias', async () => {
    const f = fixture();
    expect(await runCli(['--help'], f.deps)).toBe(0);
    expect(f.stdout.text).toContain('add <folder>');
    expect(f.stdout.text).toContain('remove <folder>');
    expect(f.stdout.text).not.toMatch(/\b(?:scanner|roots)\b/iu);
  });

  it.each([
    [
      ['project', 'delete', '--help'],
      ['project', 'delete'],
    ],
    [['connect', '--help'], ['connect']],
  ])('prints the command screen for %j', async (args, path) => {
    const f = fixture();
    expect(await runCli(args, f.deps)).toBe(0);
    expect(f.stdout.text).toBe(helpScreen(path));
    expect(f.stderr.text).toBe('');
  });

  it('prints the project screen for an unknown project subcommand', async () => {
    const f = fixture();
    expect(await runCli(['project', 'frobnicate'], f.deps)).toBe(2);
    expect(f.stderr.text).toBe(helpScreen(['project']));
  });

  it('prints the add screen when the folder is missing', async () => {
    const f = fixture();
    expect(await runCli(['add'], f.deps)).toBe(2);
    expect(f.stderr.text).toBe(helpScreen(['add']));
  });

  it('rejects the unimplemented scanner preview subcommand and omits it from help', async () => {
    const f = fixture();
    expect(await runCli(['scanner', 'preview'], f.deps)).toBe(2);
    expect(f.stderr.text).toContain('Usage: mnemonik scanner');
    f.stdout.text = '';
    expect(await runCli(['--help'], f.deps)).toBe(0);
    expect(f.stdout.text).not.toContain('scanner <enable|start|stop|pause|resume|status|preview|');
  });

  it.each(['repair', 'update', 'uninstall'])(
    'accepts the advertised --no-browser flag for %s',
    async (command) => {
      const f = fixture();
      expect(
        await runCli(
          [
            command,
            '--no-browser',
            '--non-interactive',
            '--json',
            ...(command === 'uninstall' ? ['--confirm'] : []),
          ],
          f.deps
        )
      ).not.toBe(2);
      expect(f.stderr.text).not.toContain('Unknown flag');
    }
  );
  it('recognizes the session-unavailable error across public bundle entrypoints', async () => {
    const f = fixture();
    f.deps.cliAuth!.getCliBearer = async () => {
      throw Object.assign(
        new Error(
          'Not signed in in this session. The sign-in is in the login keychain; run mnemonik auth login here or use Terminal.'
        ),
        {
          name: 'CredentialSessionUnavailableError',
          reason: 'credential_session_unavailable',
          store: 'keychain',
        }
      );
    };
    expect(await runCli(['auth', 'status', '--json'], f.deps)).toBe(3);
    expect(JSON.parse(f.stdout.text)).toMatchObject({
      status: 'ACTION_REQUIRED',
      reason: 'credential_session_unavailable',
      detail: expect.stringContaining('login keychain'),
    });
  });

  it.each([false, true])(
    'auth status --host excludes unrelated client grants (json=%s)',
    async (json) => {
      const f = fixture();
      const stateDir = f.deps.installStateDir;
      if (!stateDir) throw new Error('fixture state directory missing');
      const grant = (id: string, clientName: string) => ({
        id,
        clientId: `https://${id}.example.test/client`,
        clientName,
        softwareId: null,
        scopes: ['mcp:use'],
        resource: 'https://api.mnemonik.dev/mcp',
        createdAt: '2026-09-21T00:00:00.000Z',
        activatedAt: '2026-09-21T00:01:00.000Z',
        lastUsedAt: null,
      });
      f.deps.hostManagement = {
        stateDir,
        account: 'owner',
        grants: {
          list: async () => ({
            account: 'owner',
            grants: [
              grant('codex', 'Codex'),
              grant('grok', 'Grok'),
              grant('copilot', 'GitHub Copilot'),
            ],
          }),
          revoke: async () => undefined,
        },
      };

      expect(
        await runCli(['auth', 'status', '--host', 'codex', ...(json ? ['--json'] : [])], f.deps)
      ).toBe(0);
      expect(f.stdout.text.toLowerCase()).toContain('codex');
      expect(f.stdout.text.toLowerCase()).not.toMatch(/grok|copilot/u);
      if (json)
        expect(JSON.parse(f.stdout.text).grants.map(({ id }: { id: string }) => id)).toEqual([
          'codex',
        ]);
    }
  );

  it('maps completed maintenance target states to the documented exit codes', () => {
    expect(maintenanceExitCode([])).toBe(0);
    expect(maintenanceExitCode([{ status: 'READY' }])).toBe(0);
    expect(maintenanceExitCode([{ status: 'ACTION_REQUIRED' }])).toBe(3);
    expect(maintenanceExitCode([{ status: 'FAILED' }])).toBe(1);
  });
  it.each([
    ['install', '--json', '--non-interactive', '--accept-indexing', '--apply'],
    ['connect', 'codex', '--json', '--non-interactive'],
    ['project', 'init', '--json', '--non-interactive', '--apply'],
    ['project', 'setup', '--json', '--non-interactive', '--apply'],
    ['project', 'status', '--json', '--non-interactive'],
    [
      'project',
      'link',
      '11111111-1111-4111-8111-111111111111',
      '--json',
      '--non-interactive',
      '--apply',
    ],
    ['project', 'ensure', '--agent', '--json', '--non-interactive'],
    ['scanner', 'enable', '--json', '--non-interactive', '--accept-indexing', '--apply'],
    ['scanner', 'status', '--json', '--non-interactive'],
    ['status', '--json', '--non-interactive'],
    ['doctor', '--json', '--non-interactive'],
    ['uninstall', '--json', '--non-interactive', '--confirm'],
    ['logout', '--json', '--non-interactive'],
    ['--version'],
    ['--help'],
    ['identity', 'migrate', '--report', '--json'],
  ])('resolves %s', async (...args) => {
    const f = fixture();
    expect(await runCli(args, f.deps)).not.toBe(2);
  });

  it('keeps the private identity command out of help', async () => {
    const f = fixture();
    await runCli(['--help'], f.deps);
    expect(f.stdout.text).not.toContain('identity migrate');

    expect(await runCli(['identity', 'unknown'], f.deps)).toBe(2);
    expect(f.stderr.text).toBe(helpScreen(['identity', 'migrate']));
  });

  it('emits the reconciliation report as one JSON document', async () => {
    const f = fixture();
    expect(await runCli(['identity', 'migrate', '--report', '--json'], f.deps)).toBe(0);
    expect(f.stdout.text.trim().split('\n')).toHaveLength(1);
    expect(JSON.parse(f.stdout.text)).toMatchObject({
      status: 'reported',
      report: { schemaVersion: 1, entries: [] },
    });
  });

  it('rejects unknown commands and flags with exit 2', async () => {
    const command = fixture();
    expect(await runCli(['mystery'], command.deps)).toBe(2);
    expect(command.stderr.text).toBe(helpScreen([]));

    const flag = fixture();
    expect(await runCli(['doctor', '--mystery'], flag.deps)).toBe(2);
    expect(flag.stderr.text).toBe('Unknown flag: --mystery\n');
  });

  it.each([
    { args: ['install', '--accept-scanner', '--apply'], flag: 'accept-scanner' },
    { args: ['roots', 'list', '--accept-indexing'], flag: 'accept-indexing' },
    { args: ['roots', 'list', '--apply'], flag: 'apply' },
    { args: ['repair', '--scope', 'user'], flag: 'scope' },
    { args: ['repair', '--confirm'], flag: 'confirm' },
    { args: ['update', '--scope', 'user'], flag: 'scope' },
    { args: ['update', '--component', 'hooks'], flag: 'component' },
    { args: ['update', '--confirm'], flag: 'confirm' },
    { args: ['update', '--component', 'scanner', '--confirm'], flag: 'confirm' },
    { args: ['update', '--apply'], flag: 'apply' },
    { args: ['uninstall', '--scope', 'user'], flag: 'scope' },
    { args: ['uninstall', '--apply'], flag: 'apply' },
    { args: ['connect', 'codex', '--scope', 'user'], flag: 'scope' },
    {
      args: ['project', 'link', '11111111-1111-4111-8111-111111111111', '--owner', 'team:x'],
      flag: 'owner',
    },
    { args: ['auth', 'login', '--confirm'], flag: 'confirm' },
    { args: ['auth', 'status', '--confirm'], flag: 'confirm' },
  ])('rejects the dropped flag in $args', async ({ args, flag }) => {
    const f = fixture();
    expect(await runCli(args, f.deps)).toBe(2);
    expect(f.stderr.text).toBe(`Unknown flag: --${flag}\n`);
  });

  it.each([
    { args: ['install', '--non-interactive'], flag: '--accept-indexing' },
    { args: ['project', 'init', '--non-interactive'], flag: '--apply' },
    { args: ['scanner', 'enable', '--non-interactive'], flag: '--accept-indexing' },
    { args: ['uninstall', '--non-interactive'], flag: '--confirm' },
  ])('names a missing non-interactive consent flag', async ({ args, flag }) => {
    const f = fixture();
    expect(await runCli(args, f.deps)).toBe(3);
    expect(f.stderr.text).toContain(flag);
  });

  it('honours JSON output as one machine-readable line', async () => {
    const f = fixture();
    expect(await runCli(['scanner', 'status', '--json', '--non-interactive'], f.deps)).toBe(3);
    expect(f.stdout.text.trim().split('\n')).toHaveLength(1);
    expect(JSON.parse(f.stdout.text)).toMatchObject({
      status: 'LIMITED',
      reason: 'scanner_service_unavailable',
    });
  });

  it('doctor and scanner status emit the canonical readiness document', async () => {
    const diagnosticsRequests = vi.fn();
    vi.stubGlobal('fetch', diagnosticsRequests);
    const doctor = fixture();
    // Doctor's one request is its readiness report to the console (L-160).
    doctor.deps.grantFetch = vi.fn(async () => Response.json({ status: 'recorded' }));
    expect(await runCli(['doctor', '--json'], doctor.deps)).toBe(3);
    expect(JSON.parse(doctor.stdout.text)).toMatchObject({
      schemaVersion: 1,
      installation: {
        state: 'LIMITED',
        reasons: ['background_indexing_not_verified'],
      },
      scanner: null,
    });

    const scanner = fixture();
    scanner.deps.scannerStatus = async () => ({
      roots: ['/work'],
      exclusions: ['/work/skipped'],
      repositories: [
        { path: '/work/ready', state: 'existing_project', selected: true },
        { path: '/work/skipped', state: 'existing_project', selected: false },
      ],
    });
    expect(await runCli(['scanner', 'status', '--json'], scanner.deps)).toBe(3);
    expect(JSON.parse(scanner.stdout.text)).toMatchObject({
      schemaVersion: 1,
      installation: { state: 'LIMITED' },
      projects: [{ summary: { state: 'READY' } }, { summary: { state: 'LIMITED' } }],
    });
    expect(diagnosticsRequests).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('labels the installation summary and omits a folder that is not a project', async () => {
    const current = fixture();
    expect(await runCli(['status'], current.deps)).not.toBe(2);
    expect(current.stdout.text).toContain('Installation: ');
    // The fixture folder holds no project file, so status says nothing about one.
    expect(current.stdout.text).not.toContain('This project: ');

    const doctor = fixture();
    expect(await runCli(['doctor'], doctor.deps)).toBe(3);
    expect(doctor.stdout.text).toContain('Installation: ');
    expect(doctor.stdout.text).not.toContain('This project: ');

    const omitted = fixture();
    omitted.deps.preflight!.resolveIdentity = async () => ({
      kind: 'git_unavailable',
      detail: 'not a project',
    });
    expect(await runCli(['status'], omitted.deps)).toBe(1);
    expect(omitted.stdout.text).toContain('The scanner has not checked in yet.');
    expect(omitted.stdout.text).not.toContain('background_indexing_not_verified');
    expect(omitted.stdout.text).not.toContain('hooks are not installed.');

    const trust = fixture();
    trust.deps.codexTrustConditions = async () => [
      {
        kind: 'host_trust_pending',
        reason: 'codex_trust_pending',
        action: 'Run codex, then approve the Mnemonik hooks when it asks.',
      },
    ];
    expect(await runCli(['status'], trust.deps)).not.toBe(0);
    expect(trust.stdout.text).not.toContain('allow the Mnemonik hooks');
    expect(trust.stdout.text).not.toContain('codex_trust_pending');
  });

  it('reports a repository discovered after install as not set up with one action', async () => {
    const f = fixture();
    f.deps.scannerStatus = async () => ({
      roots: ['/work'],
      exclusions: [],
      repositories: [{ path: '/work/later', state: 'not_set_up', selected: true }],
    });
    expect(await runCli(['scanner', 'status'], f.deps)).toBe(3);
    expect(f.stdout.text).toContain(
      '/work/later  Not set up yet - mnemonik project init /work/later\n'
    );
    expect(f.stdout.text).toContain('Done.');
  });

  it('status posts its canonical document only when signed in', async () => {
    const signedIn = fixture();
    signedIn.deps.statusGeneratedAt = '2026-09-14T00:00:00.000Z';
    signedIn.deps.configuredHosts = [];
    signedIn.deps.projectHookConditions = [];
    signedIn.deps.scannerStatus = async () => ({ roots: [], exclusions: [], repositories: [] });
    signedIn.deps.grantFetch = vi.fn(async (input, init) => {
      const path = new URL(String(input)).pathname;
      expect(path).toBe('/api/v1/installations/current/readiness');
      expect(JSON.parse(String(init?.body)).readiness).toEqual(
        serializeReadiness(JSON.parse(signedIn.stdout.text))
      );
      return Response.json({ status: 'recorded' });
    });
    expect(await runCli(['status', '--json'], signedIn.deps)).not.toBe(2);
    // With no coding tool installed, the readiness upload is the only request.
    expect(signedIn.deps.grantFetch).toHaveBeenCalledOnce();

    const signedOut = fixture();
    signedOut.deps.cliAuth!.getCliBearer = async () => ({
      status: 'missing',
      reason: 'not_signed_in',
    });
    signedOut.deps.grantFetch = vi.fn();
    await runCli(['status', '--json'], signedOut.deps);
    expect(signedOut.deps.grantFetch).not.toHaveBeenCalled();
  });

  it('status says when the console has not heard from this computer because the CLI sign-in could not be used (L-166)', async () => {
    const prepare = () => {
      const f = fixture();
      f.deps.statusGeneratedAt = '2026-09-24T00:00:00.000Z';
      f.deps.configuredHosts = [];
      f.deps.projectHookConditions = [];
      f.deps.scannerStatus = async () => ({ roots: [], exclusions: [], repositories: [] });
      f.deps.grantFetch = vi.fn(async () => Response.json({ status: 'recorded' }));
      return f;
    };
    // The CLI line above it gives the step; this says what the person missed.
    const notTold =
      'CLI: signed out. Mnemonik no longer accepts its sign-in. Run mnemonik auth renew.\n' +
      'The console has not heard from this computer because the CLI sign-in could not be used.\n';

    const refused = prepare();
    refused.deps.cliAuth!.getCliBearer = async () => ({
      status: 'ACTION_REQUIRED',
      reason: 'invalid_grant',
    });
    await runCli(['status'], refused.deps);
    expect(refused.deps.grantFetch).not.toHaveBeenCalled();
    expect(refused.stdout.text).toContain('Mnemonik is installed and working.\n');
    expect(refused.stdout.text.endsWith(notTold)).toBe(true);

    const usable = prepare();
    await runCli(['status'], usable.deps);
    expect(usable.deps.grantFetch).toHaveBeenCalledOnce();
    expect(usable.stdout.text).not.toContain('has not heard');
    expect(usable.stdout.text).not.toContain('auth renew');

    // A credential file other users can read is refused, and status says so
    // with the store's own words instead of reading as healthy (L-131).
    const exposed = prepare();
    exposed.deps.cliAuth!.getCliBearer = async () => {
      throw Object.assign(new Error('weak_permissions'), {
        name: 'CredentialError',
        reason: 'weak_permissions',
      });
    };
    await runCli(['status'], exposed.deps);
    expect(exposed.deps.grantFetch).not.toHaveBeenCalled();
    expect(
      exposed.stdout.text.endsWith(
        'A Mnemonik credential file can be read by other users on this computer.\n' +
          'Set that file to owner-only access, then run mnemonik status again.\n'
      )
    ).toBe(true);
    expect(exposed.stdout.text).not.toContain('has not heard');

    // --json stays the document alone.
    const json = prepare();
    json.deps.cliAuth!.getCliBearer = refused.deps.cliAuth!.getCliBearer;
    await runCli(['status', '--json'], json.deps);
    expect(() => JSON.parse(json.stdout.text)).not.toThrow();
  });

  it('doctor reports the running CLI version to the console and keeps its --json unchanged (L-160)', async () => {
    const signedIn = fixture();
    signedIn.deps.statusGeneratedAt = '2026-09-23T05:35:00.000Z';
    signedIn.deps.configuredHosts = [];
    signedIn.deps.projectHookConditions = [];
    signedIn.deps.scannerStatus = async () => ({ roots: [], exclusions: [], repositories: [] });
    let posted: { versions?: { cli?: string } } | undefined;
    signedIn.deps.grantFetch = vi.fn(async (input, init) => {
      expect(new URL(String(input)).pathname).toBe('/api/v1/installations/current/readiness');
      posted = JSON.parse(String(init?.body)).readiness;
      return Response.json({ status: 'recorded' });
    });
    const code = await runCli(['doctor', '--json'], signedIn.deps);
    expect(code).not.toBe(2);
    expect(signedIn.deps.grantFetch).toHaveBeenCalledOnce();
    expect(isReadinessDocument(posted)).toBe(true);
    const running = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8')
    ) as { version: string };
    expect(posted?.versions?.cli).toBe(running.version);
    const printed = JSON.parse(signedIn.stdout.text) as Record<string, unknown>;
    expect(printed).not.toHaveProperty('versions');
    expect(printed).toHaveProperty('installation');

    // A refused upload changes nothing doctor printed or returned.
    const refused = fixture();
    refused.deps.statusGeneratedAt = '2026-09-23T05:35:00.000Z';
    refused.deps.configuredHosts = [];
    refused.deps.projectHookConditions = [];
    refused.deps.scannerStatus = async () => ({ roots: [], exclusions: [], repositories: [] });
    refused.deps.grantFetch = vi.fn(async () => new Response('{}', { status: 500 }));
    expect(await runCli(['doctor', '--json'], refused.deps)).toBe(code);
    expect(refused.stdout.text).toBe(signedIn.stdout.text);
    expect(refused.stderr.text).toBe('');

    const signedOut = fixture();
    signedOut.deps.cliAuth!.getCliBearer = async () => ({
      status: 'missing',
      reason: 'not_signed_in',
    });
    signedOut.deps.grantFetch = vi.fn();
    await runCli(['doctor', '--json'], signedOut.deps);
    expect(signedOut.deps.grantFetch).not.toHaveBeenCalled();
  });

  it('status keeps the development marker out of its readiness upload', async () => {
    vi.stubEnv('MNEMONIK_DEV_RELEASE_DIR', '/tmp/mnemonik-dev-release');
    const f = fixture();
    f.deps.statusGeneratedAt = '2026-09-15T00:00:00.000Z';
    f.deps.configuredHosts = [];
    f.deps.projectHookConditions = [];
    f.deps.scannerStatus = async () => ({ roots: [], exclusions: [], repositories: [] });
    let posted: unknown;
    f.deps.grantFetch = vi.fn(async (input, init) => {
      expect(new URL(String(input)).pathname).toBe('/api/v1/installations/current/readiness');
      posted = JSON.parse(String(init?.body)).readiness;
      return Response.json({ status: 'recorded' });
    });

    expect(await runCli(['status', '--json'], f.deps)).not.toBe(2);
    expect(JSON.parse(f.stdout.text)).toHaveProperty('devReleaseSource', true);
    expect(posted).not.toHaveProperty('devReleaseSource');
    expect(isReadinessDocument(posted)).toBe(true);
  });

  it.each(['repair', 'update'])(
    '%s posts after its terminal result and a refusal changes nothing it printed',
    async (command) => {
      const f = fixture();
      f.deps.configuredHosts = [];
      f.deps.projectHookConditions = [];
      f.deps.scannerStatus = async () => ({ roots: [], exclusions: [], repositories: [] });
      f.deps.grantFetch = vi.fn(async (input) => {
        const path = new URL(String(input)).pathname;
        if (path === '/api/v1/auth/grants')
          return Response.json({ account: 'owner', deviceInstallationId: 'device', grants: [] });
        expect(path).toBe('/api/v1/installations/current/readiness');
        return new Response('{}', { status: 500 });
      });
      const args =
        command === 'update' ? [command, '--host', 'codex', '--json'] : [command, '--json'];
      const code = await runCli(args, f.deps);
      expect(code).toBe(command === 'repair' ? 0 : 3);
      expect(JSON.parse(f.stdout.text)).toMatchObject(
        command === 'repair'
          ? { status: 'READY', targets: [], remaining: { installation: { state: 'READY' } } }
          : { status: 'ACTION_REQUIRED', reason: 'no_recorded_targets' }
      );
      expect(f.stderr.text).toBe('');
      expect(f.deps.grantFetch).toHaveBeenCalledOnce();
    }
  );

  it.each([
    ['current', false],
    ['failed', true],
  ] as const)(
    'a full automatic update records its result (%s) and reports it with the machine',
    async (result, foreignLauncher) => {
      const f = fixture();
      f.deps.configuredHosts = [];
      f.deps.projectHookConditions = [];
      const stateDir = f.deps.installStateDir!;
      mkdirSync(stateDir, { recursive: true });
      if (foreignLauncher) {
        // Something that is not Mnemonik's owns the launcher path: the update stops.
        mkdirSync(join(f.deps.home!, '.local', 'bin'), { recursive: true });
        writeFileSync(join(f.deps.home!, '.local', 'bin', 'mnemonik'), '#!/bin/sh\n');
      }
      let posted: { versions?: { update?: unknown } } | undefined;
      f.deps.grantFetch = vi.fn(async (input, init) => {
        expect(new URL(String(input)).pathname).toBe('/api/v1/installations/current/readiness');
        posted = JSON.parse(String(init?.body)).readiness;
        return Response.json({ status: 'recorded' });
      });
      const before = Date.now();
      await runCli(['update', '--automatic'], f.deps);
      const saved = JSON.parse(readFileSync(join(stateDir, 'update-check.json'), 'utf8'));
      expect(saved.result).toBe(result);
      expect(Date.parse(saved.checkedAt)).toBeGreaterThanOrEqual(before - 1000);
      expect(isReadinessDocument(posted)).toBe(true);
      expect(posted?.versions?.update).toEqual(saved);
      expect(f.stdout.text + f.stderr.text).toBe('');
    }
  );

  it.each([
    ['paused for consent', 'scanner_consent_required'],
    ['holding a scanner update for consent', 'scanner_update_consent_required'],
  ])(
    'automatic update records a scanner %s in the readiness report, silently',
    async (_state, reason) => {
      const f = fixture();
      f.deps.configuredHosts = [];
      f.deps.projectHookConditions = [];
      f.deps.scannerDisclosureVersion = async () => '2026.09.2';
      const stateDir = f.deps.installStateDir!;
      mkdirSync(join(stateDir, 'scanner'), { recursive: true });
      writeFileSync(
        join(stateDir, 'scanner/state.json'),
        JSON.stringify({
          config: { roots: [], exclusions: [] },
          consent: { userId: 'owner', roots: [], exclusions: [], disclosureVersion: '2026.09.1' },
          paused: reason === 'scanner_consent_required',
          pauseIntervals: [],
        })
      );
      writeFileSync(
        join(stateDir, 'scanner/status.json'),
        JSON.stringify({
          recordedAt: Date.now(),
          snapshot: {
            version: '1.2.3',
            lifecycle:
              reason === 'scanner_consent_required'
                ? { state: 'paused', reason: 'consent_required', pid: null, pauseIntervals: [] }
                : { state: 'running', reason: 'started', pid: process.pid, pauseIntervals: [] },
            heartbeat: { lastSuccess: Date.now() },
            roots: [],
            exclusions: [],
          },
        })
      );
      let posted: { installation?: { state: string; reasons: string[]; actions: string[] } } = {};
      f.deps.grantFetch = vi.fn(async (input, init) => {
        expect(new URL(String(input)).pathname).toBe('/api/v1/installations/current/readiness');
        posted = JSON.parse(String(init?.body)).readiness;
        return Response.json({ status: 'recorded' });
      });
      await runCli(['update', '--host', 'codex', '--automatic'], f.deps);
      expect(isReadinessDocument(posted)).toBe(true);
      // Paused, the scanner is not indexing: that needs the person. Holding an
      // update, the running scanner keeps indexing: the machine is ready and the
      // console shows it Active with the step (L-110: status says what is true).
      expect(posted.installation?.state).toBe(
        reason === 'scanner_consent_required' ? 'ACTION_REQUIRED' : 'READY'
      );
      expect(posted.installation?.reasons).toContain(reason);
      expect(posted.installation?.reasons).not.toContain('scanner_paused');
      // The command an agent runs for the person: it starts the browser approval.
      expect(posted.installation?.actions).toContain('mnemonik update');
      expect(f.stdout.text + f.stderr.text).toBe('');
    }
  );

  it('automatic update reports unverified scanner coverage after failure without terminal output', async () => {
    const f = fixture();
    f.deps.configuredHosts = [];
    f.deps.projectHookConditions = [];
    let posted: unknown;
    f.deps.grantFetch = vi.fn(async (input, init) => {
      expect(new URL(String(input)).pathname).toBe('/api/v1/installations/current/readiness');
      posted = JSON.parse(String(init?.body)).readiness;
      return Response.json({ status: 'recorded' });
    });
    expect(await runCli(['update', '--host', 'codex', '--automatic'], f.deps)).toBe(3);
    expect(f.deps.grantFetch).toHaveBeenCalledOnce();
    expect(isReadinessDocument(posted)).toBe(true);
    expect(posted).toMatchObject({
      installation: {
        state: 'LIMITED',
        reasons: ['background_indexing_not_verified'],
      },
    });
    expect(f.stdout.text + f.stderr.text).toBe('');
  });
});

it('auth login signs in without starting installation', async () => {
  const { deps, stdout } = fixture();
  let signedIn = false;
  deps.cliAuth!.getCliBearer = async () =>
    signedIn ? 'access-token' : { status: 'missing', reason: 'not_signed_in' };
  deps.cliAuth!.signIn = async () => {
    signedIn = true;
  };
  deps.preflight!.fetch = async () => {
    throw Error('must not install');
  };
  deps.cliAuth!.accountEmail = createCliAuth({
    resource: 'https://api.example.test/',
    fetch: async (url) => {
      expect(String(url)).toBe('https://api.example.test/api/v1/auth/grants');
      return new Response(
        JSON.stringify({ account: 'owner', email: 'owner@example.test', grants: [] })
      );
    },
  }).accountEmail;
  expect(await runCli(['auth', 'login'], deps)).toBe(0);
  expect(signedIn).toBe(true);
  expect(stdout.text).toContain('Signed in as owner@example.test');
  expect(stdout.text).not.toContain('Installation');
});

it('auth login keeps a valid credential without reopening an install session', async () => {
  const { deps } = fixture();
  const signIn = vi.fn(async () => {});
  deps.cliAuth = {
    getCliBearer: async () => 'valid-cli-bearer',
    signIn,
    logout: async () => {},
  };
  deps.grantFetch = vi.fn(async () => {
    throw new Error('must not inspect or create an install session');
  });

  expect(await runCli(['auth', 'login'], deps)).toBe(0);
  expect(signIn).not.toHaveBeenCalled();
  expect(deps.grantFetch).not.toHaveBeenCalled();
});

it('forced install reopen reports an active session without starting authorization', async () => {
  const { deps, stdout } = fixture();
  const expiresAt = '2026-09-13T02:19:01.000Z';
  const signIn = vi.fn(async () => {});
  deps.cliAuth = {
    getCliBearer: async () => 'valid-cli-bearer',
    signIn,
    logout: async () => {},
  };
  deps.grantFetch = vi.fn(async (input) => {
    expect(new URL(String(input)).pathname).toBe('/api/v1/install-sessions/current');
    return Response.json({ id: 'session-1', expires_at: expiresAt });
  });

  expect(await runCli(['auth', 'login', '--reopen-install'], deps)).toBe(0);
  expect(stdout.text).toContain(
    `An install session is already open until ${expiresAt}; run the install again`
  );
  expect(signIn).not.toHaveBeenCalled();
  expect(deps.grantFetch).toHaveBeenCalledOnce();
});

/** A stand-in for the editor's own login command: it prints one authorize URL and listens. */
async function fakeEditor(
  state: string,
  options: { origin?: string; exitOnCallback?: boolean } = {}
) {
  const { createServer } = await import('node:http');
  const { PassThrough } = await import('node:stream');
  const { EventEmitter } = await import('node:events');
  const received: string[] = [];
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdout,
    stderr: new PassThrough(),
    kill: () => true,
  });
  const server = createServer((request, response) => {
    received.push(request.url ?? '');
    response.writeHead(204);
    response.end(() => {
      if (options.exitOnCallback !== false) child.emit('close', 0);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const authorizeUrl = `${options.origin ?? 'https://auth.mnemonik.ai'}/oauth/authorize?client_id=codex&state=${state}`;
  return {
    received,
    authorizeUrl,
    callbackUrl: `http://127.0.0.1:${port}/callback?code=editor-code&state=${state}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    spawn: (() => {
      stdout.write(`Open this URL to sign in:\n${authorizeUrl}\n`);
      return child;
    }) as unknown as NonNullable<CliDependencies['editorLogin']>['spawn'],
  };
}

/** The server's listing of this machine's sign-ins: none for any coding tool yet. */
const noSignInsHere = (async () =>
  Response.json({
    account: 'owner',
    deviceInstallationId: 'c8553445-83f4-47f6-a84d-4eb7804eb6e6',
    grants: [],
  })) as typeof fetch;

async function readyCodexHome(deps: CliDependencies) {
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  deps.grantFetch ??= noSignInsHere;
  await mkdir(join(deps.home as string, '.codex'), { recursive: true });
  await writeFile(
    join(deps.home as string, '.codex/config.toml'),
    '[mcp_servers.mnemonik]\nenabled = true\n'
  );
}

it('connect signs codex in on a machine the browser cannot reach', async () => {
  const { deps, stdout } = fixture();
  await readyCodexHome(deps);
  const state = 'state-connect-signs-in';
  const editor = await fakeEditor(state);
  try {
    deps.editorLogin = {
      spawn: editor.spawn,
      sleep: async () => undefined,
      fetch: (async (input: unknown, init?: { headers?: Record<string, string> }) => {
        const url = String(input);
        if (!url.includes('/api/v1/auth/editor-callback/')) return globalThis.fetch(url);
        expect(url).toContain(state);
        expect(init?.headers?.authorization).toBe('Bearer access-token');
        return Response.json({ url: editor.callbackUrl });
      }) as typeof fetch,
    };
    expect(await runCli(['connect', 'codex'], deps)).toBe(0);
    expect(stdout.text).toBe(
      'Open this link to sign in:\n' + `${editor.authorizeUrl}\n` + 'Codex MCP: authorized.\n'
    );
    expect(editor.received).toEqual([`/callback?code=editor-code&state=${state}`]);
  } finally {
    await editor.close();
  }
});

// An agent runs connect for the person, often with --json and never on a
// terminal: it gets the link to hand over first, then the outcome.
it('connect --json signs codex in too: the link first, as its own line, then the outcome', async () => {
  const { deps, stdout } = fixture();
  await readyCodexHome(deps);
  const state = 'state-connect-json-link';
  const editor = await fakeEditor(state);
  try {
    deps.editorLogin = {
      spawn: editor.spawn,
      sleep: async () => undefined,
      fetch: (async (input: unknown) => {
        const url = String(input);
        if (!url.includes('/api/v1/auth/editor-callback/')) return globalThis.fetch(url);
        return Response.json({ url: editor.callbackUrl });
      }) as typeof fetch,
    };
    expect(await runCli(['connect', 'codex', '--json'], deps)).toBe(0);
    const lines = stdout.text
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toEqual([
      {
        status: 'SIGN_IN_LINK',
        url: editor.authorizeUrl,
        reason:
          'Give this link to the person to authorize Codex MCP. This command finishes when they do.',
      },
      { status: 'READY', reason: 'Codex MCP: authorized.' },
    ]);
  } finally {
    await editor.close();
  }
});

it('connect reports an unapproved sign-in and how to try again', async () => {
  const { deps, stdout } = fixture();
  await readyCodexHome(deps);
  const state = 'state-connect-never-approved';
  const editor = await fakeEditor(state);
  try {
    deps.editorLogin = {
      spawn: editor.spawn,
      sleep: async () => undefined,
      timeoutMs: 0,
      fetch: (async () => new Response('{}', { status: 404 })) as typeof fetch,
    };
    expect(await runCli(['connect', 'codex'], deps)).toBe(1);
    expect(stdout.text).toBe(
      'Open this link to sign in:\n' +
        `${editor.authorizeUrl}\n` +
        'Codex MCP was not authorized in time. Run mnemonik connect codex to try again.\n'
    );
    expect(editor.received).toEqual([]);
  } finally {
    await editor.close();
  }
});

const CODEX_INSTRUCTIONS =
  'Codex MCP: not authorized.\n' +
  'Codex CLI        run codex mcp login mnemonik\n' +
  'Codex Desktop    open Settings, Plugins, MCPs, then Authenticate\n';

it('connect stops waiting when the editor keeps running after its callback', async () => {
  const { deps, stdout } = fixture();
  await readyCodexHome(deps);
  const state = 'state-connect-editor-lingers';
  const editor = await fakeEditor(state, { exitOnCallback: false });
  try {
    deps.editorLogin = {
      spawn: editor.spawn,
      sleep: async () => undefined,
      timeoutMs: 1500,
      fetch: (async (input: unknown) => {
        const url = String(input);
        if (!url.includes('/api/v1/auth/editor-callback/')) return globalThis.fetch(url);
        return Response.json({ url: editor.callbackUrl });
      }) as typeof fetch,
    };
    expect(await runCli(['connect', 'codex'], deps)).toBe(3);
    expect(editor.received).toHaveLength(1);
    expect(stdout.text).toBe(
      `Open this link to sign in:\n${editor.authorizeUrl}\n${CODEX_INSTRUCTIONS}`
    );
  } finally {
    await editor.close();
  }
});

it('connect ignores an authorize URL that is not this server', async () => {
  const { deps, stdout } = fixture();
  await readyCodexHome(deps);
  const editor = await fakeEditor('state-connect-foreign-origin', {
    origin: 'https://auth.mnemonik.ai.evil.example',
  });
  try {
    deps.editorLogin = {
      spawn: editor.spawn,
      sleep: async () => undefined,
      fetch: (() => {
        throw new Error('the CLI must not poll for a foreign authorize URL');
      }) as typeof fetch,
    };
    expect(await runCli(['connect', 'codex'], deps)).toBe(3);
    expect(stdout.text).toBe(CODEX_INSTRUCTIONS);
  } finally {
    await editor.close();
  }
});

it('connect refuses to deliver a callback that is not a loopback address', async () => {
  const { deps, stdout } = fixture();
  await readyCodexHome(deps);
  const state = 'state-connect-offsite-callback';
  const editor = await fakeEditor(state);
  const requested: string[] = [];
  try {
    deps.editorLogin = {
      spawn: editor.spawn,
      sleep: async () => undefined,
      timeoutMs: 1500,
      fetch: (async (input: unknown) => {
        requested.push(String(input));
        return requested.length > 1
          ? new Response(null, { status: 204 })
          : Response.json({ url: `https://evil.example/callback?code=stolen&state=${state}` });
      }) as typeof fetch,
    };
    expect(await runCli(['connect', 'codex'], deps)).toBe(3);
    // The offsite callback is never requested at all.
    expect(requested).toHaveLength(1);
    expect(editor.received).toEqual([]);
    expect(stdout.text).toBe(
      `Open this link to sign in:\n${editor.authorizeUrl}\n${CODEX_INSTRUCTIONS}`
    );
  } finally {
    await editor.close();
  }
});

it('connect reports local editor setup consistently in plain text and JSON', async () => {
  const { mkdir, mkdtemp, readFile, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = await mkdtemp(join(tmpdir(), 'connect-host-'));
  const config = join(home, '.codex/config.toml');
  try {
    const { deps, stdout } = fixture();
    deps.home = home;
    deps.grantFetch = noSignInsHere;
    const { EventEmitter } = await import('node:events');
    // An editor with no login command on this machine keeps its own instructions.
    deps.editorLogin = {
      spawn: (() => {
        const child = Object.assign(new EventEmitter(), { kill: () => true });
        setTimeout(() => child.emit('error', new Error('ENOENT')), 0);
        return child;
      }) as unknown as NonNullable<CliDependencies['editorLogin']>['spawn'],
    };
    expect(await runCli(['connect', 'codex'], deps)).toBe(3);
    expect(stdout.text).toBe(
      'Codex MCP: not set up on this computer.\nRun mnemonik install to set it up again.\n'
    );
    await expect(readFile(config)).rejects.toMatchObject({ code: 'ENOENT' });

    await mkdir(join(home, '.codex'));
    await writeFile(config, '[mcp_servers.mnemonik]\nenabled = true\n');
    stdout.text = '';
    expect(await runCli(['connect', 'codex'], deps)).toBe(3);
    expect(stdout.text).toBe(
      'Codex MCP: not authorized.\n' +
        'Codex CLI        run codex mcp login mnemonik\n' +
        'Codex Desktop    open Settings, Plugins, MCPs, then Authenticate\n'
    );

    stdout.text = '';
    expect(await runCli(['connect', 'codex', '--json'], deps)).toBe(3);
    expect(JSON.parse(stdout.text)).toEqual({
      status: 'ACTION_REQUIRED',
      reason: 'Codex MCP: not authorized.',
      actions: [
        'Codex CLI        run codex mcp login mnemonik',
        'Codex Desktop    open Settings, Plugins, MCPs, then Authenticate',
      ],
      mcp: {
        state: 'not_authorized',
        reason: 'never_authorized',
        server: 'never_authorized',
        lastUsedAt: null,
      },
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

// L-182: Cursor on the Mac opens this Linux machine over SSH. Its sign-in is
// bound to the Mac's installation; this machine only runs its hooks.
describe('connect with the editor signed in on another machine', () => {
  const HERE = 'c8553445-83f4-47f6-a84d-4eb7804eb6e6';
  const MAC = '9b7404c8-6e39-46bb-a4b4-f2d7fdabf06a';
  const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
  const cursorGrant = (
    installation: string,
    lastUsed: string,
    clientName = 'Cursor',
    status?: 'connected' | 'disconnected' | 'expired'
  ) => ({
    ...(status ? { status } : {}),
    id: `${clientName}-${installation}`,
    clientId: 'nc7RI7SR2S3N1kzpaNqRF3kBRrWVASBzQ0oCrNv0G60',
    clientName,
    softwareId: null,
    scopes: ['mcp:use'],
    resource: 'https://api.mnemonik.dev/mcp',
    deviceInstallationId: installation,
    createdAt: '2026-09-21T04:32:15.890Z',
    activatedAt: '2026-09-21T04:32:15.890Z',
    lastUsedAt: lastUsed,
  });

  async function connect(host: 'cursor' | 'claude-code', grants: unknown[], args: string[] = []) {
    const { mkdir, writeFile } = await import('node:fs/promises');
    const { deps, stdout } = fixture();
    const declared = JSON.stringify({
      mcpServers: { mnemonik: { url: 'https://api.mnemonik.dev/mcp' } },
    });
    if (host === 'cursor') {
      await mkdir(join(deps.home!, '.cursor'), { recursive: true });
      await writeFile(join(deps.home!, '.cursor/mcp.json'), declared);
    } else await writeFile(join(deps.home!, '.claude.json'), declared);
    deps.grantFetch = vi.fn(async (input: unknown) => {
      expect(new URL(String(input)).pathname).toBe('/api/v1/auth/grants');
      return Response.json({ deviceInstallationId: HERE, account: 'owner', grants });
    }) as typeof fetch;
    const code = await runCli(['connect', host, ...args], deps);
    return { code, stdout: stdout.text };
  }
  const connectCursor = (grants: unknown[], args: string[] = []) => connect('cursor', grants, args);

  it('says Cursor MCP is authorized on another of your computers, and exits 0', async () => {
    const grants = [
      cursorGrant(HERE, hoursAgo(50), 'Cursor', 'expired'),
      cursorGrant(MAC, hoursAgo(3)),
    ];
    expect(await connectCursor(grants)).toEqual({
      code: 0,
      stdout: 'Cursor MCP: authorized in Cursor on another of your computers.\n',
    });
    const json = await connectCursor(grants, ['--json']);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual({
      status: 'READY',
      reason: 'Cursor MCP: authorized in Cursor on another of your computers.',
      mcp: {
        state: 'authorized_elsewhere',
        server: 'authorized_elsewhere',
        // Cursor's settings are on the computer it runs on.
        stored: { state: 'unreadable', expiresAt: null, reason: 'not_on_this_computer' },
        lastUsedAt: expect.any(String),
      },
    });
  });

  it('a valid authorization there, idle for two days, is still authorized: nothing to do', async () => {
    expect(await connectCursor([cursorGrant(MAC, hoursAgo(48))])).toEqual({
      code: 0,
      stdout: 'Cursor MCP: authorized in Cursor on another of your computers.\n',
    });
  });

  it('still asks for Authenticate when the authorization there no longer works', async () => {
    expect(await connectCursor([cursorGrant(MAC, hoursAgo(3), 'Cursor', 'expired')])).toEqual({
      code: 3,
      stdout:
        'Cursor MCP: not authorized.\n' +
        'Cursor Desktop   open Grok Build, Customize, MCPs, then Authenticate\n',
    });
  });

  it('Claude Code is authorized where its hooks run: connect still asks for it here', async () => {
    const grants = [
      cursorGrant(HERE, hoursAgo(50), 'Claude Code', 'disconnected'),
      cursorGrant(MAC, hoursAgo(3), 'Claude Code'),
    ];
    const result = await connect('claude-code', grants);
    expect(result.code).toBe(3);
    expect(result.stdout).toBe(
      'Claude Code MCP: not authorized. Its authorization on this computer was revoked or has expired.\n' +
        'Claude Code      type /mcp, choose mnemonik, then Authenticate\n'
    );
  });
});

// 2026-09-28: after 45 hours away, connect told a person whose Claude Code was
// signed in to sign in again. A valid sign-in here is done.
describe('connect with the coding tool already signed in on this machine', () => {
  const HERE = 'c8553445-83f4-47f6-a84d-4eb7804eb6e6';
  const signIn = (
    clientName: string,
    status: 'connected' | 'disconnected' | 'expired' | 'incomplete',
    lastUsedAt: string | null
  ) => ({
    id: `${clientName}-${status}`,
    clientId: 'https://claude.ai/oauth/claude-code-client-metadata',
    clientName,
    softwareId: null,
    scopes: ['mcp:use'],
    resource: 'https://api.mnemonik.dev/mcp',
    deviceInstallationId: HERE,
    createdAt: '2026-09-21T04:32:15.890Z',
    activatedAt: status === 'incomplete' ? null : '2026-09-21T04:32:15.890Z',
    lastUsedAt,
    status,
  });

  async function connect(host: 'claude-code' | 'codex', grants: unknown[], args: string[] = []) {
    const { mkdir, writeFile } = await import('node:fs/promises');
    const { deps, stdout } = fixture();
    if (host === 'codex') {
      await mkdir(join(deps.home!, '.codex'), { recursive: true });
      await writeFile(
        join(deps.home!, '.codex/config.toml'),
        '[mcp_servers.mnemonik]\nenabled = true\n'
      );
    } else
      await writeFile(
        join(deps.home!, '.claude.json'),
        JSON.stringify({ mcpServers: { mnemonik: { url: 'https://api.mnemonik.dev/mcp' } } })
      );
    const asked: string[] = [];
    deps.grantFetch = vi.fn(async (input: unknown) => {
      asked.push(`${new URL(String(input)).pathname}${new URL(String(input)).search}`);
      return Response.json({ deviceInstallationId: HERE, account: 'owner', grants });
    }) as typeof fetch;
    deps.editorLogin = {
      spawn: (() => {
        throw new Error('a signed-in coding tool must not be signed in again');
      }) as unknown as NonNullable<CliDependencies['editorLogin']>['spawn'],
    };
    const code = await runCli(['connect', host, ...args], deps);
    return { code, stdout: stdout.text, asked };
  }

  it('Claude Code authorized, last renewed 45 hours ago: says so and exits 0', async () => {
    const lastUsed = new Date(Date.now() - 45 * 3_600_000).toISOString();
    const result = await connect('claude-code', [signIn('Claude Code', 'connected', lastUsed)]);
    expect(result).toMatchObject({ code: 0, stdout: 'Claude Code MCP: authorized.\n' });
    expect(result.asked).toContain('/api/v1/auth/grants?installation=current');
    const json = await connect(
      'claude-code',
      [signIn('Claude Code', 'connected', lastUsed)],
      ['--json']
    );
    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual({
      status: 'READY',
      reason: 'Claude Code MCP: authorized.',
      mcp: { state: 'authorized', server: 'authorized', lastUsedAt: lastUsed },
    });
  });

  it('Codex authorized here: no second authorization', async () => {
    const result = await connect('codex', [signIn('Codex', 'connected', null)]);
    expect(result).toMatchObject({ code: 0, stdout: 'Codex MCP: authorized.\n' });
  });

  // 2026-10-12: an outage emptied Claude Code's stored authorization while the
  // server's grant stayed valid, and connect said it was signed in.
  describe('held to what Claude Code itself stores', () => {
    const declaration = {
      type: 'http',
      url: 'https://api.mnemonik.dev/mcp',
      headers: { 'x-mnemonik-installation-id': HERE },
    };
    const KEY = 'mnemonik|7aea917cc798c31f';
    async function connectStored(entry: Record<string, unknown>, args: string[] = []) {
      const { mkdir, writeFile } = await import('node:fs/promises');
      const { deps, stdout } = fixture();
      await writeFile(
        join(deps.home!, '.claude.json'),
        JSON.stringify({ mcpServers: { mnemonik: declaration } })
      );
      await mkdir(join(deps.home!, '.claude'), { recursive: true });
      await writeFile(
        join(deps.home!, '.claude/.credentials.json'),
        JSON.stringify({ mcpOAuth: { [KEY]: { serverName: 'mnemonik', ...entry } } })
      );
      deps.claudeCodeStore = { platform: 'linux', env: {} };
      const lastUsed = new Date(Date.now() - 45 * 3_600_000).toISOString();
      deps.grantFetch = vi.fn(async () =>
        Response.json({
          deviceInstallationId: HERE,
          account: 'owner',
          grants: [signIn('Claude Code', 'connected', lastUsed)],
        })
      ) as typeof fetch;
      deps.editorLogin = {
        spawn: (() => {
          throw new Error('connect never signs Claude Code in from a terminal');
        }) as unknown as NonNullable<CliDependencies['editorLogin']>['spawn'],
      };
      const code = await runCli(['connect', 'claude-code', ...args], deps);
      return { code, stdout: stdout.text };
    }

    it('authorized: a stored access token that has not expired', async () => {
      expect(
        await connectStored({ accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() + 3e6 })
      ).toEqual({ code: 0, stdout: 'Claude Code MCP: authorized.\n' });
    });

    it('access expired but renewable: authorized, as Claude Code renews it itself', async () => {
      const entry = { accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() - 3e6 };
      expect(await connectStored(entry)).toEqual({
        code: 0,
        stdout: 'Claude Code MCP: authorized.\n',
      });
      const json = await connectStored(entry, ['--json']);
      expect(JSON.parse(json.stdout)).toMatchObject({
        status: 'READY',
        mcp: { state: 'authorized', stored: { state: 'renewable', expiresAt: expect.any(String) } },
      });
    });

    it('nothing stored: not authorized, whatever the server holds; the step is /mcp', async () => {
      const result = await connectStored({ accessToken: '', clientId: 'client' });
      expect(result).toEqual({
        code: 3,
        stdout:
          'Claude Code MCP: not authorized. Claude Code no longer holds the authorization Mnemonik lists for this computer.\n' +
          'Claude Code      type /mcp, choose mnemonik, then Authenticate\n',
      });
      const json = await connectStored({ accessToken: '' }, ['--json']);
      expect(JSON.parse(json.stdout)).toEqual({
        status: 'ACTION_REQUIRED',
        reason:
          'Claude Code MCP: not authorized. Claude Code no longer holds the authorization Mnemonik lists for this computer.',
        actions: ['Claude Code      type /mcp, choose mnemonik, then Authenticate'],
        mcp: {
          state: 'not_authorized',
          reason: 'not_held',
          server: 'authorized',
          stored: { state: 'missing', expiresAt: null },
          lastUsedAt: null,
        },
      });
      expect(json.stdout).not.toMatch(/accessToken|refreshToken/u);
    });

    it('a Keychain locked over SSH: Mnemonik lists it, the copy here could not be checked, and why', async () => {
      const { deps, stdout } = fixture();
      await (
        await import('node:fs/promises')
      ).writeFile(
        join(deps.home!, '.claude.json'),
        JSON.stringify({ mcpServers: { mnemonik: declaration } })
      );
      deps.claudeCodeStore = {
        platform: 'darwin',
        env: { USER: 'owner' },
        keychain: async () => ({ code: 36, stdout: '' }),
      };
      deps.grantFetch = vi.fn(async () =>
        Response.json({
          deviceInstallationId: HERE,
          account: 'owner',
          grants: [signIn('Claude Code', 'connected', null)],
        })
      ) as typeof fetch;
      expect(await runCli(['connect', 'claude-code'], deps)).toBe(0);
      expect(stdout.text).toBe(
        "Claude Code MCP: Mnemonik lists it as authorized. Claude Code's copy on this computer could not be checked because the macOS Keychain is locked in this session, as it is over SSH. Run mnemonik status in Terminal on the Mac to check it.\n"
      );
    });
  });

  it('only a revoked or expired authorization here: Claude Code is asked to authorize inside Claude Code', async () => {
    const result = await connect('claude-code', [
      signIn('Claude Code', 'disconnected', null),
      signIn('Claude Code', 'expired', null),
    ]);
    expect(result).toMatchObject({
      code: 3,
      stdout:
        'Claude Code MCP: not authorized. Its authorization on this computer was revoked or has expired.\n' +
        'Claude Code      type /mcp, choose mnemonik, then Authenticate\n',
    });
  });
});

describe('consent for removal and deletion', () => {
  const projectId = '22222222-2222-4222-8222-222222222222';

  async function watched() {
    const { mkdir, writeFile } = await import('node:fs/promises');
    const f = fixture();
    const stateDir = f.deps.installStateDir!;
    const root = join(f.deps.home!, 'Projects', 'app');
    await mkdir(join(stateDir, 'scanner'), { recursive: true });
    await mkdir(root, { recursive: true });
    await writeFile(
      join(stateDir, 'scanner/state.json'),
      JSON.stringify({ config: { roots: [root], exclusions: [] } })
    );
    const roots = async () => {
      const { readFile } = await import('node:fs/promises');
      return (
        JSON.parse(await readFile(join(stateDir, 'scanner/state.json'), 'utf8')) as {
          config: { roots: string[] };
        }
      ).config.roots;
    };
    return { ...f, root, roots };
  }

  it('remove --json without --apply asks for the flag and removes nothing', async () => {
    const f = await watched();
    f.deps.grantFetch = vi.fn();
    expect(await runCli(['remove', f.root, '--json'], f.deps)).toBe(3);
    expect(JSON.parse(f.stdout.text)).toMatchObject({
      status: 'action_required',
      flag: '--apply',
    });
    expect(await f.roots()).toEqual([f.root]);
    expect(f.deps.grantFetch).not.toHaveBeenCalled();
  });

  it('remove --non-interactive --apply removes the folder as before', async () => {
    const f = await watched();
    f.deps.grantFetch = vi.fn(async (input) => {
      expect(new URL(String(input)).pathname).toBe('/api/v1/scanner-consent/current');
      return Response.json({ consent: { roots: [] } });
    });
    expect(await runCli(['remove', f.root, '--non-interactive', '--apply'], f.deps)).toBe(0);
    expect(f.stdout.text).toContain('✓ app is no longer connected.');
    expect(await f.roots()).toEqual([]);
  });

  it('data delete --json without --confirm asks for the flag and sends nothing', async () => {
    const f = fixture();
    f.deps.grantFetch = vi.fn();
    expect(await runCli(['data', 'delete', '--project', projectId, '--json'], f.deps)).toBe(3);
    expect(JSON.parse(f.stdout.text)).toMatchObject({
      status: 'action_required',
      flag: '--confirm',
    });
    expect(f.deps.grantFetch).not.toHaveBeenCalled();
  });

  it('data delete asks first and deletes nothing unless the answer is yes', async () => {
    const f = fixture();
    f.deps.grantFetch = vi.fn();
    f.deps.input = Readable.from('no\n');
    expect(await runCli(['data', 'delete', '--project', projectId], f.deps)).toBe(130);
    expect(f.stdout.text).toBe(
      `This deletes everything background indexing has sent for ${projectId} from your account. Type yes to continue.\nNothing was deleted.\n`
    );
    expect(f.deps.grantFetch).not.toHaveBeenCalled();
  });

  it('data delete --confirm --json deletes without asking', async () => {
    const f = fixture();
    f.deps.grantFetch = vi.fn(async (input, init) => {
      expect(new URL(String(input)).pathname).toBe(`/api/v1/projects/${projectId}/index`);
      return init?.method === 'DELETE'
        ? Response.json({ projectId, status: 'deleted', deletedChunks: 4 })
        : Response.json({ projectId, chunkCount: 0 });
    });
    expect(
      await runCli(['data', 'delete', '--project', projectId, '--confirm', '--json'], f.deps)
    ).toBe(0);
    expect(JSON.parse(f.stdout.text)).toMatchObject({ projectId, deletedChunks: 4 });
    expect(f.deps.grantFetch).toHaveBeenCalledTimes(2);
  });
});

describe('project ensure needs no flags', () => {
  async function ensureFixture() {
    const { mkdtemp } = await import('node:fs/promises');
    const f = fixture();
    const root = await mkdtemp(join(tmpdir(), 'router-ensure-'));
    homes.push(root);
    const ensureProject = vi.fn(async () => ({
      status: 'done' as const,
      operationId: '11111111-1111-4111-8111-111111111111',
      root,
      projectId: '22222222-2222-4222-8222-222222222222',
      permissionStatus: 'private' as const,
    }));
    f.deps.cwd = root;
    f.deps.projectExecutor = {
      resolveProjectIdentity: async () => ({
        kind: 'absent',
        root,
        repository: { kind: 'plain', root },
        nested: [],
      }),
      ensureProject,
      stage: vi.fn(),
      apply: vi.fn(),
      rollback: vi.fn(),
    } as CliDependencies['projectExecutor'];
    return { ...f, ensureProject };
  }

  it.each([[['project', 'ensure']], [['project', 'ensure', '--agent', '--json']]])(
    '%j reaches the ensure executor and prints JSON',
    async (args) => {
      const f = await ensureFixture();
      expect(await runCli(args, f.deps)).toBe(0);
      expect(f.ensureProject).toHaveBeenCalledOnce();
      expect(JSON.parse(f.stdout.text)).toMatchObject({ status: 'done' });
    }
  );

  it('rejects any other flag', async () => {
    const f = await ensureFixture();
    expect(await runCli(['project', 'ensure', '--apply'], f.deps)).toBe(2);
    expect(f.ensureProject).not.toHaveBeenCalled();
  });
});

describe('a running scanner that reports its own failure', () => {
  const FAILING =
    'Background indexing is failing on this computer.\nRun mnemonik doctor to see why.\n';
  async function withReceipt(
    f: ReturnType<typeof fixture>,
    failure: {
      kind: string;
      at: string;
      cause: string;
      reason?: string;
      project?: string;
    } | null,
    lifecycle: { state: string; reason: string } = { state: 'running', reason: 'started' }
  ) {
    const { mkdir, writeFile } = await import('node:fs/promises');
    const dir = f.deps.installStateDir!;
    await mkdir(join(dir, 'scanner'), { recursive: true });
    await writeFile(
      join(dir, 'scanner/status.json'),
      JSON.stringify({
        recordedAt: Date.now(),
        snapshot: {
          version: '1.2.3',
          lifecycle: { ...lifecycle, pid: process.pid, pauseIntervals: [] },
          heartbeat: { lastSuccess: Date.now() },
          roots: [],
          exclusions: [],
          failure,
        },
      })
    );
  }
  const refused = {
    kind: 'push_rejected',
    at: '2026-09-25T03:00:00.000Z',
    cause: 'Upload rejected: 503 Service Unavailable',
    reason: 'HTTP 503',
  };

  it('status says so in one sentence with doctor, and only while it is failing', async () => {
    const failing = fixture();
    await withReceipt(failing, refused);
    await runCli(['status'], failing.deps);
    expect(failing.stdout.text).toContain(`\n${FAILING}`);
    expect(failing.stdout.text.split('failing').length - 1).toBe(1);
    expect(failing.stdout.text).not.toContain('Upload rejected');
    const recovered = fixture();
    await withReceipt(recovered, null);
    await runCli(['status'], recovered.deps);
    expect(recovered.stdout.text).not.toContain('failing');
  });

  it('doctor gives the plain cause with the server reason, the logged line beneath', async () => {
    const f = fixture();
    await withReceipt(f, refused);
    await runCli(['doctor'], f.deps);
    expect(f.stdout.text).toContain(FAILING);
    expect(f.stdout.text).toContain(
      'The server rejected an upload from this computer. The server said: HTTP 503.\n' +
        '  Upload rejected: 503 Service Unavailable\n'
    );
  });

  it('doctor names a folder that could not be watched by its project, never its path', async () => {
    const f = fixture();
    await withReceipt(f, {
      kind: 'watcher_error',
      at: refused.at,
      cause: 'Failed to start watcher for atlas: ENOSPC <path:redacted>',
      project: 'atlas',
    });
    await runCli(['doctor'], f.deps);
    expect(f.stdout.text).toContain(
      'A folder could not be watched. Project: atlas.\n' +
        '  Failed to start watcher for atlas: ENOSPC <path:redacted>\n'
    );
  });

  it('a scanner paused for consent names scanner enable in status and resume, never resume', async () => {
    const consent = { state: 'paused', reason: 'consent_required' };
    const lines =
      'Background indexing is paused until you approve an updated notice.\n' +
      'Your coding agent will ask you to approve it.\n';
    const status = fixture();
    await withReceipt(status, null, consent);
    await runCli(['status'], status.deps);
    expect(status.stdout.text).toContain(lines);
    expect(status.stdout.text).not.toContain('scanner resume');
    const resume = fixture();
    await withReceipt(resume, null, consent);
    expect(await runCli(['scanner', 'resume'], resume.deps)).toBe(3);
    expect(resume.stdout.text).toBe(lines);
    const { access } = await import('node:fs/promises');
    await expect(
      access(join(resume.deps.installStateDir!, 'scanner/control.json'))
    ).rejects.toThrow();
  });

  it('status names a scanner update waiting for an updated notice while the scanner runs', async () => {
    const f = fixture();
    // Nothing else on this machine needs anything.
    f.deps.configuredHosts = [];
    f.deps.projectHookConditions = [];
    await withReceipt(f, null);
    const { writeFile } = await import('node:fs/promises');
    await writeFile(
      join(f.deps.installStateDir!, 'scanner/state.json'),
      JSON.stringify({
        config: { roots: [], exclusions: [] },
        consent: { userId: 'owner', roots: [], exclusions: [], disclosureVersion: '2026.09.1' },
        paused: false,
        pauseIntervals: [],
      })
    );
    await runCli(['status'], { ...f.deps, scannerDisclosureVersion: async () => '2026.09.2' });
    expect(f.stdout.text).toContain(
      'Mnemonik is installed and working.\n' +
        'A scanner update is waiting until you approve an updated notice.\n' +
        'Your coding agent will ask you to approve it.\n'
    );
    expect(f.stdout.text).not.toContain('paused');
    expect(f.stdout.text).not.toContain('Needs attention');
    const json = fixture();
    json.deps.configuredHosts = [];
    json.deps.projectHookConditions = [];
    await withReceipt(json, null);
    await writeFile(
      join(json.deps.installStateDir!, 'scanner/state.json'),
      JSON.stringify({
        config: { roots: [], exclusions: [] },
        consent: { userId: 'owner', roots: [], exclusions: [], disclosureVersion: '2026.09.1' },
        paused: false,
        pauseIntervals: [],
      })
    );
    await runCli(['status', '--json'], {
      ...json.deps,
      scannerDisclosureVersion: async () => '2026.09.2',
    });
    const document = JSON.parse(json.stdout.text) as {
      installation: { state: string; reasons: string[]; actions: string[] };
      conditions?: Array<{ kind: string; reason: string; action?: string }>;
    };
    expect(document.installation).toMatchObject({
      state: 'READY',
      reasons: expect.arrayContaining(['scanner_update_consent_required']),
      actions: expect.arrayContaining(['mnemonik update']),
    });
    // The agent is told the command finishes only once the person approves, and
    // how it hands over the link for them.
    expect(document.conditions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reason: 'scanner_update_consent_required',
          action: 'mnemonik update',
          approval: expect.stringContaining('approvalUrl'),
        }),
      ])
    );
    // An agent reading plain status (no terminal) is told what to run; a person is not.
    const agent = fixture();
    agent.deps.configuredHosts = [];
    agent.deps.projectHookConditions = [];
    agent.deps.input = Object.assign(Readable.from([]), { isTTY: false as const });
    await withReceipt(agent, null);
    await writeFile(
      join(agent.deps.installStateDir!, 'scanner/state.json'),
      JSON.stringify({
        config: { roots: [], exclusions: [] },
        consent: { userId: 'owner', roots: [], exclusions: [], disclosureVersion: '2026.09.1' },
        paused: false,
        pauseIntervals: [],
      })
    );
    await runCli(['status'], { ...agent.deps, scannerDisclosureVersion: async () => '2026.09.2' });
    expect(agent.stdout.text).toContain(
      'A scanner update is waiting until you approve an updated notice.\n' +
        'Run mnemonik update and give the person the approval link it prints; it finishes when they approve.\n'
    );
    expect(f.stdout.text).not.toMatch(/Run mnemonik|--/u);
    const current = fixture();
    await withReceipt(current, null);
    await writeFile(
      join(current.deps.installStateDir!, 'scanner/state.json'),
      JSON.stringify({
        config: { roots: [], exclusions: [] },
        consent: { userId: 'owner', roots: [], exclusions: [], disclosureVersion: '2026.09.2' },
        paused: false,
        pauseIntervals: [],
      })
    );
    await runCli(['status'], {
      ...current.deps,
      scannerDisclosureVersion: async () => '2026.09.2',
    });
    expect(current.stdout.text).not.toContain('updated notice');
    // The next release restores 2026.09.1; an acceptance of the withdrawn
    // 2026.09.2 wording already covers it.
    const restored = fixture();
    await withReceipt(restored, null);
    await writeFile(
      join(restored.deps.installStateDir!, 'scanner/state.json'),
      JSON.stringify({
        config: { roots: [], exclusions: [] },
        consent: { userId: 'owner', roots: [], exclusions: [], disclosureVersion: '2026.09.2' },
        paused: false,
        pauseIntervals: [],
      })
    );
    await runCli(['status'], {
      ...restored.deps,
      scannerDisclosureVersion: async () => '2026.09.1',
    });
    expect(restored.stdout.text).not.toContain('updated notice');
  });

  it('the report counts approved folders that no longer exist, and says nothing when none are gone', async () => {
    const { mkdir, writeFile } = await import('node:fs/promises');
    const post = async (roots: string[]) => {
      const f = fixture();
      await withReceipt(f, null);
      await writeFile(
        join(f.deps.installStateDir!, 'scanner/state.json'),
        JSON.stringify({
          config: { roots: roots.slice(0, 1), exclusions: [] },
          consent: { userId: 'owner', roots, exclusions: [], disclosureVersion: '2026.09.2' },
          paused: false,
          pauseIntervals: [],
        })
      );
      let posted: { scanner?: Record<string, unknown> | null } | undefined;
      f.deps.grantFetch = vi.fn(async (_input, init) => {
        posted = JSON.parse(String(init?.body)).readiness;
        return Response.json({ status: 'recorded' });
      });
      await runCli(['status', '--json'], {
        ...f.deps,
        scannerDisclosureVersion: async () => '2026.09.2',
      });
      expect(isReadinessDocument(posted)).toBe(true);
      return posted!.scanner!;
    };
    const home = mkdtempSync(join(tmpdir(), 'approved-folders-'));
    homes.push(home);
    const kept = join(home, 'kept');
    await mkdir(kept);
    // The fifteenth folder on Dokploy: approved, then deleted from disk.
    expect(await post([kept, join(home, 'deleted')])).toMatchObject({ missingApprovedRoots: 1 });
    expect(await post([kept])).not.toHaveProperty('missingApprovedRoots');
  });

  it('a refused scanner sign-in has its own line in status and its cause in doctor', async () => {
    const refusedSignIn = {
      kind: 'credential_refused',
      at: refused.at,
      cause: 'The server refused the scanner credential (credential_revoked).',
    };
    const paused = { state: 'paused', reason: 'credential_revoked' };
    const status = fixture();
    await withReceipt(status, refusedSignIn, paused);
    await runCli(['status'], status.deps);
    expect(status.stdout.text).toContain(
      'The scanner is no longer authorized on this computer.\nRun mnemonik repair.\n'
    );
    expect(status.stdout.text).not.toContain('failing');
    expect(status.stdout.text).not.toContain('A coding tool is signed out');
    const doctor = fixture();
    await withReceipt(doctor, refusedSignIn, paused);
    await runCli(['doctor'], doctor.deps);
    expect(doctor.stdout.text).toContain(
      'Mnemonik no longer accepts the scanner authorization on this computer. Run mnemonik repair.\n' +
        '  The server refused the scanner credential (credential_revoked).\n'
    );
  });
});

describe('files the server could not index', () => {
  const line = (files: string, project: string) =>
    `${files} in ${project} could not be indexed. Run mnemonik doctor for details.`;
  async function withRefusals(
    f: ReturnType<typeof fixture>,
    refusedBatches: Array<{ project: string; files: number; issue: string }>
  ) {
    const { mkdir, writeFile } = await import('node:fs/promises');
    const dir = f.deps.installStateDir!;
    await mkdir(join(dir, 'scanner'), { recursive: true });
    await writeFile(
      join(dir, 'scanner/status.json'),
      JSON.stringify({
        recordedAt: 0,
        snapshot: {
          version: null,
          lifecycle: { state: 'stopped', reason: 'stopped', pid: null, pauseIntervals: [] },
          heartbeat: { lastSuccess: null },
          roots: [],
          exclusions: [],
          refusedBatches,
        },
      })
    );
  }
  const occurrences = (text: string, needle: string) => text.split(needle).length - 1;

  it('status prints one line per project with the summed count and no field path', async () => {
    const f = fixture();
    await withRefusals(f, [
      { project: 't3code', files: 2, issue: 'files.0.chunks.0.metadata.signature' },
      { project: 't3code', files: 3, issue: 'commits.68.files' },
    ]);
    await runCli(['status'], f.deps);
    expect(occurrences(f.stdout.text, 'could not be indexed')).toBe(1);
    expect(f.stdout.text).toContain(`${line('5 files', 't3code')}\n`);
    expect(f.stdout.text).not.toContain('metadata.signature');
    expect(f.stdout.text).not.toContain('commits.68.files');
  });

  it('scanner status uses the singular for one file', async () => {
    const f = fixture();
    await withRefusals(f, [{ project: 'demo', files: 1, issue: 'files.0.path' }]);
    const live = { kind: 'systemd' as const, installed: true, running: true, pid: 42 };
    f.deps.scannerService = {
      stateDir: f.deps.installStateDir!,
      command: vi.fn(async () => ({ status: 'ok' as const, supervisor: live })),
    };
    expect(await runCli(['scanner', 'status'], f.deps)).toBe(0);
    expect(f.stdout.text).toBe(
      `Scanner status: ok (service: systemd, running)\n${line('1 file', 'demo')}\n`
    );
  });

  it('doctor follows the line with one indented line per distinct issue path', async () => {
    const f = fixture();
    await withRefusals(f, [
      { project: 't3code', files: 2, issue: 'files.0.chunks.0.metadata.signature' },
      { project: 't3code', files: 1, issue: 'files.0.chunks.0.metadata.signature' },
      { project: 't3code', files: 4, issue: 'commits.68.files' },
    ]);
    await runCli(['doctor'], f.deps);
    expect(f.stdout.text).toContain(
      `${line('7 files', 't3code')}\n  files.0.chunks.0.metadata.signature\n  commits.68.files\n`
    );
    expect(occurrences(f.stdout.text, '  files.0.chunks.0.metadata.signature')).toBe(1);
  });

  it('prints nothing when there are no refusals', async () => {
    const f = fixture();
    await withRefusals(f, []);
    await runCli(['status'], f.deps);
    const doctor = fixture();
    await runCli(['doctor'], doctor.deps);
    expect(f.stdout.text + doctor.stdout.text).not.toContain('could not be indexed');
  });
});

describe('mnemonik scanner uninstall is an opt-out', () => {
  async function uninstallFixture(answer = '') {
    const { mkdir, writeFile } = await import('node:fs/promises');
    const f = fixture();
    const state = f.deps.installStateDir!;
    await mkdir(join(state, 'scanner'), { recursive: true });
    await writeFile(
      join(state, 'scanner/state.json'),
      JSON.stringify({ config: { credentialFamilyId: 'scanner-family' } })
    );
    const operations: string[] = [];
    const revoked: string[] = [];
    f.deps.input = Readable.from(`${answer}\n`);
    f.deps.getCliBearer = async () => 'access-token';
    f.deps.grantFetch = async (url) => {
      revoked.push(String(url));
      return new Response('{}', { status: 200 });
    };
    f.deps.scannerService = {
      stateDir: state,
      platform: 'win32',
      command: async (operation) => {
        operations.push(operation);
        return {
          status: 'ok',
          supervisor: { installed: false, running: false, pid: null, kind: 'windows' },
        } as never;
      },
    };
    return { ...f, operations, revoked };
  }

  it('interactive: anything but yes removes nothing and keeps consent', async () => {
    const f = await uninstallFixture('no');
    expect(await runCli(['scanner', 'uninstall'], f.deps)).toBe(130);
    expect(f.stdout.text).toContain(
      'Uninstalling background indexing means your code on this machine is no longer\n' +
        'indexed. Agents here lose code search and file context until you set it up\n' +
        'again with mnemonik scanner enable. This also withdraws your indexing consent\n' +
        'for this machine. Type yes to continue.'
    );
    expect(f.stdout.text).toContain('Nothing was removed.');
    expect(f.operations).toEqual([]);
    expect(f.revoked).toEqual([]);
  });

  it('--json without --confirm asks for it and removes nothing', async () => {
    const f = await uninstallFixture();
    expect(await runCli(['scanner', 'uninstall', '--json'], f.deps)).toBe(3);
    expect(JSON.parse(f.stdout.text)).toMatchObject({
      status: 'action_required',
      flag: '--confirm',
    });
    expect(f.operations).toEqual([]);
    expect(f.revoked).toEqual([]);
  });

  it('--confirm removes the service and withdraws consent', async () => {
    const f = await uninstallFixture();
    expect(await runCli(['scanner', 'uninstall', '--confirm'], f.deps)).toBe(0);
    expect(f.operations).toEqual(['stop', 'uninstall']);
    expect(f.revoked).toEqual([
      expect.stringMatching(/\/api\/v1\/component-credentials\/scanner-family\/revoke$/),
    ]);
    expect(f.stdout.text).toContain('Background indexing removed from this machine.');
  });

  it('a refused revoke removes nothing', async () => {
    const f = await uninstallFixture();
    f.deps.grantFetch = async (url) => {
      f.revoked.push(String(url));
      return new Response('', { status: 500 });
    };
    expect(await runCli(['scanner', 'uninstall', '--confirm'], f.deps)).toBe(3);
    expect(f.revoked).toHaveLength(1);
    expect(f.operations).toEqual([]);
    const { readFile } = await import('node:fs/promises');
    expect(
      JSON.parse(await readFile(join(f.deps.installStateDir!, 'scanner/state.json'), 'utf8'))
    ).toEqual({ config: { credentialFamilyId: 'scanner-family' } });
  });

  it('uninstall --component scanner is the same opt-out', async () => {
    const no = await uninstallFixture('no');
    expect(await runCli(['uninstall', '--component', 'scanner'], no.deps)).toBe(130);
    expect(no.stdout.text).toContain('This also withdraws your indexing consent');
    expect(no.stdout.text).toContain('Nothing was removed.');
    expect(no.operations).toEqual([]);
    expect(no.revoked).toEqual([]);

    const json = await uninstallFixture();
    expect(await runCli(['uninstall', '--component', 'scanner', '--json'], json.deps)).toBe(3);
    expect(JSON.parse(json.stdout.text)).toMatchObject({
      status: 'action_required',
      flag: '--confirm',
    });
    expect(json.operations).toEqual([]);
    expect(json.revoked).toEqual([]);

    const confirmed = await uninstallFixture();
    expect(await runCli(['uninstall', '--component', 'scanner', '--confirm'], confirmed.deps)).toBe(
      0
    );
    expect(confirmed.operations).toEqual(['stop', 'uninstall']);
    expect(confirmed.revoked).toEqual([
      expect.stringMatching(/\/api\/v1\/component-credentials\/scanner-family\/revoke$/),
    ]);
    expect(confirmed.stdout.text).toContain('Background indexing removed from this machine.');
  });

  it('interactive yes and --json --confirm do the same', async () => {
    const yes = await uninstallFixture('yes');
    expect(await runCli(['scanner', 'uninstall'], yes.deps)).toBe(0);
    expect(yes.revoked).toHaveLength(1);
    const json = await uninstallFixture();
    expect(await runCli(['scanner', 'uninstall', '--json', '--confirm'], json.deps)).toBe(0);
    expect(JSON.parse(json.stdout.text)).toEqual({ status: 'uninstalled', consent: 'withdrawn' });
    expect(json.revoked).toHaveLength(1);
  });
});

describe('connect hermes', () => {
  const STUDIO =
    'mcp_servers:\n  mnemonik:\n    url: https://api.mnemonik.dev/mcp\n    auth: oauth\n';
  const COMPANION =
    '  mnemonik-companion:\n    url: https://api.mnemonik.dev/companion/mcp\n    auth: oauth\n';
  async function ready(running: boolean, restarted = true, config = STUDIO) {
    const { mkdir, writeFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const f = fixture();
    f.deps.grantFetch = noSignInsHere;
    f.deps.hermesStore = { env: {} };
    await mkdir(join(f.deps.home as string, '.hermes'), { recursive: true });
    await writeFile(join(f.deps.home as string, '.hermes/config.yaml'), config);
    const restart = vi.fn(async () => restarted);
    f.deps.hermesGateway = { running: async () => running, restart };
    const editor = await fakeEditor('state-connect-hermes');
    // Every sign-in is a command of its own, and so is Companion's.
    const second = await fakeEditor('state-connect-companion');
    const commands: unknown[] = [];
    f.deps.editorLogin = {
      spawn: ((file: string, args: string[]) => {
        commands.push([file, ...args]);
        return ((commands.length > 1 ? second : editor).spawn as unknown as () => unknown)();
      }) as unknown as NonNullable<CliDependencies['editorLogin']>['spawn'],
      sleep: async () => undefined,
      fetch: (async (input: unknown) => {
        const url = String(input);
        if (!url.includes('/api/v1/auth/editor-callback/')) return globalThis.fetch(url);
        return Response.json({
          url: (url.endsWith('companion') ? second : editor).callbackUrl,
        });
      }) as typeof fetch,
    };
    const close = editor.close;
    editor.close = async () => void (await Promise.all([close(), second.close()]));
    return { ...f, editor, second, restart, commands };
  }
  const signedIn = (url: string) =>
    `Open this link to sign in:\n${url}\nHermes Agent MCP: authorized.\n`;

  it('signs Hermes in with its own command, with one link for any browser', async () => {
    const { deps, stdout, editor, restart, commands } = await ready(false);
    try {
      expect(await runCli(['connect', 'hermes'], deps)).toBe(0);
      expect(stdout.text).toBe(signedIn(editor.authorizeUrl));
      expect(commands).toEqual([['hermes', 'mcp', 'login', 'mnemonik', '--flow', 'browser']]);
      expect(restart).not.toHaveBeenCalled();
    } finally {
      await editor.close();
    }
  });

  it.each([
    ['y', 1],
    ['', 0],
  ])('asks before restarting a Hermes that is running: %j', async (answer, restarts) => {
    const { deps, stdout, editor, restart } = await ready(true);
    try {
      deps.input = Readable.from([`${answer}\n`]);
      expect(await runCli(['connect', 'hermes'], deps)).toBe(0);
      expect(restart).toHaveBeenCalledTimes(restarts);
      expect(stdout.text).toBe(
        `${signedIn(editor.authorizeUrl)}${HERMES_RESTART_QUESTION}\n` +
          (restarts ? '' : `${HERMES_RESTART_LATER}\n`)
      );
    } finally {
      await editor.close();
    }
  });

  it('never restarts it for an agent: the command goes in the answer', async () => {
    const { deps, stdout, editor, restart } = await ready(true);
    try {
      expect(await runCli(['connect', 'hermes', '--json'], deps)).toBe(0);
      expect(restart).not.toHaveBeenCalled();
      expect(JSON.parse(stdout.text.trim().split('\n').at(-1) as string)).toEqual({
        status: 'READY',
        reason: 'Hermes Agent MCP: authorized.',
        actions: [HERMES_RESTART_LATER],
      });
    } finally {
      await editor.close();
    }
  });

  const login = (server: string) => ['hermes', 'mcp', 'login', server, '--flow', 'browser'];
  const companionLines = (url: string) =>
    `Open this link to sign in:\n${url}\n${COMPANION_SIGNED_IN}\n`;

  it('signs Companion in after Studio, and offers one restart for both', async () => {
    const { deps, stdout, editor, second, commands, restart } = await ready(
      true,
      true,
      STUDIO + COMPANION
    );
    try {
      deps.input = Readable.from(['y\n']);
      expect(await runCli(['connect', 'hermes'], deps)).toBe(0);
      expect(commands).toEqual([login('mnemonik'), login('mnemonik-companion')]);
      expect(stdout.text).toBe(
        `${signedIn(editor.authorizeUrl)}${companionLines(second.authorizeUrl)}${HERMES_RESTART_QUESTION}\n`
      );
      expect(restart).toHaveBeenCalledOnce();
    } finally {
      await editor.close();
    }
  });

  const unavailableEditor: CliDependencies['editorLogin'] = {
    spawn: (() => {
      const child = Object.assign(new EventEmitter(), { stdout: null, stderr: null, kill() {} });
      globalThis.queueMicrotask(() => child.emit('error', new Error('ENOENT')));
      return child;
    }) as unknown as NonNullable<CliDependencies['editorLogin']>['spawn'],
  };

  it.each(['mnemonik', 'mnemonik-companion'] as const)(
    'asks for fresh consent only for %s when its old access token is still current',
    async (stale) => {
      const config =
        STUDIO +
        '    oauth: { scope: "mcp:use offline_access" }\n' +
        COMPANION +
        '    oauth: { scope: "companion:use offline_access" }\n';
      const { deps, stdout } = fixture();
      deps.grantFetch = async () =>
        Response.json({
          account: 'owner',
          grants: [{ clientName: 'Hermes Agent', status: 'connected', lastUsedAt: null }],
        });
      const profile = join(deps.home as string, '.hermes');
      const store = join(profile, 'mcp-tokens');
      mkdirSync(store, { recursive: true });
      writeFileSync(join(profile, 'config.yaml'), config);
      for (const server of ['mnemonik', 'mnemonik-companion']) {
        writeFileSync(
          join(store, `${server}.json`),
          JSON.stringify({
            access_token: 'never-shown',
            expires_at: Date.now() / 1000 + 3600,
            ...(server === stale ? {} : { refresh_token: 'never-shown-either' }),
          })
        );
      }
      // Without a runnable editor the CLI must name the server to sign back in to.
      deps.editorLogin = unavailableEditor;
      expect(await runCli(['connect', 'hermes', '--json'], deps)).toBe(3);
      expect(JSON.parse(stdout.text).actions).toEqual(hermesLoginSteps(stale));
      expect(stdout.text).not.toContain('never-shown');
    }
  );

  it('signs in only Companion when it is installed alone, and nothing once that is done', async () => {
    const { deps, stdout, editor, commands } = await ready(
      false,
      true,
      `mcp_servers:\n${COMPANION}`
    );
    try {
      expect(await runCli(['connect', 'hermes'], deps)).toBe(0);
      expect(commands).toEqual([login('mnemonik-companion')]);
      expect(stdout.text).toBe(companionLines(editor.authorizeUrl));
      const { mkdir, writeFile } = await import('node:fs/promises');
      const { join } = await import('node:path');
      const store = join(deps.home as string, '.hermes/mcp-tokens');
      await mkdir(store, { recursive: true });
      await writeFile(join(store, 'mnemonik-companion.json'), '{"access_token":"never-shown"}');
      stdout.text = '';
      expect(await runCli(['connect', 'hermes'], deps)).toBe(0);
      expect(commands).toHaveLength(1);
      expect(stdout.text).toBe(`${COMPANION_SIGNED_IN}\n`);
    } finally {
      await editor.close();
    }
  });

  it("gives Hermes's own commands when its sign-in cannot be started from here", async () => {
    const { deps, stdout, editor } = await ready(false);
    await editor.close();
    deps.editorLogin = unavailableEditor;
    expect(await runCli(['connect', 'hermes'], deps)).toBe(3);
    expect(stdout.text).toBe(
      `Hermes Agent MCP: not authorized.\n${hermesLoginSteps('mnemonik').join('\n')}\n`
    );
  });
});
