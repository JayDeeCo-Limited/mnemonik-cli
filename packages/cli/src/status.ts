import {
  APPROVAL_REASONS,
  approvalMessage,
  messageFor as humanMessageFor,
  SCANNER_APPROVAL_ACTION,
  SCANNER_APPROVAL_NOTE,
} from './humanReason.js';
export { CODEX_TRUST_MESSAGE } from './humanReason.js';
import { cliCredentialStatus } from './auth/credentials.js';
import { createCliCredentials } from './auth/credentials.js';
import { mcpAuthorization, type McpAuthorization, type McpState } from './auth/status.js';
import type { StoredAuthorization } from './auth/storedAuthorization.js';
import {
  cliLine,
  hooksLine,
  mcpLine,
  hooksNotAuthorizedReason,
  mcpNotAuthorizedReason,
  scannerLine,
  type CliSignIn,
  type HooksState,
  type ScannerAuthorizationState,
} from './authorizationWords.js';
import { readOwnership } from './install/ownership.js';
import {
  pausedForConsent,
  resumeAbandonedPause,
  scannerReceipt,
  type ScannerReceipt,
} from './scanner/control.js';
import {
  scannerService,
  ScannerServiceLimited,
  SCANNER_RESTART_MESSAGE,
  SCANNER_RESTART_ACTION,
  type ScannerServiceOptions,
} from './scanner/service.js';
import { stateDirectory } from '@mnemonik/local-setup';
import {
  CODING_TOOL_SIGN_IN,
  disclosureCovers,
  scannerAttemptHealthy,
  SCANNER_HANDOFF_BUDGET_MS,
  SCANNER_RECEIPT_STALE_MS,
} from '@mnemonik/shared';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseToml, TomlError } from 'smol-toml';
import { parse as parseYaml, YAMLParseError } from 'yaml';
import { devReadiness, expectedScannerDisclosureVersion } from './runtime/releaseSource.js';
import { pendingProjectSetup } from '@mnemonik/shared/hook-runtime';
import { basename, isAbsolute, relative, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import {
  reduceReadiness,
  serializeReadiness as baseReadiness,
  type ReadinessCondition,
  type ReadinessDocument,
  type ReadinessDocumentInput,
  type ReadinessSummary,
} from '@mnemonik/shared';
import { Output, type Writable } from './output.js';
import {
  runProjectCommand,
  type ProjectCommandDependencies,
  type ProjectExecutor,
  type ProjectReadTransport,
  type ServerProjectState,
} from './project.js';
import type { ScannerPickerResult } from './scanner/picker.js';
import type { PreflightResult } from './preflight.js';
import {
  hostOrder,
  launchHostLabels,
  userEditorFiles,
  type LaunchHost,
} from './install/adapters.js';
import { hookStatusConditions } from './install/hosts.js';
import { launcherStatus, type LauncherOptions, type LauncherStatus } from './launcher.js';

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function hookCommands(value: unknown, owner: string): string[] {
  if (Array.isArray(value)) return value.flatMap((entry) => hookCommands(entry, owner));
  if (!object(value)) return [];
  return [
    ...(typeof value.command === 'string' && value.command.includes(`--mnemonik-owner=${owner}`)
      ? [value.command]
      : []),
    ...Object.values(value).flatMap((entry) => hookCommands(entry, owner)),
  ];
}

function hookTarget(command: string): string | undefined {
  try {
    const plain = /^node ("(?:[^"\\]|\\.)*")/u.exec(command)?.[1];
    if (plain) {
      const parsed: unknown = JSON.parse(plain);
      if (typeof parsed === 'string') return parsed;
    }
    const token = /^node -e .* -- ([A-Za-z0-9_-]+)(?:\s|$)/u.exec(command)?.[1];
    if (token) return fileURLToPath(Buffer.from(token, 'base64url').toString('utf8'));
  } catch {
    /* Invalid commands are not usable launchers. */
  }
  return undefined;
}

export async function localEditorStatus(home: string, env: NodeJS.ProcessEnv = process.env) {
  const files = userEditorFiles(home, env);
  return Promise.all(
    hostOrder.map(async (host) => {
      const name = launchHostLabels[host];
      const { hooks: hooksFile, mcp: mcpFile } = files[host];
      const read = (file: string) =>
        readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) =>
          error.code === 'ENOENT' ? null : ''
        );
      const [hooksRaw, mcpRaw] = await Promise.all([read(hooksFile), read(mcpFile)]);
      let commands: string[] = [];
      let hooksDisabled = false;
      let pluginEntry: string | undefined;
      try {
        const config = JSON.parse(hooksRaw ?? '{}');
        // Hermes's plugin starts the hooks from a list of arguments, with no shell between.
        const plugin = host === 'hermes' && Array.isArray(config?.command) ? config.command : [];
        pluginEntry = typeof plugin[1] === 'string' ? plugin[1] : undefined;
        commands = hookCommands(
          plugin.length ? { command: plugin.join(' ') } : config,
          `${host}-hooks`
        );
        if (host === 'claude-code' && config?.disableAllHooks === true) hooksDisabled = true;
      } catch {
        /* Report the hooks as missing below. */
      }
      const hooks =
        commands.length > 0 &&
        (
          await Promise.all(
            commands.map(async (command) => {
              const target = pluginEntry ?? hookTarget(command);
              return !!target && (await stat(target).catch(() => null))?.isFile() === true;
            })
          )
        ).every(Boolean);
      let declaration: unknown;
      // A settings file the tool cannot read is not a missing connection: say so, and where.
      let unreadable: string | undefined;
      try {
        const config =
          host === 'codex'
            ? parseToml(mcpRaw ?? '')
            : host === 'hermes'
              ? (parseYaml(mcpRaw ?? '') ?? {})
              : JSON.parse(mcpRaw ?? '{}');
        // Hermes loads only the plugins its settings name.
        if (host === 'hermes' && commands.length) {
          const listed = (value: unknown) => Array.isArray(value) && value.includes('mnemonik');
          hooksDisabled = !listed(config.plugins?.enabled) || listed(config.plugins?.disabled);
        }
        if (
          host === 'codex' &&
          (config.features?.hooks === false || config.features?.codex_hooks === false)
        )
          hooksDisabled = true;
        declaration = object(config.mcp_servers)
          ? config.mcp_servers.mnemonik
          : object(config.mcpServers)
            ? config.mcpServers.mnemonik
            : undefined;
      } catch (error) {
        if (host === 'codex' && error instanceof TomlError) {
          const reason = error.message
            .split('\n')[0]
            ?.replace(/^Invalid TOML document:\s*/u, '')
            .trim()
            .replace(/\.?$/u, '.');
          unreadable = `${name} settings file ${mcpFile === join(home, '.codex', 'config.toml') ? '~/.codex/config.toml' : mcpFile} is not valid TOML (line ${error.line}, column ${error.column}): ${reason}`;
        }
        if (host === 'hermes' && error instanceof YAMLParseError) {
          const at = error.linePos?.[0];
          unreadable = `${name} settings file ${mcpFile === join(home, '.hermes', 'config.yaml') ? '~/.hermes/config.yaml' : mcpFile} is not valid YAML${at ? ` (line ${at.line}, column ${at.col})` : ''}: ${error.message.split(/ at line |\n/u)[0]?.replace(/\.?$/u, '.')}`;
        }
        /* Otherwise report the connection as missing below. */
      }
      // The authorization the hooks use, when their command names it.
      const credentialFamily = commands
        .map((command) => /--credential-family (\S+)/u.exec(command)?.[1])
        .find((id): id is string => !!id);
      return {
        host,
        name,
        // Only a Mnemonik mark in the editor's own settings counts. The mere
        // presence of ~/.codex or a project-local .cursor is not a choice.
        marked:
          commands.length > 0 ||
          object(declaration) ||
          (!!unreadable &&
            (host === 'hermes' ? /^\s+mnemonik\s*:/mu : /mcp_servers\s*\.\s*["']?mnemonik/u).test(
              mcpRaw ?? ''
            )),
        hooks: hooks && !hooksDisabled,
        ...(hooksDisabled ? { hooksDisabled: true as const } : {}),
        ...(credentialFamily ? { credentialFamily } : {}),
        ...(unreadable ? { unreadable } : {}),
        mcp: unreadable
          ? ('invalid' as const)
          : !object(declaration)
            ? ('missing' as const)
            : declaration.enabled === false || declaration.disabled === true
              ? ('disabled' as const)
              : ('ready' as const),
      };
    })
  );
}

/** What a person can really do to switch a declared connection back on. */
export const mcpTurnOnAction: Record<LaunchHost, string> = {
  'claude-code': 'In Claude Code, type /mcp, choose mnemonik, then turn it on.',
  codex: 'Open ~/.codex/config.toml, find mnemonik and set enabled = true.',
  cursor: 'In Grok Build Desktop (Cursor), open Customize, MCPs, then turn on mnemonik.',
  antigravity: 'In Antigravity, type /mcp, choose mnemonik, then turn it on.',
  hermes: 'Run: hermes mcp enable mnemonik',
};

/** What a person does about a settings file the coding tool cannot read. */
export const UNREADABLE_SETTINGS_ACTION =
  'Run mnemonik repair; if it cannot fix the file, correct that line by hand.';

/**
 * Settings files that hold a Mnemonik declaration but do not parse, for doctor:
 * the file, the line and the reason, never "connection is missing".
 */
export async function unreadableSettingsConditions(home: string): Promise<ReadinessCondition[]> {
  return (await localEditorStatus(home)).flatMap((editor) =>
    editor.marked && editor.unreadable
      ? [
          {
            kind: 'selected_component_failed' as const,
            reason: editor.unreadable,
            action: UNREADABLE_SETTINGS_ACTION,
            component: editor.host,
          },
        ]
      : []
  );
}

export async function localInstallationConditions(
  home: string,
  stateDir: string,
  launcherOptions?: LauncherOptions
): Promise<ReadinessCondition[]> {
  const conditions: ReadinessCondition[] = [];
  const issue = (reason: string, action: string, component?: string) =>
    conditions.push({
      kind: 'selected_component_failed',
      reason,
      action,
      ...(component ? { component } : {}),
    });
  if ((await launcherStatus({ stateDir, home, ...launcherOptions })).ownership !== 'ours')
    issue(
      'The mnemonik command is missing.',
      'Run npx -y @mnemonik/cli@latest install to restore it.'
    );
  const { targets } = await readOwnership(stateDir);
  const editors = await installedCodingTools(home, stateDir);
  if (!editors.length && !targets.some((target) => target.component === 'companion'))
    issue('No coding tool connections were found.', 'Run mnemonik install to set them up again.');
  for (const editor of editors) {
    if (editor.hooksDisabled)
      conditions.push({
        kind: 'vendor_policy_pending',
        component: editor.host,
        reason: `${editor.name} hooks are turned off.`,
        action:
          editor.host === 'codex'
            ? 'Review the hooks setting under [features] in your Codex config.toml.'
            : editor.host === 'hermes'
              ? 'Run: hermes plugins enable mnemonik'
              : 'Review disableAllHooks in your Claude Code settings.json.',
      });
    else if (!editor.hooks)
      issue(
        `${editor.name} hooks are missing.`,
        'Run mnemonik install to set them up again.',
        editor.host
      );
    if (editor.mcp === 'invalid' && editor.unreadable)
      issue(editor.unreadable, UNREADABLE_SETTINGS_ACTION, editor.host);
    else if (editor.mcp !== 'ready')
      issue(
        `${editor.name} connection is ${editor.mcp === 'disabled' ? 'turned off' : 'missing'}.`,
        editor.mcp === 'missing'
          ? 'Run mnemonik install to set it up again.'
          : mcpTurnOnAction[editor.host],
        editor.host
      );
  }
  return conditions;
}

export interface ProjectStatusResult {
  resolvedRoot: string;
  projectId: string | null;
  identity: string;
  reachability: 'reachable' | 'unreachable';
  server?: ServerProjectState;
  executorState?: string;
}

export interface StatusDocumentInput {
  installationConditions: readonly ReadinessCondition[];
  projectStatus?: ProjectStatusResult;
  scannerStatus?: ScannerPickerResult;
  projectHookConditions?: readonly ReadinessCondition[];
  configuredHosts?: readonly string[];
  details?: Omit<ReadinessDocumentInput, 'installation' | 'projects' | 'generatedAt'>;
  scannerHeartbeat?: {
    at: string;
    version: string | null;
    disclosureVersion: string | null;
    missingApprovedRoots?: number;
  };
  /** True once the scanner has sent a heartbeat, so indexing needs no announcement. */
  scannerReported?: boolean;
  generatedAt?: string;
}

export interface ReadProjectStatusInput {
  cwd: string;
  home?: string;
  input: Readable;
  executor?: ProjectExecutor;
  resolver?: ProjectCommandDependencies['resolver'];
  stateDir?: string;
  getCliBearer?: () => Promise<string | undefined>;
  transport?: ProjectReadTransport;
}

export interface CollectStatusInput extends ReadProjectStatusInput {
  scannerRecovery?: Omit<ScannerServiceOptions, 'stateDir'>;
  /** Given by `mnemonik status`: undo a scanner pause left by an install that did not finish. */
  abandonedPause?: Omit<ScannerServiceOptions, 'stateDir'>;
  /** The disclosure version the scanner this CLI installs expects; the bundled release manifest by default. */
  expectedDisclosureVersion?: () => Promise<string | undefined>;
  launcher?: LauncherOptions;
  /** Accepted for callers that also expose grant diagnostics; readiness ignores editor grants. */
  grants?: unknown;
  preflight: PreflightResult;
  installationConditions?: readonly ReadinessCondition[];
  /**
   * Conditions still being read (status's local and Codex trust checks),
   * appended after `installationConditions` and awaited only where the
   * document needs them, so the project's server status is asked meanwhile.
   */
  pendingInstallationConditions?: Promise<readonly ReadinessCondition[]>;
  scannerStatus?: () => Promise<ScannerPickerResult>;
  projectHookConditions?: readonly ReadinessCondition[];
  configuredHosts?: readonly string[];
  details?: StatusDocumentInput['details'];
  generatedAt?: string;
}

const contains = (parent: string, child: string): boolean => {
  const path = relative(resolve(parent), resolve(child));
  return path === '' || (!path.startsWith('..') && !isAbsolute(path));
};

function scannerConditions(
  installationConditions: readonly ReadinessCondition[],
  projectRoot: string,
  scanner?: ScannerPickerResult
): ReadinessCondition[] {
  const unverified = installationConditions.find(
    (condition) => condition.kind === 'scanner_not_verified'
  );
  if (unverified) return [unverified];
  if (installationConditions.some((condition) => condition.kind === 'scanner_omitted'))
    return [
      {
        kind: 'scanner_omitted',
        reason: 'Background indexing was deliberately omitted for this installation.',
        action: `mnemonik add ${projectRoot}`,
      },
    ];
  if (!scanner) return [];

  const excluded = scanner.exclusions.some((path) => contains(path, projectRoot));
  if (excluded)
    return [
      {
        kind: 'scanner_omitted',
        reason: 'Background indexing was deliberately omitted for this project.',
        action: `mnemonik add ${projectRoot}`,
      },
    ];
  if (scanner.roots.some((root) => contains(root, projectRoot))) return [];
  return [
    {
      kind: 'project_uncovered',
      reason: 'This project is not connected.',
      action: `mnemonik add ${projectRoot}`,
    },
  ];
}

function projectConditions(input: StatusDocumentInput): ReadinessCondition[] {
  const project = input.projectStatus;
  if (!project) return [];
  const conditions: ReadinessCondition[] = [];
  if (project.reachability === 'unreachable')
    conditions.push({
      kind: 'selected_component_failed',
      reason: 'The recorded project root is unreachable.',
      action: `mnemonik project status ${project.resolvedRoot}`,
    });
  else if (project.identity !== 'ok')
    conditions.push({
      kind: 'project_identity_choice_pending',
      // A folder holding no project file says what the scanner says about it, once.
      reason:
        project.identity === 'absent'
          ? 'This project is not connected.'
          : `Project identity is ${project.identity}.`,
      action:
        project.identity === 'absent'
          ? `mnemonik add ${project.resolvedRoot}`
          : `mnemonik project init ${project.resolvedRoot}`,
    });
  conditions.push(
    ...scannerConditions(input.installationConditions, project.resolvedRoot, input.scannerStatus),
    ...(input.projectHookConditions ?? [])
  );
  return conditions;
}

export function buildStatusDocument(
  input: StatusDocumentInput
): ReadinessDocument & { conditions: ReadinessCondition[] } {
  const scannerNotVerified: ReadinessCondition[] =
    input.scannerStatus ||
    input.scannerReported ||
    input.installationConditions.some(
      (condition) =>
        condition.component === 'scanner' &&
        /^(scanner_replacement_|mac_authorization_required|scanner_restart_requested|scanner_stopped)/u.test(
          condition.reason
        )
    )
      ? []
      : [
          {
            kind: 'scanner_not_verified',
            component: 'scanner',
            reason: 'background_indexing_not_verified',
            action: 'Run mnemonik status after indexing starts.',
          },
        ];
  const hooksNotVerified: ReadinessCondition[] = input.projectHookConditions
    ? []
    : (input.configuredHosts ?? ['host']).map((host) => ({
        kind: 'hook_not_verified' as const,
        component: host,
        reason: 'hook_not_verified',
        action: 'Start a new session in that coding tool.',
      }));
  const installationConditions = [
    ...input.installationConditions,
    ...scannerNotVerified,
    ...hooksNotVerified,
  ];
  const project = input.projectStatus;
  const conditions = projectConditions({
    ...input,
    installationConditions,
    projectHookConditions: input.projectHookConditions ?? hooksNotVerified,
  });
  const scannerOmitted = installationConditions.some(
    (condition) => condition.kind === 'scanner_omitted'
  );
  const document = serializeReadiness({
    ...input.details,
    installation: { conditions: installationConditions },
    ...(project
      ? {
          projects: [
            {
              projectId: project.projectId,
              displayName: basename(project.resolvedRoot),
              repositoryMatch: project.identity,
              identityFile: null,
              summary: { conditions },
              action: conditions.find((condition) => condition.action)?.action ?? null,
            },
          ],
        }
      : {}),
    scanner: input.scannerStatus
      ? {
          roots: input.scannerStatus.roots,
          heartbeatAt: input.scannerHeartbeat?.at ?? null,
          version: input.scannerHeartbeat?.version ?? null,
          readiness: scannerOmitted
            ? reduceReadiness([
                { kind: 'scanner_omitted', reason: 'Limited Mode was acknowledged.' },
              ])
            : null,
          acceptedDisclosureVersion: input.scannerHeartbeat?.disclosureVersion ?? null,
          ...(input.scannerHeartbeat?.missingApprovedRoots
            ? { missingApprovedRoots: input.scannerHeartbeat.missingApprovedRoots }
            : {}),
        }
      : null,
    limitedMode: scannerOmitted
      ? {
          acknowledgement: 'Limited Mode was acknowledged.',
          enableScannerAction: 'mnemonik add <folder>',
        }
      : null,
    generatedAt: input.generatedAt,
  });
  return { ...document, conditions: [...installationConditions, ...conditions] };
}

/**
 * Scanner service failures carry their own approved sentence and next step; every
 * other reason keeps the wording shared with humanReason.
 */
function messageFor(reason: string, actions: readonly string[], action?: string) {
  if (reason === 'scanner_restart_requested')
    return { sentence: SCANNER_RESTART_MESSAGE, nextStep: SCANNER_RESTART_ACTION };
  if (
    /^(scanner_replacement_|scanner_other_account|scanner_stopped|mac_authorization_)/u.test(reason)
  ) {
    const failure = new ScannerServiceLimited(reason.split(':')[0] ?? reason, reason);
    return { sentence: failure.summary, nextStep: failure.action };
  }
  return humanMessageFor(reason, actions, action);
}

function renderAttention(
  label: string,
  summary: ReadinessSummary,
  output: Pick<Output, 'line'>,
  rendered: Set<string>,
  conditions: readonly ReadinessCondition[] = [],
  agent = false
): void {
  const lines = attentionLines(summary, rendered, conditions, agent);
  // A heading with nothing under it tells a person nothing, so it is not printed.
  if (!lines.length) return;
  output.line(`${label}: Needs attention.`);
  for (const line of lines) output.line(line);
}

/** One sentence and its step per reason, each said once across the whole report. */
function attentionLines(
  summary: ReadinessSummary,
  rendered: Set<string>,
  conditions: readonly ReadinessCondition[] = [],
  agent = false
): string[] {
  const lines: string[] = [];
  for (const reason of summary.reasons) {
    const said = messageFor(
      reason,
      summary.actions,
      conditions.find((c) => c.reason === reason)?.action
    );
    // An approval step reads as a command only for the agent running this.
    const message = APPROVAL_REASONS.test(reason) ? approvalMessage(said, agent) : said;
    const key = `${message.sentence}\n${message.nextStep}`;
    if (!message.sentence || rendered.has(key)) continue;
    rendered.add(key);
    lines.push(message.sentence);
    // Some states leave nothing for the person to do, and say so on one line.
    if (message.nextStep) lines.push(message.nextStep);
  }
  return lines;
}

/**
 * `status` could not tell the console about this machine because the CLI's own
 * sign-in could not be used (L-166): expired, revoked, or locked in the macOS
 * Keychain over SSH. The CLI line of the authorization block gives the step.
 */
export const REPORT_NOT_SENT = {
  sentence:
    'The console has not heard from this computer because the CLI sign-in could not be used.',
};

export function renderStatusSummaries(
  document: ReadinessDocument & {
    cliCredential?: Awaited<ReturnType<typeof cliCredentialStatus>>;
    launcher?: LauncherStatus;
    conditions?: readonly ReadinessCondition[];
  },
  output: Pick<Output, 'line'>,
  /** agent: no person at a terminal; an approval step names what the agent runs. */
  options: { diagnostics?: boolean; agent?: boolean } = {}
): void {
  if (options.diagnostics && document.cliCredential)
    output.line(
      `CLI credential: store=${document.cliCredential.store ?? 'unknown'} present=${document.cliCredential.present}`
    );
  if (options.diagnostics && document.cliCredential?.detail)
    output.line(document.cliCredential.detail);
  if (options.diagnostics && document.launcher) {
    const state =
      document.launcher.ownership === 'ours'
        ? 'present and ours'
        : document.launcher.ownership === 'not_ours'
          ? 'present and not ours'
          : 'missing';
    const action =
      document.launcher.ownership === 'not_ours'
        ? document.launcher.action.replace(
            /^Move the existing .+ aside yourself,/u,
            'Move the existing mnemonik launcher aside,'
          )
        : document.launcher.ownership === 'ours' && document.launcher.onPath
          ? ''
          : document.launcher.action;
    output.line(
      `Launcher: ${state}; directory ${document.launcher.onPath ? 'on' : 'off'} current PATH.${action ? ` ${action}` : ''}`
    );
  }
  const rendered = new Set<string>();
  if (document.installation.state === 'READY') {
    output.line('Mnemonik is installed and working.');
    // What works still names a step that is waiting, such as a held scanner update.
    for (const line of attentionLines(
      document.installation,
      rendered,
      document.conditions,
      options.agent
    ))
      output.line(line);
  } else
    renderAttention(
      'Installation',
      document.installation,
      output,
      rendered,
      document.conditions,
      options.agent
    );
  // One folder per project, in the order a person would read them.
  const connected = [...new Set(document.scanner?.roots?.map((root) => basename(root)) ?? [])].sort(
    (left, right) => left.toLocaleLowerCase().localeCompare(right.toLocaleLowerCase())
  );
  if (connected.length) {
    const shown = connected.slice(0, 8).join(', ');
    output.line(
      `Connected: ${shown}${connected.length > 8 ? `, and ${connected.length - 8} more` : ''}`
    );
  }
  const project = document.projects?.[0];
  if (project) {
    if (project.summary.state === 'READY') output.line('This project: Done.');
    else renderAttention('This project', project.summary, output, rendered, document.conditions);
  }
}

/**
 * One line per project whose files the server refused to index, summed over its
 * refused batches. `mnemonik doctor` follows each with its distinct issue paths.
 */
export function refusalLines(
  batches: ReadonlyArray<{ project: string; files: number; issue: string }> | undefined,
  withPaths = false
): string[] {
  const projects = new Map<string, { files: number; issues: Set<string> }>();
  for (const { project, files, issue } of batches ?? []) {
    const entry = projects.get(project) ?? { files: 0, issues: new Set<string>() };
    entry.files += files;
    entry.issues.add(issue);
    projects.set(project, entry);
  }
  return [...projects].flatMap(([project, { files, issues }]) => [
    `${files} ${files === 1 ? 'file' : 'files'} in ${project} could not be indexed. Run mnemonik doctor for details.`,
    ...(withPaths ? [...issues].map((issue) => `  ${issue}`) : []),
  ]);
}

/** The plain cause for a failure the scanner reported, by kind. */
export function scannerFailureCause(
  failure: NonNullable<ScannerReceipt['snapshot']['failure']>
): string {
  switch (failure.kind) {
    case 'credential_refused':
      return 'Mnemonik no longer accepts the scanner authorization on this computer. Run mnemonik repair.';
    case 'push_rejected':
      return `The server rejected an upload from this computer.${failure.reason ? ` The server said: ${failure.reason}.` : ''}`;
    case 'watcher_error':
      return `A folder could not be watched.${failure.project ? ` Project: ${failure.project}.` : ''}`;
    default:
      return 'Background indexing reported a problem.';
  }
}

/**
 * The cause behind a failing or signed-out scanner, for mnemonik doctor: the
 * plain cause, then the line the scanner logged beneath it as detail.
 */
export async function renderScannerFailure(
  stateDir: string,
  output: Pick<Output, 'line'>
): Promise<void> {
  const failure = (await scannerReceipt(stateDir).catch(() => null))?.snapshot?.failure;
  if (!failure) return;
  output.line(scannerFailureCause(failure));
  output.line(`  ${failure.cause}`);
}

/** Print the refusal lines from the scanner's last recorded snapshot, if any. */
export async function renderRefusals(
  stateDir: string,
  output: Pick<Output, 'line'>,
  withPaths = false
): Promise<void> {
  const receipt = await scannerReceipt(stateDir).catch(() => null);
  for (const line of refusalLines(receipt?.snapshot?.refusedBatches, withPaths)) output.line(line);
}

export function statusExitCode(document: ReadinessDocument): number {
  const states = [document.installation, ...(document.projects ?? []).map((row) => row.summary)];
  if (states.some((summary) => summary.state === 'FAILED')) return 1;
  return states.some((summary) => summary.state !== 'READY') ? 3 : 0;
}

export async function readProjectStatus(
  input: ReadProjectStatusInput
): Promise<ProjectStatusResult> {
  let text = '';
  const writer: Writable = { write: (chunk) => (text += chunk) };
  await runProjectCommand(
    {
      command: 'status',
      json: true,
      nonInteractive: true,
      apply: false,
      confirmMismatch: false,
      replace: false,
    },
    { ...input, output: new Output(writer) }
  );
  return JSON.parse(text) as ProjectStatusResult;
}

/**
 * Approved folders that no longer exist on this computer. The scanner cannot
 * watch them and nobody needs to act, so the console does not count them as
 * approved folders that are not being watched.
 */
async function approvedFoldersGone(roots: readonly string[]): Promise<number> {
  const gone = await Promise.all(
    roots.map((root) =>
      stat(root).then(
        () => false,
        (error: NodeJS.ErrnoException) => error.code === 'ENOENT' || error.code === 'ENOTDIR'
      )
    )
  );
  return gone.filter(Boolean).length;
}

export async function collectStatusDocument(input: CollectStatusInput): Promise<
  ReadinessDocument & {
    conditions?: ReadinessCondition[];
    cliCredential: Awaited<ReturnType<typeof cliCredentialStatus>>;
    launcher: LauncherStatus;
  }
> {
  const statusStateDir =
    input.stateDir ?? stateDirectory(process.platform, process.env, input.home);
  // The project's own status (which asks the server) depends on nothing read
  // below, so it starts first; a failure surfaces where it is awaited.
  const projectStatusRead = input.preflight.project.root ? readProjectStatus(input) : undefined;
  projectStatusRead?.catch(() => undefined);
  let scannerStatus = await input.scannerStatus?.();
  let scannerHeartbeat: StatusDocumentInput['scannerHeartbeat'];
  let scannerReason: ReadinessCondition | undefined;
  let scannerFailing: ReadinessCondition | undefined;
  const restarted =
    !input.scannerStatus &&
    (await scannerService({
      stateDir: statusStateDir,
      ...input.scannerRecovery,
    })
      .recover()
      .catch(() => false));
  if (
    !input.scannerStatus &&
    input.abandonedPause &&
    (await resumeAbandonedPause({ ...input.abandonedPause, stateDir: statusStateDir }).catch(
      () => false
    ))
  )
    input.abandonedPause.onAbandonedPauseResumed?.();
  const receipt = await scannerReceipt(statusStateDir);
  const attempt = await readFile(
    join(statusStateDir, 'scanner/service-replacement/result.json'),
    'utf8'
  )
    .then(
      (text) =>
        JSON.parse(text) as {
          authorizationRequired?: boolean;
          stopped?: boolean;
          pid?: number;
          startedAt?: number;
          fallback?: boolean;
          candidateError?: string;
          fallbackError?: string;
        }
    )
    .catch(() => undefined);
  const pid = attempt?.pid ?? receipt?.snapshot.lifecycle.pid;
  let alive = false;
  if (pid)
    try {
      process.kill(pid, 0);
      alive = true;
    } catch {
      /* exited */
    }
  if (!input.scannerStatus) {
    const state = JSON.parse(
      await readFile(join(statusStateDir, 'scanner/state.json'), 'utf8').catch(() => 'null')
    ) as {
      boundary?: string;
      consent?: { disclosureVersion: string; roots?: string[] };
      devReleaseSource?: boolean;
      config: { roots: string[]; exclusions?: string[] };
    } | null;
    const snapshot = receipt?.snapshot;
    const heartbeat = snapshot?.heartbeat.lastSuccess;
    if (snapshot?.devReleaseSource || state?.devReleaseSource)
      scannerReason = { kind: 'scanner_not_verified', reason: 'dev_release_source' };
    // The scanner's own sign-in was refused. Its own reason code: the shared
    // credential_revoked sentence names an editor, which is the wrong part.
    if (snapshot?.lifecycle.reason === 'credential_revoked')
      scannerReason = {
        kind: 'login_pending',
        component: 'scanner',
        reason: 'scanner_signed_out',
        action: 'mnemonik repair',
      };
    // Paused because its consent names an older notice: resume cannot help.
    else if (pausedForConsent(receipt))
      scannerReason = {
        kind: 'consent_pending',
        component: 'scanner',
        reason: 'scanner_consent_required',
        action: SCANNER_APPROVAL_ACTION,
        approval: SCANNER_APPROVAL_NOTE,
      };
    else if (snapshot?.lifecycle.state === 'paused')
      scannerReason = {
        kind: 'scanner_not_verified',
        reason: 'scanner_paused',
        action: 'mnemonik scanner resume',
      };
    else if (state?.consent && !scannerReason) {
      // A newer scanner waits for the same approval; the current one keeps indexing.
      const expected = await (
        input.expectedDisclosureVersion ?? expectedScannerDisclosureVersion
      )().catch(() => undefined);
      // The running scanner keeps indexing, so the machine stays READY with the
      // step named, as the console shows it.
      if (expected && !disclosureCovers(state.consent.disclosureVersion, expected))
        scannerReason = {
          kind: 'update_pending',
          component: 'scanner',
          reason: 'scanner_update_consent_required',
          action: SCANNER_APPROVAL_ACTION,
          approval: SCANNER_APPROVAL_NOTE,
        };
    }
    if (
      state &&
      alive &&
      snapshot?.lifecycle.pid === pid &&
      !restarted &&
      (snapshot?.lifecycle.state === 'running' || snapshot?.lifecycle.state === 'starting') &&
      heartbeat &&
      Date.now() - heartbeat < SCANNER_RECEIPT_STALE_MS
    ) {
      scannerStatus = {
        roots: state.config.roots,
        exclusions: state.config.exclusions ?? [],
        repositories: [],
      };
      const missing = await approvedFoldersGone(state.consent?.roots ?? []);
      scannerHeartbeat = {
        at: new Date(heartbeat).toISOString(),
        version: snapshot.version,
        disclosureVersion: state.consent?.disclosureVersion ?? null,
        ...(missing ? { missingApprovedRoots: missing } : {}),
      };
    }
    // A running scanner that says it is failing. A refused credential already
    // has its own line above, and a scanner that is not running says so elsewhere.
    if (
      snapshot?.failure &&
      snapshot.failure.kind !== 'credential_refused' &&
      alive &&
      snapshot.lifecycle.pid === pid &&
      (snapshot.lifecycle.state === 'running' || snapshot.lifecycle.state === 'starting')
    )
      scannerFailing = {
        kind: 'selected_component_failed',
        component: 'scanner',
        reason: 'scanner_failing',
        action: 'mnemonik doctor',
      };
    if (restarted)
      scannerReason = {
        kind: 'scanner_not_verified',
        component: 'scanner',
        reason: 'scanner_restart_requested',
        action: SCANNER_RESTART_ACTION,
      };
  }
  const installationConditions: ReadinessCondition[] = [
    ...(input.installationConditions ?? []),
    ...((await input.pendingInstallationConditions) ?? []),
    ...(scannerReason ? [scannerReason] : []),
    ...(scannerFailing ? [scannerFailing] : []),
    ...(input.preflight.status === 'ready'
      ? []
      : [
          // Name the check that failed, because the person can only fix that one.
          input.preflight.node.supported
            ? {
                kind: 'host_trust_pending' as const,
                reason: 'Mnemonik could not be reached from this machine.',
                action: 'Check the internet connection on this computer, then try again.',
              }
            : {
                kind: 'host_trust_pending' as const,
                reason: `Node ${input.preflight.node.version} is installed. Mnemonik needs Node 24 or newer.`,
                action: 'Install Node 24 from https://nodejs.org/en/download, then try again.',
              },
        ]),
    ...(scannerStatus?.repositories
      .filter((repository) => !repository.selected)
      .map((repository) => ({
        kind: 'scanner_omitted' as const,
        component: repository.path,
        reason: `${repository.path} is not connected.`,
        action: `mnemonik add ${repository.path}`,
      })) ?? []),
  ];
  if (attempt && !restarted) {
    const checkedAt = receipt?.recordedAt ?? 0;
    const healthy =
      alive &&
      scannerAttemptHealthy(
        receipt,
        { pid: attempt.pid, startedAt: attempt.startedAt ?? Infinity },
        true
      ) &&
      Date.now() >= checkedAt &&
      Date.now() - checkedAt <= SCANNER_RECEIPT_STALE_MS;
    const reason = attempt.stopped
      ? 'scanner_stopped'
      : attempt.authorizationRequired
        ? 'mac_authorization_required'
        : healthy
          ? attempt.fallback
            ? 'scanner_replacement_rolled_back'
            : undefined
          : attempt.fallbackError
            ? attempt.fallbackError === 'scanner_fallback_missing'
              ? 'scanner_replacement_candidate_failed'
              : 'scanner_replacement_failed'
            : alive && Date.now() - (attempt.startedAt ?? 0) <= SCANNER_HANDOFF_BUDGET_MS
              ? 'scanner_replacement_pending'
              : 'scanner_replacement_interrupted';
    if (reason) {
      const detail = [attempt.candidateError, attempt.fallbackError].filter(Boolean).join('; ');
      const failure = new ScannerServiceLimited(reason, detail);
      installationConditions.push({
        kind:
          reason === 'mac_authorization_required'
            ? 'login_pending'
            : reason === 'scanner_replacement_pending' || reason === 'scanner_stopped'
              ? 'scanner_not_verified'
              : 'selected_component_failed',
        component: 'scanner',
        reason: detail ? `${reason}: ${detail}` : reason,
        action: failure.action,
      });
    }
  }
  const owned = await readOwnership(statusStateDir);
  const details = { ...input.details };
  // A plain folder holding no project file has no project to report. A repository,
  // or a folder the scanner watches, still has one even before it is connected.
  const resolved = projectStatusRead ? await projectStatusRead : undefined;
  const candidate =
    !!resolved &&
    (resolved.identity !== 'absent' ||
      (await stat(join(resolved.resolvedRoot, '.git')).then(
        () => true,
        () => false
      )) ||
      (scannerStatus?.roots ?? []).some((root) => contains(root, resolved.resolvedRoot)));
  const projectStatus = candidate ? resolved : undefined;
  const pending = projectStatus
    ? await pendingProjectSetup(projectStatus.resolvedRoot).catch(() => [])
    : [];
  const setupConditions: ReadinessCondition[] = pending.map((diagnostic) => ({
    kind: 'project_identity_choice_pending',
    reason: 'A local hook reports pending project setup.',
    action: diagnostic.action,
  }));
  installationConditions.unshift(...setupConditions);
  const hosts = (
    input.configuredHosts ??
    owned.targets.filter((target) => target.component === 'hooks').map((target) => target.host)
  ).filter((host) =>
    hostOrder.includes(host as (typeof hostOrder)[number])
  ) as (typeof hostOrder)[number][];
  const hookConditions =
    input.projectHookConditions ??
    (await hookStatusConditions({ stateDir: statusStateDir }, hosts));
  installationConditions.push(...hookConditions);

  const document = buildStatusDocument({
    installationConditions,
    projectStatus,
    scannerStatus,
    scannerHeartbeat,
    scannerReported: typeof receipt?.snapshot.heartbeat.lastSuccess === 'number',
    projectHookConditions: hookConditions,
    configuredHosts: input.configuredHosts,
    details,
    generatedAt: input.generatedAt,
  });
  return {
    ...document,
    launcher: await launcherStatus({
      stateDir: statusStateDir,
      home: input.home,
      ...input.launcher,
    }),
    cliCredential: await cliCredentialStatus({
      stateDir: statusStateDir,
    }),
  };
}

const serializeReadiness: typeof baseReadiness = (input) => devReadiness(baseReadiness(input));

/** One installed coding tool on this machine, for `mnemonik status`. */
export interface CodingToolStatus {
  host: string;
  name: string;
  /** Its MCP connection's authorization; the evidence is in `authorizations`. */
  mcp: McpState;
  /** Its hooks' own authorization, from this machine's files and the tool's own trust records. */
  hooks: HooksState;
  /** Commands the agent runs to fix what is wrong with this tool, in order; empty when none. */
  actions: string[];
  /**
   * Steps only the person can take, inside the coding tool, in plain words
   * (Claude Code and Cursor authorize MCP only there); empty when none.
   */
  personSteps: string[];
}

/**
 * Mnemonik Companion in Hermes, as Hermes's own sign-in store has it. What the
 * account's plan allows is the server's to say, when Companion is used.
 */
export type CompanionState = 'authorized' | 'not_authorized' | 'unchecked';
export const companionState = (stored: StoredAuthorization): CompanionState =>
  stored.state === 'authorized' || stored.state === 'renewable'
    ? 'authorized'
    : stored.state === 'missing'
      ? 'not_authorized'
      : 'unchecked';
export const companionLines: Record<CompanionState, string> = {
  authorized: 'Hermes Agent Companion: authorized.',
  not_authorized: 'Hermes Agent Companion: not authorized. Run: mnemonik connect hermes',
  unchecked: 'Hermes Agent Companion: installed. Its authorization could not be checked.',
};

/** One line of the authorization block, with the evidence behind it. */
export type AuthorizationEntry =
  | ({ component: 'mcp'; host: string; line: string } & McpAuthorization)
  | { component: 'hooks'; host: string; state: HooksState; line: string }
  | { component: 'companion'; host: string; state: CompanionState; line: string }
  | { component: 'scanner'; state: ScannerAuthorizationState; line: string }
  | ({ component: 'cli'; line: string } & CliSignIn);

/**
 * How a tool whose MCP connection is not authorized gets authorized again: a
 * step inside the tool for the tools only the person can authorize (Claude
 * Code, Cursor), else the short command an agent runs, handing the person the
 * link it prints (Codex).
 */
function signInFix(host: string): { command: string } | { step: string } {
  const signIn = CODING_TOOL_SIGN_IN[host as keyof typeof CODING_TOOL_SIGN_IN];
  return signIn?.kind === 'in_tool'
    ? { step: signIn.step }
    : { command: `mnemonik connect ${host}` };
}

/** The coding tools the installer connected. Mnemonik Companion alone connects none. */
async function ownedCodingTools(stateDir: string) {
  return (await readOwnership(stateDir)).targets
    .filter((target) => target.component !== 'companion')
    .map((target) => target.host);
}

/** The coding tools installed on this machine: chosen at install or marked in their own settings. */
export async function installedCodingTools(home: string, stateDir: string) {
  const owned = await ownedCodingTools(stateDir);
  return (await localEditorStatus(home)).filter(
    (editor) => editor.marked || owned.includes(editor.host)
  );
}

const hookConditionKinds = new Set([
  'hooks_missing',
  'hook_not_verified',
  'host_trust_pending',
  'selected_component_failed',
]);

/** The hooks' own authorization, as hookAuthorizations reads it. */
export type HookCredentialState = 'authorized' | 'not_authorized' | 'unchecked';

/**
 * Each tool's hooks' own authorization: the credential the installer recorded
 * for them (or their command names), stored here, inside its refresh window,
 * and not refused by the server to a hook since it was written. Hooks that name none sign in some other way, which is not read here.
 */
export async function hookAuthorizations(
  stateDir: string,
  editors: ReadonlyArray<{ host: string; credentialFamily?: string }>,
  now = Date.now()
): Promise<Map<string, HookCredentialState>> {
  const owned = (await readOwnership(stateDir)).targets;
  const credentials = createCliCredentials({ stateDir });
  return new Map(
    await Promise.all(
      editors.map(async (editor) => {
        const id =
          owned.find((target) => target.host === editor.host && target.component === 'hooks')
            ?.credentialFamily || editor.credentialFamily;
        if (!id) return [editor.host, 'unchecked'] as const;
        const family = await credentials.readFamily(id).catch(() => null);
        // A hook the server refused records it; the stored family is then not working.
        const refused = await credentials.readRefusal(id).catch(() => null);
        return [
          editor.host,
          family && !refused && Date.parse(family.refreshExpiresAt) > now
            ? 'authorized'
            : 'not_authorized',
        ] as const;
      })
    )
  );
}

/** The hooks' state from this machine's files, their own authorization, and the conditions found. */
function hooksState(
  host: string,
  installed: boolean,
  credential: HookCredentialState | undefined,
  conditions: readonly ReadinessCondition[]
): HooksState {
  const mine = conditions.filter(
    (condition) => condition.component === host && hookConditionKinds.has(condition.kind)
  );
  if (mine.some((condition) => condition.kind === 'host_trust_pending')) return 'trust_pending';
  const missing = mine.find(
    (condition) =>
      condition.kind === 'hooks_missing' ||
      (condition.kind === 'selected_component_failed' && /hooks/u.test(condition.reason))
  );
  if (missing && !/sign-in/u.test(missing.reason)) return 'not_installed';
  if (!installed) return 'not_installed';
  if (missing || credential === 'not_authorized') return 'not_authorized';
  const unverified = mine.find((condition) => condition.kind === 'hook_not_verified');
  if (unverified) return /not installed/u.test(unverified.reason) ? 'not_installed' : 'unchecked';
  return credential === 'unchecked' ? 'unchecked' : 'authorized';
}

/** A tool whose MCP authorization ended here is a condition of the installation (withCodingTools). */
const ended = (mcp: McpAuthorization | undefined) =>
  mcp?.state === 'not_authorized' &&
  (mcp.reason === 'revoked_or_expired' || mcp.reason === 'not_held');

export function codingToolStatuses(
  editors: ReadonlyArray<{ host: string; name: string; hooks: boolean }>,
  conditions: readonly ReadinessCondition[],
  mcp: ReadonlyMap<string, McpAuthorization>,
  hookCredentials: ReadonlyMap<string, HookCredentialState> = new Map()
): CodingToolStatus[] {
  return editors.map((editor) => {
    const hooks = hooksState(
      editor.host,
      editor.hooks,
      hookCredentials.get(editor.host),
      conditions
    );
    const trust = conditions.find(
      (condition) => condition.kind === 'host_trust_pending' && condition.component === editor.host
    );
    const authorization = mcp.get(editor.host);
    const authorizeNeeded = authorization?.state === 'not_authorized';
    const fix = signInFix(editor.host);
    return {
      host: editor.host,
      name: editor.name,
      mcp: authorization?.state ?? 'unchecked',
      hooks,
      actions: [
        ...(hooks === 'not_installed' || hooks === 'not_authorized' ? ['mnemonik repair'] : []),
        ...(hooks === 'trust_pending' && trust?.action ? [trust.action] : []),
        ...(authorizeNeeded && 'command' in fix ? [fix.command] : []),
      ],
      personSteps: authorizeNeeded && 'step' in fix ? [fix.step] : [],
    };
  });
}

const stateRank: Record<ReadinessDocument['installation']['state'], number> = {
  READY: 0,
  LIMITED: 1,
  ACTION_REQUIRED: 2,
  FAILED: 3,
};

/**
 * The status document with each tool's state added. A tool whose MCP
 * authorization here was revoked, expired, or is no longer held by the tool,
 * hooks or a scanner whose own authorization is missing, expired or refused,
 * is a condition of the installation: status never says the machine is
 * working while one is. A tool never authorized here is not (it may simply be
 * unused); its line says how to authorize it.
 */
export function withCodingTools<
  T extends ReadinessDocument & { conditions?: readonly ReadinessCondition[] },
>(
  document: T,
  tools: readonly CodingToolStatus[],
  mcp: ReadonlyMap<string, McpAuthorization>,
  /** The scanner's own authorization; one that is gone is a condition too, said once. */
  scanner?: ScannerAuthorizationState
): T & { codingTools: CodingToolStatus[] } {
  const scannerSaid = (document.conditions ?? []).some(
    (condition) => condition.component === 'scanner' && condition.kind === 'login_pending'
  );
  const signedOut: ReadinessCondition[] = [
    ...((scanner === 'not_authorized' || scanner === 'refused') && !scannerSaid
      ? [
          {
            kind: 'login_pending' as const,
            component: 'scanner',
            reason: 'scanner_signed_out',
            action: 'mnemonik repair',
          },
        ]
      : []),
    ...tools
      .filter((tool) => ended(mcp.get(tool.host)))
      .map((tool): ReadinessCondition => {
        const fix = signInFix(tool.host);
        return {
          kind: 'login_pending',
          component: tool.host,
          reason: mcpNotAuthorizedReason(tool.name),
          action: 'step' in fix ? fix.step : fix.command,
        };
      }),
    ...tools
      .filter(
        (tool) =>
          tool.hooks === 'not_authorized' &&
          !(document.conditions ?? []).some(
            (condition) => condition.component === tool.host && condition.kind === 'hooks_missing'
          )
      )
      .map((tool): ReadinessCondition => ({
        kind: 'hooks_missing',
        component: tool.host,
        reason: hooksNotAuthorizedReason(tool.name),
        action: 'mnemonik repair',
      })),
  ];
  if (!signedOut.length) return { ...document, codingTools: [...tools] };
  const added = reduceReadiness(signedOut);
  const installation = document.installation;
  return {
    ...document,
    installation: {
      state:
        stateRank[added.state] > stateRank[installation.state] ? added.state : installation.state,
      reasons: [...installation.reasons, ...added.reasons],
      actions: [...installation.actions, ...added.actions],
    },
    conditions: [...(document.conditions ?? []), ...signedOut],
    codingTools: [...tools],
  };
}

/**
 * Background indexing's own authorization on this computer: set up, its
 * credential stored here and inside its refresh window, and no refusal
 * reported by the running scanner. The server's record of it is not asked.
 */
export async function scannerAuthorization(
  stateDir: string,
  now = Date.now()
): Promise<ScannerAuthorizationState> {
  const state = JSON.parse(
    await readFile(join(stateDir, 'scanner/state.json'), 'utf8').catch(() => 'null')
  ) as { config?: { credentialFamilyId?: unknown } } | null;
  if (!state) return 'not_set_up';
  const receipt = await scannerReceipt(stateDir).catch(() => null);
  if (receipt?.snapshot?.lifecycle?.reason === 'credential_revoked') return 'refused';
  const id = state.config?.credentialFamilyId;
  // An older scanner signs in some other way, which is not read here.
  if (typeof id !== 'string') return 'unchecked';
  const family = await createCliCredentials({ stateDir })
    .readFamily(id)
    .catch(() => null);
  return family && Date.parse(family.refreshExpiresAt) > now ? 'authorized' : 'not_authorized';
}

/**
 * The authorization block of `status`: each tool's MCP connection and hooks,
 * then the scanner and the CLI, one line each, never dropped. A state the
 * installation's attention lines already give a step for says only what is wrong.
 */
export function authorizationEntries(input: {
  tools: readonly CodingToolStatus[];
  mcp: ReadonlyMap<string, McpAuthorization>;
  /** Undefined when Mnemonik Companion is not installed in Hermes. */
  companion?: StoredAuthorization;
  conditions: readonly ReadinessCondition[];
  scanner: ScannerAuthorizationState;
  cli: CliSignIn;
}): AuthorizationEntry[] {
  const stepped = (component: string, kinds: ReadonlySet<string>) =>
    input.conditions.some(
      (condition) => condition.component === component && kinds.has(condition.kind)
    );
  const entries: AuthorizationEntry[] = [];
  for (const tool of input.tools) {
    const mcp = input.mcp.get(tool.host) ?? mcpAuthorization(undefined, undefined);
    entries.push({
      component: 'mcp',
      host: tool.host,
      ...mcp,
      line: mcpLine(tool.name, tool.host, mcp),
    });
    entries.push({
      component: 'hooks',
      host: tool.host,
      state: tool.hooks,
      line: hooksLine(tool.name, tool.hooks, stepped(tool.host, hookConditionKinds)),
    });
  }
  if (input.companion) {
    const state = companionState(input.companion);
    entries.push({ component: 'companion', host: 'hermes', state, line: companionLines[state] });
  }
  entries.push({
    component: 'scanner',
    state: input.scanner,
    line: scannerLine(input.scanner, stepped('scanner', new Set(['login_pending']))),
  });
  entries.push({ component: 'cli', ...input.cli, line: cliLine(input.cli) });
  return entries;
}
