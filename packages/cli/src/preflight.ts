import { humanReason } from './humanReason.js';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  apiOrigin,
  type AdapterDependencies,
  resolveProjectIdentity,
  type ProjectIdentityResolution,
} from '@mnemonik/shared';
import { hostDiscovery } from './hostDiscovery.js';
import type { Output } from './output.js';
import { launchHostLabels, launchHosts, userEditorFiles } from './install/adapters.js';

export type HostName = (typeof launchHostLabels)[(typeof launchHosts)[number]];

export interface DetectedHost {
  name: HostName;
  supported: boolean;
  path: string;
}

export interface PreflightResult {
  status: 'ready' | 'action_required';
  node: { version: string; supported: boolean };
  os: string;
  hosts: DetectedHost[];
  project: { root?: string; resolution: ProjectIdentityResolution['kind'] };
  network: { reachable: boolean; discoveryUrl: string; detail?: string; skipped?: true };
}

export interface PreflightDependencies {
  cwd?: string;
  home?: string;
  platform?: NodeJS.Platform;
  nodeVersion?: string;
  fetch?: typeof globalThis.fetch;
  resolveIdentity?: typeof resolveProjectIdentity;
  pathExists?: (path: string) => Promise<boolean>;
  discoveryUrl?: string;
  resource?: string;
  skipNetworkWithoutHosts?: boolean;
  /** Retained for injected callers; editor discovery no longer executes binaries. */
  execFile?: AdapterDependencies['execFile'];
  binaryExists?: AdapterDependencies['binaryExists'];
  env?: NodeJS.ProcessEnv;
}

const osName = (platform: NodeJS.Platform): string =>
  platform === 'darwin'
    ? 'macOS'
    : platform === 'win32'
      ? 'Windows'
      : platform === 'linux'
        ? 'Linux'
        : platform;

export function nodeVersionHelp(version: string, platform: NodeJS.Platform): [string, string] {
  return [
    `Node ${version} is installed. Mnemonik needs Node 24 or newer.`,
    platform === 'darwin'
      ? 'Run: brew install node@24 && export PATH="$(brew --prefix node@24)/bin:$PATH"'
      : platform === 'linux'
        ? 'Install Node 24: https://nodejs.org/en/download/package-manager'
        : 'Install Node 24: https://nodejs.org/en/download',
  ];
}

const hostPaths = (
  home: string,
  project: string,
  env: NodeJS.ProcessEnv
): Record<(typeof launchHosts)[number], string[]> => {
  const files = userEditorFiles(home, env);
  return {
    'claude-code': [
      files['claude-code'].hooks,
      files['claude-code'].mcp,
      dirname(files['claude-code'].hooks),
      join(project, '.claude', 'settings.json'),
      join(project, '.mcp.json'),
      join(project, '.claude'),
    ],
    codex: [
      files.codex.mcp,
      files.codex.hooks,
      dirname(files.codex.hooks),
      join(project, '.codex', 'config.toml'),
      join(project, '.codex', 'hooks.json'),
      join(project, '.codex'),
    ],
    cursor: [
      files.cursor.mcp,
      files.cursor.hooks,
      join(home, '.cursor'),
      join(project, '.cursor', 'mcp.json'),
      join(project, '.cursor', 'hooks.json'),
      join(project, '.cursor'),
    ],
    // One config for agy, the desktop app and the IDE; the app and IDE also keep
    // their own settings folders, so an Antigravity that never ran agy is found.
    antigravity: [
      files.antigravity.hooks,
      files.antigravity.mcp,
      join(dirname(dirname(files.antigravity.hooks)), 'antigravity-cli'),
      join(home, '.antigravity'),
      join(home, '.config', 'Antigravity'),
      join(home, 'Library', 'Application Support', 'Antigravity'),
      join(home, 'AppData', 'Roaming', 'Antigravity'),
      join(project, '.agents', 'hooks.json'),
      join(project, '.agents', 'mcp_config.json'),
    ],
    // Hermes writes its settings file on first setup; an installed copy that was
    // never set up still has its program folder. It has no project settings.
    hermes: [files.hermes.mcp, join(dirname(files.hermes.mcp), 'hermes-agent')],
  };
};

/** The launch editors present on this machine, by their files alone. */
export async function detectEditors(
  home: string,
  root: string,
  pathExists: (path: string) => Promise<boolean> = hostDiscovery.pathExists,
  env: NodeJS.ProcessEnv = process.env
): Promise<Array<{ host: (typeof launchHosts)[number]; path: string }>> {
  const found: Array<{ host: (typeof launchHosts)[number]; path: string }> = [];
  const paths = hostPaths(home, root, env);
  for (const host of launchHosts)
    for (const path of paths[host])
      if (await pathExists(path)) {
        found.push({ host, path });
        break;
      }
  return found;
}

export async function runPreflight(deps: PreflightDependencies = {}): Promise<PreflightResult> {
  const home = deps.home ?? homedir();
  const resolution = await (deps.resolveIdentity ?? resolveProjectIdentity)(
    deps.cwd ?? process.cwd()
  );
  const root = 'root' in resolution ? resolution.root : (deps.cwd ?? process.cwd());
  const hosts: DetectedHost[] = (
    await detectEditors(home, root, deps.pathExists ?? hostDiscovery.pathExists, deps.env)
  ).map(({ host, path }) => ({ name: launchHostLabels[host], supported: true, path }));

  const projectRoot = 'root' in resolution ? resolution.root : undefined;
  const discoveryUrl =
    deps.discoveryUrl ??
    new URL('/.well-known/oauth-protected-resource', deps.resource ?? apiOrigin()).href;
  let network: PreflightResult['network'];
  if (deps.skipNetworkWithoutHosts && !hosts.length) {
    network = { reachable: false, discoveryUrl, skipped: true };
  } else {
    try {
      const response = await (deps.fetch ?? globalThis.fetch)(discoveryUrl, {
        method: 'GET',
        signal: AbortSignal.timeout(5_000),
      });
      network = {
        reachable: response.ok,
        discoveryUrl,
        ...(!response.ok ? { detail: `HTTP ${response.status}` } : {}),
      };
    } catch (error) {
      network = {
        reachable: false,
        discoveryUrl,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }
  const version = (deps.nodeVersion ?? process.versions.node).replace(/^v/, '');
  const supported = Number(version.split('.')[0]) >= 24;
  return {
    status: supported && network.reachable ? 'ready' : 'action_required',
    node: { version, supported },
    os: osName(deps.platform ?? process.platform),
    hosts,
    project: { ...(projectRoot ? { root: projectRoot } : {}), resolution: resolution.kind },
    network,
  };
}

export function renderPreflight(result: PreflightResult, output: Output): void {
  output.setContext({ projectRoot: result.project.root });
  output.line('Mnemonik');
  output.line();
  const hosts = result.hosts.map(
    (host) => `${host.name}${host.supported ? '' : ' (not supported yet)'}`
  );
  output.line(`  Found      ${hosts.length ? hosts.join(', ') : 'No supported coding tools'}`);
  output.line(
    `  Project    ${result.project.resolution === 'absent' ? 'No project found' : result.project.root}`
  );
  output.line(`  Node       ${result.node.version}, ${result.os}`);
  // A check that never ran says nothing; a server that answered was reached.
  if (!result.network.reachable && !result.network.skipped)
    output.line(
      humanReason(
        result.network.detail?.startsWith('HTTP ') ? 'discovery_unavailable' : 'discovery_failed'
      )
    );
  output.line();
}
