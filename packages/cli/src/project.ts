import { humanReason, projectActionSentence } from './humanReason.js';
import { createCliCredentials } from './auth/credentials.js';
import { createInterface, type Interface } from 'node:readline';
import { execFile } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { Readable } from 'node:stream';
import type { createCredentialAdapter } from '@mnemonik/credentials';
import {
  cancelProjectSetup,
  createProjectSetupExecutor,
  type ConfirmSetupPlan,
  type ExecutorDependencies,
  type EnsureOptions,
  type Owner,
  type SetupResult,
} from '@mnemonik/local-setup';
import {
  resolveProjectIdentity,
  selectRemote,
  type ProjectIdentityResolution,
  type RepositoryFingerprint,
  type RepositoryRemote,
} from '@mnemonik/shared';
import type { Output } from './output.js';
import {
  accountActions,
  createServerTransport,
  ServerActionRequiredError,
  signInFailureState,
  type CliIssueContext,
} from './transport/server.js';
import { evaluateRoot, hermesProjectName } from './project/eligibility.js';
import {
  identityHash,
  ownerLabel,
  readExecutorState,
  saveCommandRecord,
  type ProjectCommandRecord,
} from './project/records.js';

export interface ProjectExecutor {
  /**
   * Which project the folder is in, by the nearest `.mnemonik.json`; with
   * `namedRoot`, exactly the folder a person named for init, link or setup.
   */
  resolveProjectIdentity(
    cwd: string,
    options?: { namedRoot?: boolean }
  ): Promise<ProjectIdentityResolution>;
  ensureProject(options: EnsureOptions): Promise<SetupResult>;
  stage(options: EnsureOptions, confirm?: ConfirmSetupPlan): Promise<SetupResult>;
  apply(options: EnsureOptions): Promise<SetupResult>;
  rollback(options: EnsureOptions): Promise<SetupResult>;
}

/** A path as one shell word, quoted only when it needs to be. */
const shellWord = (value: string): string =>
  /^[\w@%+=:,./-]+$/u.test(value) ? value : `"${value.replace(/(["\\$`])/gu, '\\$1')}"`;

/**
 * The command that gives each offered answer, for an agent that reads JSON.
 * An action no command can give is left out.
 */
export function answerCommands(
  actions: readonly string[],
  root: string,
  details: {
    candidates?: Array<{ projectId: string }>;
    projectId?: string;
    confirmMismatch?: boolean;
    replace?: boolean;
  } = {}
): Array<{ action: string; command: string }> {
  const folder = shellWord(root);
  const linkFlags = (projectId: string, extra: string) =>
    `mnemonik project link ${projectId} ${folder}${extra} --non-interactive --apply`;
  return actions.flatMap((action) => {
    if (action === 'cancel')
      return [{ action, command: `mnemonik project setup ${folder} --cancel` }];
    if (action === 'rerun_with_apply')
      return [{ action, command: `mnemonik project setup ${folder} --non-interactive --apply` }];
    if (action === 'link')
      return (details.candidates ?? []).map((candidate) => ({
        action,
        command: linkFlags(candidate.projectId, ''),
      }));
    if ((action === 'confirm_mismatch' || action === 'replace') && details.projectId) {
      // Keep the other choice on a retry for this same project.
      const confirm = action === 'confirm_mismatch' || details.confirmMismatch;
      const replace = action === 'replace' || details.replace;
      const extra = (confirm ? ' --confirm-mismatch' : '') + (replace ? ' --replace' : '');
      return [{ action, command: linkFlags(details.projectId, extra) }];
    }
    return [];
  });
}

/**
 * The folder Mnemonik connects when a person names `folder`: the project it is
 * in (the nearest `.mnemonik.json`; a linked worktree's main checkout), or
 * exactly the folder named when it is in none. A subfolder belongs to its
 * project, so naming one connects that project's folder, never a new project.
 */
export async function projectFolderFor(
  folder: string,
  resolver: Pick<ProjectExecutor, 'resolveProjectIdentity'>
): Promise<string> {
  const resolution = await resolver.resolveProjectIdentity(folder);
  return resolution.kind === 'absent' || resolution.kind === 'git_unavailable'
    ? folder
    : resolution.root;
}

/** Set up exactly `root`, a folder projectFolderFor chose. */
export async function ensureProjectRoot(
  root: string,
  executor: ProjectExecutor
): Promise<SetupResult> {
  return executor.ensureProject({ cwd: root, allowCreate: true, namedRoot: true });
}

const refusalReasons: Record<string, string> = {
  filesystem_root: 'Mnemonik does not index a whole disk.',
  home_directory: 'Mnemonik does not index your whole home folder.',
  temporary_directory: 'Mnemonik does not index the temporary folder.',
  mnemonik_state_directory: 'That folder holds Mnemonik settings.',
  user_data_directory: 'That folder holds program settings.',
  host_config_directory: 'That folder holds coding tool settings.',
  broad_workspace_parent: 'It holds several projects, and Mnemonik would index all of them.',
  not_found: 'Its project file names a project this account cannot open.',
  project_access_denied: 'Its project file names a project this account cannot open.',
  archived: 'Its project is archived.',
  blocked: 'Its project belongs to an account that is on hold.',
  deleted: 'Its project was deleted.',
  fingerprint_mismatch:
    'Its Git remote does not match the repository this project was set up with.',
  confirmation_required: 'Mnemonik has not seen this folder on this machine before.',
  invalid_identity: 'Its project file cannot be read.',
  malformed: 'Its project file cannot be read.',
  unknown_version: 'Its project file was written by a newer version of Mnemonik.',
  identity_too_large: 'Its project file is too large to keep a copy of.',
  identity_changed: 'Its project file changed while Mnemonik was working.',
  repository_changed: 'The project folder or its Git remote changed during confirmation.',
  setup_plan_changed: 'The folder or proposed project changed during confirmation.',
  operation_context_changed: 'Another Mnemonik command is part-way through connecting it.',
  rollback_in_progress: 'An undo of an earlier setup is still running for that folder.',
  operation_rolled_back: 'An earlier setup of that folder was undone.',
  record_invalid: 'Mnemonik cannot read its own notes about that folder.',
  record_missing: 'Mnemonik has no notes about that folder to finish.',
  not_staged: 'Nothing was prepared for that folder yet.',
  invalid_server_result: 'Mnemonik got an answer it could not use.',
  identity_exists: 'It is already connected to a different project.',
};

const AGAIN = 'Run the command again.';
const CHOOSE_ONE = 'Choose a single project folder and run mnemonik add on that folder.';
const SIGN_IN = 'Sign in to the account that owns that project, then run the command again.';
const FRESH_FILE = 'Delete the .mnemonik.json file in that folder, then run the command again.';
const refusalSteps: Record<string, string> = {
  filesystem_root: CHOOSE_ONE,
  home_directory: CHOOSE_ONE,
  temporary_directory: CHOOSE_ONE,
  mnemonik_state_directory: CHOOSE_ONE,
  user_data_directory: CHOOSE_ONE,
  host_config_directory: CHOOSE_ONE,
  broad_workspace_parent: CHOOSE_ONE,
  not_found: SIGN_IN,
  project_access_denied: SIGN_IN,
  blocked: SIGN_IN,
  archived: 'Restore the project in the Mnemonik web console, then run the command again.',
  deleted: FRESH_FILE,
  invalid_identity: FRESH_FILE,
  malformed: FRESH_FILE,
  unknown_version: 'Update Mnemonik on this machine, then run the command again.',
  identity_too_large: FRESH_FILE,
  fingerprint_mismatch:
    'Run mnemonik project link <project id> --confirm-mismatch in that folder to connect it anyway.',
  confirmation_required: 'Run mnemonik project setup in that folder to confirm it.',
  identity_changed: AGAIN,
  repository_changed: 'Check the folder and Git remote, then run the link command again.',
  setup_plan_changed: 'Run mnemonik project setup again to review the new plan.',
  operation_context_changed:
    'Run mnemonik project setup --cancel in that folder, then run the command again.',
  rollback_in_progress: 'Wait for it to finish, then run the command again.',
  operation_rolled_back: 'Run mnemonik project setup in that folder to set it up again.',
  not_staged: AGAIN,
  invalid_server_result: AGAIN,
  record_invalid: 'Run mnemonik doctor on this machine, then run the command again.',
  record_missing: 'Run mnemonik project setup in that folder.',
  identity_exists: 'Run mnemonik project link <project id> --replace in that folder.',
};

/** Does Mnemonik have plain words for this state? */
export const hasRefusalWords = (reason: string): boolean => reason in refusalReasons;

/** No bare line: name the folder, say why in plain words, give the one command. */
export function folderRefusalMessage(reason: string, root: string): string[] {
  const name = basename(root);
  return [
    `${name} was not connected. ${refusalReasons[reason] ?? 'Mnemonik could not finish connecting it.'}`,
    refusalSteps[reason] ?? `Run mnemonik status in ${name} and follow the first step.`,
  ];
}

export function projectLimitMessage(
  result: SetupResult,
  roots: string | readonly string[]
): string[] | undefined {
  if (!('state' in result) || result.state !== 'project_limit_reached') return undefined;
  const details = result as unknown as Record<string, unknown>;
  const limit = typeof details.limit === 'number' ? details.limit : 1;
  const tier = typeof details.tier === 'string' ? details.tier : limit === 1 ? 'free' : 'plan';
  const plan = tier === 'plan' ? 'current' : `${tier[0]?.toUpperCase()}${tier.slice(1)}`;
  const allowance = limit === 1 ? 'one project' : `${limit} projects`;
  const skipped = (Array.isArray(roots) ? roots : [roots]).map((root) => basename(root));
  const subject =
    skipped.length === 1 ? skipped[0] : `${skipped[0]} and ${skipped.length - 1} more`;
  return [
    `${subject} ${skipped.length === 1 ? 'was' : 'were'} not connected. The ${plan} plan includes ${allowance}.`,
    'To connect more projects, upgrade your plan via the Mnemonik web console.',
  ];
}

export const insideProjectLine = (name: string, projectFolder: string): string =>
  `${name} is part of the project in ${projectFolder}, so Mnemonik connects that folder.`;

export const connectedProjectsMessage = (roots: string[]): string =>
  roots.length === 1
    ? `  ✓ Connected ${basename(roots[0] ?? '')}.`
    : `  ✓ Connected ${roots.length} project folders.`;

export const projectExecutor = (dependencies: ExecutorDependencies): ProjectExecutor => {
  const executor = createProjectSetupExecutor(dependencies);
  return {
    resolveProjectIdentity: (cwd, options) =>
      dependencies.resolver.resolveProjectIdentity(cwd, options),
    ...executor,
  };
};

export type ServerProjectState =
  'access' | 'archived' | 'deleted' | 'suspended' | 'mismatch' | 'not_found';

export interface ProjectReadTransport {
  getDefaultOwner(bearer: string): Promise<Owner | undefined>;
  readProjectState(
    projectId: string,
    bearer: string,
    localFingerprint?: RepositoryFingerprint | null
  ): Promise<{ state: ServerProjectState; allowedActions?: string[] }>;
}

export interface RealProjectRuntimeOptions {
  /** Roots individually approved by the person for this install. */
  selectedRoots?: boolean;
  apiBase?: string;
  resource?: string;
  fetch?: typeof fetch;
  stateDir?: string;
  credentials?: ReturnType<typeof createCredentialAdapter>;
  getCliBearer?: () => Promise<string | { status: string; reason: string }>;
  requestId?: string;
  fault?: ExecutorDependencies['fault'];
  /** Epoch ms after which the server transport sends nothing (see ensureProjectForAgent). */
  deadline?: number;
}

const gitEnvironment = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { LC_ALL: 'C' };
  for (const key of ['PATH', 'HOME', 'LANG', 'SYSTEMROOT', 'TEMP', 'TMP', 'USERPROFILE'])
    if (process.env[key] !== undefined) env[key] = process.env[key];
  return env;
};

const git = (cwd: string, args: string[]): Promise<string> =>
  new Promise((resolvePromise, reject) =>
    execFile(
      'git',
      args,
      { cwd, timeout: 2_000, encoding: 'utf8', env: gitEnvironment() },
      (error, stdout) => (error ? reject(error) : resolvePromise(stdout))
    )
  );

export async function repositoryFingerprint(root: string): Promise<RepositoryFingerprint | null> {
  let names: string[];
  try {
    names = (await git(root, ['remote'])).split(/\r?\n/u).filter(Boolean);
  } catch {
    return null;
  }
  const remotes: RepositoryRemote[] = await Promise.all(
    names.map(async (name) => {
      const urls = async (push: boolean) => {
        try {
          return (
            await git(root, ['remote', 'get-url', '--all', ...(push ? ['--push'] : []), name])
          )
            .split(/\r?\n/u)
            .filter(Boolean);
        } catch {
          return [];
        }
      };
      return { name, fetchUrls: await urls(false), pushUrls: await urls(true) };
    })
  );
  const selected = selectRemote(remotes);
  return selected.status === 'fingerprint'
    ? {
        algorithmVersion: selected.fingerprint.algorithmVersion,
        hash: selected.fingerprint.hash,
      }
    : null;
}

// Git in a plain subproject reports the parent's remote. Use the same root
// rule for status, the link prompt and the evidence sent during setup.
function projectFingerprint(
  root: string,
  resolution: ProjectIdentityResolution,
  read = repositoryFingerprint
) {
  return resolution.kind !== 'git_unavailable' && resolution.repository.kind === 'git'
    ? read(root)
    : null;
}

export async function rootIssueContext(
  root: string,
  dependencies: {
    hmacRootBinding(version: 1, root: string): Promise<{ version: 1; hmac: string }>;
    resolveIdentity: typeof resolveProjectIdentity;
    fingerprint?: typeof repositoryFingerprint;
  }
): Promise<{
  evidence: Pick<CliIssueContext, 'deviceRootContext' | 'repositoryFingerprint'>;
  context: CliIssueContext;
}> {
  const [binding, resolution] = await Promise.all([
    dependencies.hmacRootBinding(1, root),
    // The root is already chosen: read its own identity file, not a parent's.
    dependencies.resolveIdentity(root, { namedRoot: true }),
  ]);
  const fingerprint = await projectFingerprint(root, resolution, dependencies.fingerprint);
  const evidence = {
    deviceRootContext: {
      algorithmVersion: binding.version,
      hash: Buffer.from(binding.hmac, 'base64url').toString('hex'),
    },
    repositoryFingerprint: fingerprint,
  };
  const context: CliIssueContext = {
    ...evidence,
    rootKind:
      resolution.kind !== 'git_unavailable' && resolution.repository.kind === 'plain'
        ? 'selected_non_git'
        : resolution.kind === 'git_unavailable'
          ? 'ineligible'
          : 'git',
    identityState:
      resolution.kind === 'ok' ? 'valid' : resolution.kind === 'absent' ? 'absent' : 'invalid',
    ...(resolution.kind === 'ok' ? { projectId: resolution.identity.projectId } : {}),
  };
  return { evidence, context };
}

export async function createRealProjectRuntime(options: RealProjectRuntimeOptions = {}) {
  const resolveIdentity: typeof resolveProjectIdentity = (cwd, resolverOptions) =>
    resolveProjectIdentity(cwd, { ...resolverOptions, selectedRoot: options.selectedRoots });
  const credentials =
    options.credentials ??
    createCliCredentials(options.stateDir ? { stateDir: options.stateDir } : {});
  const contexts = new Map<string, CliIssueContext>();
  const contextKey = (input: {
    deviceRootContext: { algorithmVersion: 1; hash: string };
    repositoryFingerprint: RepositoryFingerprint | null;
  }) => JSON.stringify([input.deviceRootContext, input.repositoryFingerprint]);
  const transport = createServerTransport({
    apiBase: options.apiBase,
    resource: options.resource,
    fetch: options.fetch,
    credentials,
    getCliBearer: options.getCliBearer,
    requestId: options.requestId,
    deadline: options.deadline,
    issueContext: async (input) => {
      const context = contexts.get(contextKey(input));
      if (!context)
        throw new ServerActionRequiredError({
          status: 'ACTION_REQUIRED',
          state: 'operation_context_changed',
          allowedActions: ['retry', 'cancel'],
        });
      return { ...context, ...(input.projectId ? { requestedProjectId: input.projectId } : {}) };
    },
  });
  const account = await transport.accountContext();
  const bindContext = async (root: string) => {
    const { evidence, context } = await rootIssueContext(root, {
      hmacRootBinding: (version, path) => credentials.hmacRootBinding(version, path),
      resolveIdentity,
    });
    contexts.set(contextKey(evidence), context);
    return evidence;
  };
  return {
    transport,
    getCliBearer: transport.getCliBearer,
    executor: projectExecutor({
      resolver: { resolveProjectIdentity: resolveIdentity },
      transport,
      scopeKey: `${account.userId}:${account.deviceInstallationId}`,
      bindContext,
      stateDir: options.stateDir,
      fault: options.fault,
    }),
  };
}

export interface ProjectCommandDependencies {
  output: Output;
  input: Readable;
  cwd: string;
  home?: string;
  executor?: ProjectExecutor;
  resolver?: { resolveProjectIdentity: typeof resolveProjectIdentity };
  stateDir?: string;
  getCliBearer?: () => Promise<string | undefined>;
  transport?: ProjectReadTransport;
}

export interface ProjectCommandInput {
  command: 'init' | 'setup' | 'status' | 'link';
  path?: string;
  projectId?: string;
  json: boolean;
  nonInteractive: boolean;
  apply: boolean;
  confirmMismatch: boolean;
  replace: boolean;
  /** Answer a waiting setup with cancel: clear the folder's setup notes. */
  cancel?: boolean;
  owner?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * Sentences, not a list of internal action names. Cancelling is always available,
 * and an action with no sentence of its own is left out rather than shown raw.
 */
const choiceLines = (actions: readonly string[]): string[] =>
  actions.flatMap((action) => {
    const label = projectActionSentence(action);
    return label ? [`  You can ${label.replace(/^[A-Z]/u, (c) => c.toLowerCase())}.`] : [];
  });

function actionRequired(
  output: Output,
  json: boolean,
  state: string,
  details: Record<string, unknown> = {}
): number {
  const { quiet, ...rest } = details;
  const result = { status: 'ACTION_REQUIRED', state, ...rest };
  if (json) output.json(result);
  else if (!quiet) {
    output.error(humanReason(state));
    if (Array.isArray(details.allowedActions))
      for (const line of choiceLines(details.allowedActions.map(String))) output.line(line);
  }
  return 3;
}

class Prompter {
  private readline?: Interface;
  private lines?: AsyncIterator<string>;

  constructor(
    private readonly input: Readable,
    private readonly output: Output
  ) {}

  async confirm(prompt: string): Promise<boolean> {
    this.output.line(`${prompt} [y/N]`);
    this.readline ??= createInterface({
      input: this.input,
      terminal: Boolean((this.input as Readable & { isTTY?: boolean }).isTTY),
    });
    this.lines ??= this.readline[Symbol.asyncIterator]();
    const answer = await this.lines.next();
    return /^(?:y|yes)$/i.test(answer.value?.trim() ?? '');
  }

  close(): void {
    this.readline?.close();
  }
}

function parseOwner(value: string | undefined): Owner | undefined | null {
  if (!value) return undefined;
  if (value === 'personal') return 'personal';
  if (value.startsWith('team:') && UUID.test(value.slice(5))) return { teamId: value.slice(5) };
  return null;
}

async function selectedOwner(
  explicit: string | undefined,
  bearer: string,
  transport: ProjectReadTransport | undefined
): Promise<Owner | null> {
  const parsed = parseOwner(explicit);
  if (parsed === null) return null;
  if (parsed) return parsed;
  return (await transport?.getDefaultOwner(bearer)) ?? 'personal';
}

function showPlan(output: Output, root: string, owner: Owner): void {
  output.line('Project plan');
  output.line(`  Root: ${root}`);
  output.line(`  Owner for new projects: ${ownerLabel(owner)}`);
}

function showResult(
  output: Output,
  input: ProjectCommandInput,
  result: SetupResult,
  root: string,
  owner: Owner,
  record: ProjectCommandRecord
) {
  if (input.json)
    output.json({
      ...record,
      status: result.status,
      ...('state' in result ? { state: result.state } : {}),
      ...('allowedActions' in result ? { allowedActions: result.allowedActions } : {}),
      ...('candidates' in result && Array.isArray(result.candidates)
        ? { candidates: result.candidates }
        : {}),
      ...('manualAction' in result ? { manualAction: result.manualAction } : {}),
      ...('used' in result && 'limit' in result ? { used: result.used, limit: result.limit } : {}),
      ...('allowedActions' in result
        ? {
            commands: answerCommands(result.allowedActions, root, {
              candidates:
                'candidates' in result && Array.isArray(result.candidates)
                  ? result.candidates
                  : undefined,
              projectId: record.projectId ?? undefined,
              confirmMismatch: input.confirmMismatch,
              replace: input.replace,
            }),
          }
        : {}),
      root,
      owner: ownerLabel(owner),
    });
  else {
    const state = 'state' in result ? result.state : result.status;
    if (hasRefusalWords(state))
      for (const line of folderRefusalMessage(state, root)) output.line(line);
    else output.error(humanReason(state));
    if ('candidates' in result && Array.isArray(result.candidates))
      for (const candidate of result.candidates)
        output.line(`  ${candidate.displayName} (${candidate.projectId})`);
    if ('used' in result && 'limit' in result)
      output.line(`  Projects: ${result.used} used, limit ${result.limit}`);
    if ('allowedActions' in result)
      for (const line of choiceLines(result.allowedActions)) output.line(line);
  }
}

async function finish(
  deps: ProjectCommandDependencies,
  input: ProjectCommandInput,
  result: SetupResult,
  root: string,
  reason: string,
  owner: Owner,
  beforeHash: ProjectCommandRecord['beforeHash']
): Promise<number> {
  const afterHash = await identityHash(root);
  const record: ProjectCommandRecord = {
    resolvedRoot: root,
    decisionReason: result.status === 'done' || !('state' in result) ? reason : result.state,
    chosenOwner: ownerLabel(owner),
    projectId:
      result.status === 'done'
        ? (result.projectId ?? null)
        : input.projectId && UUID.test(input.projectId)
          ? input.projectId
          : null,
    beforeHash,
    afterHash,
  };
  await saveCommandRecord(record, deps.stateDir);
  if (result.status === 'ignored') {
    if (input.json)
      deps.output.json({ ...record, status: result.status, root, owner: ownerLabel(owner) });
    else deps.output.line(`Folder ignored on this machine: ${root}`);
    return 0;
  }
  if (result.status !== 'done') {
    showResult(deps.output, input, result, root, owner, record);
    return 3;
  }
  if (input.json) deps.output.json(record);
  else {
    deps.output.line(`Project ${result.projectId ?? 'ready'} at ${root}`);
    deps.output.line(`Identity: ${root}/.mnemonik.json`);
  }
  return 0;
}

async function finishRequired(
  deps: ProjectCommandDependencies,
  input: ProjectCommandInput,
  root: string,
  reason: string,
  owner: Owner,
  state: string,
  allowedActions: string[],
  details: Record<string, unknown> = {}
): Promise<number> {
  const beforeHash = await identityHash(root);
  return finish(
    deps,
    input,
    { status: 'ACTION_REQUIRED', state, allowedActions, ...details },
    root,
    reason,
    owner,
    beforeHash
  );
}

async function statusCommand(
  input: ProjectCommandInput,
  deps: ProjectCommandDependencies
): Promise<number> {
  const cwd = input.path ?? deps.cwd;
  const resolution = await (deps.resolver?.resolveProjectIdentity ?? resolveProjectIdentity)(
    cwd,
    {}
  );
  const root = 'root' in resolution ? resolution.root : cwd;
  const projectId = resolution.kind === 'ok' ? resolution.identity.projectId : null;
  const currentHash = await identityHash(root);
  const reachable = await lstat(root).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  );
  const bearer = await deps.getCliBearer?.();
  const server =
    projectId && bearer && deps.transport
      ? await deps.transport.readProjectState(
          projectId,
          bearer,
          await projectFingerprint(root, resolution)
        )
      : undefined;
  const savedExecutorState = await readExecutorState(root, deps.stateDir);
  const executorState = !reachable && savedExecutorState ? 'unreachable' : savedExecutorState;
  const record = {
    resolvedRoot: root,
    decisionReason: resolution.kind,
    chosenOwner: 'personal' as const,
    projectId,
    beforeHash: currentHash,
    afterHash: currentHash,
    identity: resolution.kind,
    reachability: reachable ? 'reachable' : 'unreachable',
    ...(server ? { server: server.state } : {}),
    ...(executorState ? { executorState } : {}),
  };
  if (input.json) deps.output.json(record);
  else {
    deps.output.line(`Root: ${root}`);
    deps.output.line(
      resolution.kind === 'ok'
        ? 'Project identity is present.'
        : humanReason('project_setup_required')
    );
    if (!reachable) deps.output.line('Reachability: unreachable');
    if (server?.state === 'mismatch')
      deps.output.line('The Git remote differs from the one this project was set up with.');
    else if (server && server.state !== 'access') deps.output.line(humanReason(server.state));
    if (executorState && executorState !== 'done' && executorState !== 'unreachable')
      deps.output.line(humanReason(executorState));
  }
  return 0;
}

/**
 * `project setup --cancel`: the answer every waiting setup offers. Local only,
 * so it works signed out and with the server unreachable.
 */
async function cancelCommand(
  input: ProjectCommandInput,
  deps: ProjectCommandDependencies
): Promise<number> {
  const cwd = input.path ?? deps.cwd;
  const resolution = await (
    deps.executor ??
    deps.resolver ?? { resolveProjectIdentity }
  ).resolveProjectIdentity(cwd, { namedRoot: input.path !== undefined });
  const result = await cancelProjectSetup(
    'root' in resolution ? resolution.root : cwd,
    deps.stateDir
  );
  if (input.json) deps.output.json(result);
  else {
    const name = basename(result.root);
    deps.output.line(
      result.cleared ? `Setup of ${name} was cancelled.` : `Nothing was waiting for ${name}.`
    );
    if (result.restored) deps.output.line('Its project file is back as it was.');
  }
  return 0;
}

async function runProjectCommandInner(
  input: ProjectCommandInput,
  deps: ProjectCommandDependencies,
  prompts: Prompter
): Promise<number> {
  if (input.command === 'status') return statusCommand(input, deps);
  if (!deps.executor)
    return actionRequired(deps.output, input.json, 'not_signed_in', {
      allowedActions: ['mnemonik install'],
    });
  const executor = deps.executor;
  const bearer = await deps.getCliBearer?.();
  if (!bearer)
    return actionRequired(deps.output, input.json, 'not_signed_in', {
      allowedActions: ['mnemonik install'],
    });
  const owner = await selectedOwner(input.owner, bearer, deps.transport);
  if (!owner)
    return actionRequired(deps.output, input.json, 'invalid_owner', {
      allowedActions: ['choose_personal_or_team_owner', 'cancel'],
    });
  const cwd = input.path ?? deps.cwd;
  // A folder the person names becomes a project exactly there, even inside
  // another project. With no folder named, the current folder's project is
  // the one it is in (the nearest .mnemonik.json), as status reports it.
  const named = input.path !== undefined;
  const resolution = await executor.resolveProjectIdentity(
    cwd,
    named ? { namedRoot: true } : undefined
  );
  const decision = await evaluateRoot(resolution, {
    cwd,
    home: deps.home,
    allowHermesHome: true,
  });
  if (!decision.allowed) {
    if (!input.json)
      for (const line of folderRefusalMessage(decision.reason, decision.root))
        deps.output.line(line);
    return actionRequired(deps.output, input.json, decision.reason, {
      root: decision.root,
      allowedActions: ['cancel'],
      quiet: true,
    });
  }
  deps.output.setContext({ home: deps.home, projectRoot: decision.root });
  const base: EnsureOptions = {
    cwd,
    owner,
    allowCreate: input.command !== 'link',
    ...(named ? { namedRoot: true as const } : {}),
    ...(decision.reason === 'hermes_home' ? { displayName: hermesProjectName(decision.root) } : {}),
  };
  if (input.command === 'setup') {
    if ((input.nonInteractive || input.json) && !input.apply) {
      if (!input.json) {
        showPlan(deps.output, decision.root, owner);
        deps.output.line('  Existing projects have not been checked.');
      }
      return finishRequired(
        deps,
        input,
        decision.root,
        decision.reason,
        owner,
        'apply_required',
        ['rerun_with_apply', 'cancel'],
        { decisionReason: decision.reason, candidates: [] }
      );
    }
    if (!input.nonInteractive && !input.json) {
      const beforeHash = await identityHash(decision.root);
      const staged = await executor.stage(base, async ({ root, projectId, displayName }) => {
        showPlan(deps.output, root, owner);
        if (projectId) {
          const project = displayName ? `${displayName} (${projectId})` : projectId;
          deps.output.line(`  Link this folder to existing project ${project}.`);
        } else {
          deps.output.line('  Create a new project. No existing project matched.');
        }
        return prompts.confirm('Apply?');
      });
      const result = staged.status === 'staged' ? await executor.apply(base) : staged;
      return finish(deps, input, result, decision.root, decision.reason, owner, beforeHash);
    }
  }
  if (input.command === 'link') {
    if (!input.projectId || !UUID.test(input.projectId))
      return finishRequired(
        deps,
        input,
        decision.root,
        decision.reason,
        owner,
        'invalid_project_id',
        ['provide_project_uuid', 'cancel']
      );
    if (!deps.transport)
      return finishRequired(
        deps,
        input,
        decision.root,
        decision.reason,
        owner,
        'status_unavailable',
        ['retry', 'cancel']
      );
    const fingerprint = await projectFingerprint(decision.root, resolution);
    const server = await deps.transport.readProjectState(input.projectId, bearer, fingerprint);
    if (server.state === 'mismatch') {
      if (
        !input.confirmMismatch &&
        (input.nonInteractive ||
          input.json ||
          !(await prompts.confirm(
            "This folder's Git remote differs from the project's. Link anyway?"
          )))
      ) {
        return finishRequired(
          deps,
          input,
          decision.root,
          decision.reason,
          owner,
          'fingerprint_mismatch',
          ['confirm_mismatch', 'cancel']
        );
      }
      if (fingerprint) base.confirmedMismatch = { root: decision.root, fingerprint };
    } else if (server.state !== 'access') {
      return finishRequired(
        deps,
        input,
        decision.root,
        decision.reason,
        owner,
        server.state,
        server.allowedActions ?? []
      );
    }
    if (
      resolution.kind === 'ok' &&
      resolution.identity.projectId !== input.projectId &&
      !input.replace
    )
      return finishRequired(deps, input, decision.root, decision.reason, owner, 'identity_exists', [
        'replace',
        'cancel',
      ]);
    base.intent = {
      action: 'link',
      projectId: input.projectId,
      ...(input.replace ? { replace: true } : {}),
    };
  }
  const beforeHash = await identityHash(decision.root);
  let result =
    input.command === 'init'
      ? await executor.ensureProject(base)
      : await executor
          .stage(base)
          .then(async (staged) => (staged.status === 'staged' ? executor.apply(base) : staged));
  if (input.command === 'init' && !input.nonInteractive && !input.json) {
    if (result.status === 'ignored') {
      deps.output.line(`Root: ${decision.root}`);
      deps.output.line(`Identity: ${join(decision.root, '.mnemonik.json')}`);
      if (await prompts.confirm('Stop ignoring this folder and continue?'))
        result = await executor.ensureProject({ ...base, clearIgnore: true });
    } else if (
      'allowedActions' in result &&
      result.allowedActions.includes('ignore') &&
      (await prompts.confirm('Ignore this folder on this machine?'))
    )
      result = await executor.ensureProject({ ...base, ignore: true });
  }
  return finish(deps, input, result, decision.root, decision.reason, owner, beforeHash);
}

export async function runProjectCommand(
  input: ProjectCommandInput,
  deps: ProjectCommandDependencies
): Promise<number> {
  if (input.cancel) return cancelCommand(input, deps);
  const prompts = new Prompter(deps.input, deps.output);
  try {
    let effective = deps;
    if (!deps.executor && !deps.transport && !deps.getCliBearer) {
      try {
        const runtime = await createRealProjectRuntime({ stateDir: deps.stateDir });
        effective = {
          ...deps,
          executor: runtime.executor,
          transport: runtime.transport,
          getCliBearer: async () => {
            const bearer = await runtime.getCliBearer();
            return typeof bearer === 'string' ? bearer : undefined;
          },
        };
      } catch (error) {
        if (input.command !== 'status') {
          const state = accountFailure(error);
          if (!state) throw error;
          return actionRequired(deps.output, input.json, state, {
            allowedActions: [accountActions[state] ?? 'retry', 'cancel'],
          });
        }
      }
    }
    try {
      return await runProjectCommandInner(input, effective, prompts);
    } catch (error) {
      if (error instanceof ServerActionRequiredError)
        return actionRequired(deps.output, input.json, error.result.state, {
          allowedActions: error.result.allowedActions,
        });
      throw error;
    }
  } finally {
    prompts.close();
  }
}

/**
 * Why the account could not be reached, by name. A missing sign-in, an
 * unreachable server, a server fault and a refused sign-in are different
 * failures with different fixes; an error that is none of them is not one.
 */
function accountFailure(error: unknown): string | undefined {
  if (error instanceof ServerActionRequiredError) return error.result.state;
  if (error instanceof Error && error.message === 'invalid_request') return 'invalid_request';
  return undefined;
}

/**
 * The hook hands its request id over on stdin and closes it. A person or an
 * agent running the command hands over nothing, which is no request, not an
 * error.
 */
async function handoffRequestId(input: Readable): Promise<string | undefined> {
  if ((input as Readable & { isTTY?: boolean }).isTTY) return undefined;
  let text = '';
  for await (const chunk of input) {
    text += String(chunk);
    if (text.length > 4_096) throw new Error('invalid_request');
  }
  if (!text.trim()) return undefined;
  let value: { requestId?: unknown } | null;
  try {
    value = JSON.parse(text) as { requestId?: unknown } | null;
  } catch {
    throw new Error('invalid_request');
  }
  if (typeof value?.requestId !== 'string') throw new Error('invalid_request');
  return value.requestId;
}

/** How long `project ensure` may spend on server requests (the supervisor allows 30 s). */
export const PROJECT_ENSURE_DEADLINE_MS = 25_000;

export async function ensureProjectForAgent(options: {
  output: Output;
  cwd: string;
  executor?: ProjectExecutor;
  input?: Readable;
  /** The sign-in and server the other commands use; tests pass fakes. */
  runtime?: Pick<RealProjectRuntimeOptions, 'stateDir' | 'fetch' | 'getCliBearer'>;
  /** The hook passes --agent and its request id on stdin; nobody else writes there. */
  handoff?: boolean;
}): Promise<number> {
  // Every request of this run ends by this deadline, inside the 30 s the
  // hook's supervisor allows the helper: a server that never answers ends
  // the run as `unreachable` (retry) rather than leaving it running. The
  // sign-in refresh before it is bounded by CLI_REFRESH_TIMEOUT_MS (twice at
  // most, about 10 s).
  const deadline = Date.now() + PROJECT_ENSURE_DEADLINE_MS;
  let executor = options.executor;
  if (!executor)
    try {
      const bearer = await options.runtime?.getCliBearer?.();
      if (bearer !== undefined && typeof bearer !== 'string')
        throw new ServerActionRequiredError({
          status: 'ACTION_REQUIRED',
          state: signInFailureState(bearer),
          allowedActions: [],
        });
      const requestId = options.handoff
        ? await handoffRequestId(options.input ?? process.stdin)
        : undefined;
      executor = (await createRealProjectRuntime({ ...options.runtime, requestId, deadline }))
        .executor;
    } catch (error) {
      const reason = accountFailure(error);
      if (!reason) throw error;
      options.output.json({
        status: 'action_required',
        reason,
        action: accountActions[reason] ?? 'retry',
      });
      return 3;
    }
  const resolution = await executor.resolveProjectIdentity(options.cwd);
  const decision = await evaluateRoot(resolution, { cwd: options.cwd });
  if (!decision.allowed || (resolution.kind !== 'ok' && resolution.kind !== 'absent')) {
    options.output.json({
      status: 'action_required',
      reason: decision.allowed ? resolution.kind : decision.reason,
      action: 'mnemonik project init <path>',
      root: decision.root,
    });
    return 3;
  }
  const result = await executor.ensureProject({
    cwd: options.cwd,
    allowCreate: true,
  });
  options.output.json(result);
  return result.status === 'ACTION_REQUIRED' || result.status === 'project_setup_required' ? 3 : 0;
}

export async function rollbackProjectIdentity(options: {
  output: Output;
  cwd: string;
  executor?: ProjectExecutor;
}): Promise<number> {
  if (!options.executor) return 3;
  const result = await options.executor.rollback({
    cwd: options.cwd,
    allowCreate: false,
  });
  options.output.json(result);
  return result.status === 'rolled_back' ? 0 : 3;
}
