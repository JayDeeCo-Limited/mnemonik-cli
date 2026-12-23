import { humanReason, humanReport, humanIdentityState, INTERRUPTED_INSTALL, INTERRUPTED_INSTALL_MESSAGE, REGISTRY_FAILURE, approvalMessage, knownReason, SCANNER_APPROVAL_ACTION, SCANNER_APPROVAL_NOTE, SCANNER_CONSENT_MESSAGE, SCANNER_ENABLE_ACTION, SCANNER_UPDATE_CONSENT_MESSAGE, } from './humanReason.js';
import { consentDecision, consentLines } from './consent.js';
import { helpScreen } from './help.js';
import { enableScanner, updateScannerRoots } from './scanner/enable.js';
import { ABANDONED_PAUSE_RESUMED, controlScanner, pausedForConsent, scannerReceipt, } from './scanner/control.js';
import { ScannerConsentRequired, updateScanner } from './scanner/update.js';
import { deleteScannerIndex } from './scanner/data.js';
import { bundledScannerRelease, devReadiness, releaseSource, scannerReleaseSource, } from './runtime/releaseSource.js';
import { scannerService, SCANNER_LIMITED_SENTENCE, ScannerServiceLimited, } from './scanner/service.js';
import { stateDirectory } from '@mnemonik/local-setup';
import { isCredentialSessionUnavailableError } from '@mnemonik/credentials';
import { runHosts, hostSource, codexTrustConditions, logoutHost, selectOwned, } from './install/hosts.js';
import { hostOrder, launchHostLabels } from './install/adapters.js';
import { hookActivityLines, hooksLog, invocationLine, tracedHosts, } from './hooksLog.js';
import { hookTraceEnabled } from '@mnemonik/shared/hook-runtime';
import { readInstallVersions } from './install/ownership.js';
import { ensureLauncher, removeLauncher, LauncherError } from './launcher.js';
import { readFile, realpath } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { RuntimeStore, updateRuntime, } from './runtime/store.js';
import { pruneRuntimeVersions } from './runtime/retention.js';
import { recordUpdateCheck } from './runtime/updateCheck.js';
import { updateCli, cliUpdateHint } from './runtime/selfUpdate.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Output } from './output.js';
import { SCANNER_RESTART_MESSAGE } from './scanner/service.js';
import { SCANNER_FAILURE_MESSAGE, SCANNER_RETRY_MESSAGE } from './screens/journey.js';
import { renderPreflight, runPreflight } from './preflight.js';
import { postCurrentReadiness } from './installSession.js';
import { createRealProjectRuntime, ensureProjectRoot, ensureProjectForAgent, insideProjectLine, projectFolderFor, folderRefusalMessage, projectLimitMessage, runProjectCommand, } from './project.js';
import { evaluateRoot } from './project/eligibility.js';
import { accountActions } from './transport/server.js';
import { apiOrigin, describeReadiness, serializeReadiness as baseReadiness, resolveProjectIdentity, } from '@mnemonik/shared';
import { grantTransport, grantHost, grantSummaryLines, mcpAuthorization, serverAuthorization, validGrant, } from './auth/status.js';
import { claudeCodeStoredAuthorization, } from './auth/claudeCodeSignIn.js';
import { codexStoredAuthorization } from './auth/codexAuthorization.js';
import { cursorStoredAuthorization } from './auth/cursorAuthorization.js';
import { hermesGateway, HERMES_RESTART_COMMAND, } from './install/hermesGateway.js';
import { hermesStoredAuthorization, } from './auth/hermesAuthorization.js';
import { authorizeStep, mcpLine, storeNote } from './authorizationWords.js';
import { installationEmail } from './installation.js';
import { createCliAuth } from './auth/index.js';
import { OAuthProtocolError, runEditorLogin } from './auth/pkce.js';
import { currentInstallSession, ensureInstallSession } from './auth/installSession.js';
import { runIdentityMigration } from './identity/migrate.js';
import { folderList, renderScannerStatus } from './scanner/picker.js';
import { abandonInterrupted, closeUntouchedScannerRun, interrupted } from './install/journal.js';
import { installFailureReason, runInstall, } from './install/transaction.js';
import { chooseHostProfile, simulatedInstall, terminalInstallUI } from './install/ui.js';
import { CODEX_TRUST_MESSAGE, authorizationEntries, companionLines, companionState, codingToolStatuses, collectStatusDocument, hookAuthorizations, installedCodingTools, localEditorStatus, localInstallationConditions, UNREADABLE_SETTINGS_ACTION, unreadableSettingsConditions, mcpTurnOnAction, renderStatusSummaries, renderRefusals, REPORT_NOT_SENT, renderScannerFailure, scannerAuthorization, statusExitCode, withCodingTools, } from './status.js';
import { editorAuthorizationRows } from './screens/journey.js';
import { DiagnosticsError, previewDiagnostics, sendDiagnostics, } from './diagnostics.js';
export const connectFolderPrompt = (name) => `Connect ${name} to Mnemonik? [Y/n]`;
export const removeFolderPrompt = (name) => `Stop indexing ${name}? Its memories stay in your account. [y/N]`;
export const connectedFolderLine = (name) => `  ✓ Connected ${name}.`;
export const alreadyConnectedFolderLine = (name) => `  ✓ ${name} is already connected and watched.`;
export const removedFolderLine = (name) => `  ✓ ${name} is no longer connected.`;
export const projectDeletionWarning = (name) => `Deleting ${name} removes its memories, code index and summaries for everyone. This cannot be undone.`;
export const projectDeletedLine = (name) => `Deleted ${name}.`;
export const NOTHING_DELETED_LINE = 'Nothing was deleted.';
export const NOTHING_REMOVED_LINE = 'Nothing was removed.';
export const SCANNER_UNINSTALL_PROMPT = 'Uninstalling background indexing means your code on this machine is no longer\n' +
    'indexed. Agents here lose code search and file context until you set it up\n' +
    'again with mnemonik scanner enable. This also withdraws your indexing consent\n' +
    'for this machine. Type yes to continue.';
export const SCANNER_REMOVED_LINE = 'Background indexing removed from this machine.';
/** Withdraw this machine's indexing consent: revoke its scanner credential. */
async function revokeScannerCredential(deps, output, stateDir, saved) {
    const state = saved ??
        JSON.parse(await readFile(`${stateDir}/scanner/state.json`, 'utf8'));
    const bearer = await ensureCliAuth(deps, output, false);
    const response = await (deps.grantFetch ?? fetch)(`${apiOrigin()}/api/v1/component-credentials/${encodeURIComponent(state.config.credentialFamilyId)}/revoke`, { method: 'POST', headers: { Authorization: `Bearer ${bearer}` } });
    if (!response.ok)
        throw new Error(`revoke_failed_${response.status}`);
}
/**
 * Uninstalling background indexing is an opt-out. Asks first unless --confirm;
 * returns an exit code when the person did not agree, otherwise undefined.
 */
async function confirmScannerOptOut(parsed, deps, output) {
    if (parsed.flags.has('confirm'))
        return undefined;
    if (parsed.flags.has('json') || parsed.flags.has('non-interactive'))
        return actionRequired(output, parsed.flags.has('json'), 'Rerun with --confirm', '--confirm');
    output.line(SCANNER_UNINSTALL_PROMPT);
    const readline = createInterface({ input: deps.input ?? process.stdin, terminal: false });
    const answer = String((await readline[Symbol.asyncIterator]().next()).value ?? '').trim();
    readline.close();
    if (/^(?:y|yes)$/iu.test(answer))
        return undefined;
    output.line(NOTHING_REMOVED_LINE);
    return 130;
}
/** Withdraw this machine's indexing consent, then remove the scanner service. */
async function uninstallScannerOptOut(deps, output, service, json) {
    // Read the credential before removal takes the local state with it.
    const stateDir = deps.installStateDir ?? stateDirectory(process.platform, process.env, deps.home);
    const saved = await readFile(`${stateDir}/scanner/state.json`, 'utf8').then((text) => JSON.parse(text), (error) => {
        if (error.code === 'ENOENT')
            return undefined;
        throw error;
    });
    // Withdraw first: if the revoke fails, nothing is removed and the person can retry.
    if (saved)
        try {
            await revokeScannerCredential(deps, output, stateDir, saved);
        }
        catch (error) {
            output.error(humanReason(error.message));
            return 3;
        }
    await service.uninstall();
    if (json)
        output.json({ status: 'uninstalled', consent: saved ? 'withdrawn' : 'none' });
    else
        output.line(SCANNER_REMOVED_LINE);
    return 0;
}
export const dataDeletePrompt = (projectId) => `This deletes everything background indexing has sent for ${projectId} from your account. Type yes to continue.`;
export const stillWatchedLine = (root) => `The folder is still being indexed. Run mnemonik remove ${root} to stop that.`;
export const identityFileKeptLine = "This folder's .mnemonik.json still points at the deleted project. Connecting the folder again creates a new project.";
export const signedInMessage = (tool) => `${tool} MCP: authorized.`;
/** For the agent running `connect --json`: what to do with the link it was given. */
export const signInLinkReason = (tool) => `Give this link to the person to authorize ${tool} MCP. This command finishes when they do.`;
export const connectNotApprovedMessage = (tool, host) => `${tool} MCP was not authorized in time. Run mnemonik connect ${host} to try again.`;
/** Mnemonik Companion is a connection of its own, with its own sign-in. */
export const COMPANION_SIGNED_IN = 'Hermes Agent Companion: authorized.';
const COMPANION_LINK_REASON = 'Give this link to the person to authorize Mnemonik Companion in Hermes Agent. This command finishes when they do.';
const COMPANION_NOT_APPROVED = 'Mnemonik Companion was not authorized in time. Run mnemonik connect hermes to try again.';
/** Tools whose own command signs them in without a person at this terminal. */
const loginCommands = {
    codex: ['codex', 'mcp', 'login', 'mnemonik'],
    hermes: ['hermes', 'mcp', 'login', 'mnemonik', '--flow', 'browser'],
};
/** What to do when `connect hermes` could not start Hermes's sign-in itself. */
export const hermesLoginSteps = (server) => [
    `Run: hermes mcp login ${server}`,
    `On a computer with no browser, run: hermes mcp login ${server} --flow device`,
];
export const HERMES_RESTART_QUESTION = 'Hermes is running and connects to Mnemonik after a restart. Restart it now? [y/N]';
export const HERMES_RESTART_LATER = `Restart Hermes to finish: ${HERMES_RESTART_COMMAND}`;
/**
 * A Hermes that is already running keeps the connections it started with.
 * Restarting interrupts its chats, so only the person decides when. Returns
 * what is still to do, if anything.
 */
async function finishHermesSignIn(parsed, deps, output) {
    const gateway = deps.hermesGateway ?? hermesGateway;
    if (!(await gateway.running()))
        return undefined;
    if (!personPresent(parsed, deps))
        return HERMES_RESTART_LATER;
    output.line(HERMES_RESTART_QUESTION);
    const readline = createInterface({ input: deps.input ?? process.stdin, terminal: false });
    const answer = String((await readline[Symbol.asyncIterator]().next()).value ?? '').trim();
    readline.close();
    return /^(?:y|yes)$/iu.test(answer) && (await gateway.restart())
        ? undefined
        : HERMES_RESTART_LATER;
}
export function maintenanceExitCode(results) {
    if (results.some((result) => result.status === 'FAILED'))
        return 1;
    return results.every((result) => result.status === 'READY') ? 0 : 3;
}
async function retryUpdateOnce(update, failed = () => false) {
    try {
        const result = await update();
        return failed(result) ? update() : result;
    }
    catch (error) {
        // Asking again changes nothing until a person approves the updated notice.
        if (error instanceof ScannerConsentRequired)
            throw error;
        return update();
    }
}
/**
 * Whether a person is there to answer: no --json, no --non-interactive, and a
 * terminal on stdin. Without a terminal (a script, a pipe, a scheduler) the
 * commands that would open a consent or sign-in flow and wait on it (update,
 * scanner enable, add, remove) behave exactly as with --non-interactive; install
 * decides the same way in its own journey. An injected input stream counts as
 * a terminal unless it says isTTY: false, so callers that answer prompts
 * through one keep doing so.
 */
function personPresent(parsed, deps) {
    if (parsed.flags.has('automatic') ||
        parsed.flags.has('json') ||
        parsed.flags.has('non-interactive'))
        return false;
    if (deps.input)
        return deps.input.isTTY !== false;
    return process.stdin.isTTY === true;
}
/** An approval that stopped, by what the browser said. */
function approvalStopped(error, held) {
    if (error instanceof OAuthProtocolError) {
        if (error.code === 'expired_token')
            return 'scanner_approval_expired';
        if (error.code === 'access_denied')
            return 'scanner_approval_declined';
    }
    const message = error.message;
    if (message === 'consent_declined' || message === 'browser_consent_required')
        return 'scanner_approval_declined';
    return held;
}
/**
 * Hands the approval link to whoever runs the command with no person at the
 * terminal: a line on stdout, or with --json an `awaiting_approval` line ahead
 * of the result, the moment the link exists.
 */
function relayApprovalLink(output, json, reason) {
    return (url, expiresAt) => {
        if (json)
            output.json({
                status: 'awaiting_approval',
                reason,
                approvalUrl: url,
                expiresAt: new Date(expiresAt).toISOString(),
            });
        else {
            output.line(APPROVAL_LINK_LINE);
            output.line(url);
        }
    };
}
const APPROVAL_LINK_LINE = 'Give the person this link to approve the updated notice:';
/**
 * The scanner needs the person's approval of an updated notice: a release
 * names a newer one than the saved consent, or the scanner paused itself for
 * one. Ask once in the browser through the flow install uses, over the folders
 * already approved; it installs the scanner when approved and puts the running
 * one back when not. With no person at the terminal (an agent's run, --json,
 * --non-interactive) the same approval starts and its link is handed over; only
 * the automatic daily update leaves it waiting, quietly.
 */
async function approveScannerUpdate(parsed, deps, output, stateDir, held = 'scanner_update_consent_required', 
/** The release the approved scanner is installed from; the enable default when omitted. */
source) {
    if (parsed.flags.has('automatic'))
        return { status: 'pending', reason: held };
    const present = personPresent(parsed, deps);
    const saved = JSON.parse(await readFile(join(stateDir, 'scanner/state.json'), 'utf8'));
    try {
        const document = await enableScanner({
            stateDir,
            cwd: deps.cwd ?? process.cwd(),
            home: deps.home,
            input: deps.input ?? process.stdin,
            output,
            nonInteractive: !present,
            noBrowser: parsed.flags.has('no-browser'),
            roots: saved.config.roots,
            exclusions: saved.config.exclusions ?? [],
            ...(present
                ? {}
                : { onApprovalLink: relayApprovalLink(output, parsed.flags.has('json'), held) }),
            ...deps.scannerService,
            ...deps.scannerEnable,
            ...(source ? { source } : {}),
            projectExecutor: deps.projectExecutor,
            projectStateDir: deps.projectStateDir,
        });
        return document.installation.state === 'READY'
            ? { status: 'approved' }
            : { status: 'pending', reason: held };
    }
    catch (error) {
        return { status: 'pending', reason: approvalStopped(error, held) };
    }
}
/** The lines for a scanner still waiting on the person's approval, by who reads them. */
function approvalLines(reason, agent) {
    if (reason === 'scanner_approval_expired' || reason === 'scanner_approval_declined') {
        const sentence = reason === 'scanner_approval_expired'
            ? 'The approval request for the updated notice expired.'
            : 'The updated notice was not approved.';
        if (agent)
            return [sentence, 'Run mnemonik update again and give the person the new approval link.'];
        return reason === 'scanner_approval_expired'
            ? [sentence, SCANNER_UPDATE_CONSENT_MESSAGE.nextStep]
            : [sentence];
    }
    const message = approvalMessage(reason === 'scanner_consent_required'
        ? SCANNER_CONSENT_MESSAGE
        : SCANNER_UPDATE_CONSENT_MESSAGE, agent);
    return [message.sentence, message.nextStep];
}
/** The scanner paused itself for consent: the decided lines, never the resume line. */
function scannerConsentRequired(output, json, agent) {
    if (json)
        output.json({
            status: 'ACTION_REQUIRED',
            reason: 'scanner_consent_required',
            action: SCANNER_APPROVAL_ACTION,
            approval: SCANNER_APPROVAL_NOTE,
        });
    else
        for (const line of approvalLines('scanner_consent_required', agent))
            output.line(line);
    return 3;
}
const hostTargetFailed = (target) => target.status !== 'READY' && target.reason !== 'codex_trust_pending';
function hostUpdateFailed(result) {
    return result.results.some(hostTargetFailed);
}
/**
 * The reason to tell the person when every host that did not update stopped
 * only because its new files could not be downloaded; undefined otherwise.
 */
function registryFailure(hostError, results) {
    const reasons = hostError !== undefined
        ? [hostError]
        : results.filter(hostTargetFailed).map((target) => target.reason);
    return reasons.length > 0 && reasons.every((reason) => REGISTRY_FAILURE.test(reason))
        ? reasons[0]
        : undefined;
}
const updateFailureMessage = 'Mnemonik could not update. It will try again automatically tomorrow.';
const booleans = new Set([
    'json',
    'non-interactive',
    'agent',
    'accept-indexing',
    'accept-limited',
    'apply',
    'confirm',
    'without-scanner',
    'non-git',
    'confirm-mismatch',
    'replace',
    'no-browser',
    'report',
    'backup',
    'verify',
    'dry-run',
    'reopen-install',
    'automatic',
    'cancel',
    'retry',
    'skip',
    'follow',
]);
const values = new Set([
    'components',
    'hosts',
    'scan-roots',
    'host',
    'component',
    'owner',
    'rollback',
    'out',
    'project',
    'exclusions',
    'last',
]);
export const help = helpScreen([]) ?? '';
function parse(args) {
    return { ...parseArguments(args), json: args.includes('--json') };
}
function parseArguments(args) {
    const positionals = [];
    const flags = new Map();
    // Only `mnemonik project delete` takes a project name after --confirm.
    // Everywhere else the flag stands alone and the next word is that command's
    // own argument.
    const namedConfirm = args[0] === 'project' && args[1] === 'delete';
    for (let index = 0; index < args.length; index++) {
        const argument = args[index] ?? '';
        if (!argument.startsWith('--')) {
            positionals.push(argument);
            continue;
        }
        const [rawName, inline] = argument.slice(2).split('=', 2);
        const name = rawName ?? '';
        if (name === 'help' || name === 'version') {
            flags.set(name, true);
            continue;
        }
        if (booleans.has(name)) {
            const takesName = name === 'confirm' && namedConfirm;
            if (inline !== undefined && !takesName)
                return { positionals, flags, error: `Unknown flag: ${argument}` };
            const next = args[index + 1];
            let value = true;
            if (takesName && inline !== undefined)
                value = inline;
            else if (takesName && next !== undefined && !next.startsWith('--')) {
                value = next;
                index++;
            }
            flags.set(name, value);
            continue;
        }
        if (values.has(name)) {
            const value = inline ?? args[++index];
            if (!value || value.startsWith('--'))
                return { positionals, flags, error: `Missing value for flag: --${name}` };
            flags.set(name, value);
            continue;
        }
        return { positionals, flags, error: `Unknown flag: ${argument}` };
    }
    return { positionals, flags };
}
/** The words that name a help screen: `auth logout extra` is `auth logout`. */
function commandPath(positionals) {
    for (let length = positionals.length; length > 0; length--)
        if (helpScreen(positionals.slice(0, length)))
            return positionals.slice(0, length);
    return [];
}
/**
 * Every usage error leaves through here. With --json it is one JSON object on
 * stdout and nothing else; without, the person gets the sentence, or the
 * command's help screen when there is no sentence.
 */
function usageFailure(output, parsed, failure, human) {
    if (parsed.json) {
        const command = failure.reason === 'unknown_command'
            ? (parsed.positionals[0] ?? '')
            : (failure.path ?? commandPath(parsed.positionals)).join(' ');
        output.json({
            status: 'usage_error',
            reason: failure.reason,
            command,
            ...(failure.detail ? { detail: failure.detail } : {}),
            action: failure.reason === 'unknown_command' || !command
                ? 'mnemonik --help'
                : `mnemonik ${command} --help`,
        });
    }
    else if (typeof human === 'string')
        output.error(human);
    else
        human();
    return 2;
}
/** A flag the command does not take, or a flag given without its value. */
function flagError(output, parsed, message) {
    const [, kind, detail] = /^(Unknown flag|Missing value for flag)(?: combination)?: (\S+)/u.exec(message) ?? [undefined, 'Unknown flag'];
    const reason = kind === 'Unknown flag' ? 'invalid_flag' : 'invalid_value';
    return usageFailure(output, parsed, { reason, detail }, message);
}
/**
 * The reason for a command's help screen shown as an error, from the words
 * given against the words the screen names. Commands that take arguments say
 * their own reason.
 */
function usageReason(positionals, path) {
    if (!path.length)
        return { reason: 'unknown_command' };
    for (let index = 1; index < path.length; index++)
        if (positionals[index] !== path[index])
            return positionals[index] === undefined
                ? { reason: index === 1 ? 'missing_subcommand' : 'missing_argument' }
                : { reason: 'unknown_subcommand', detail: positionals[index] };
    const extra = positionals[path.length];
    if (extra !== undefined)
        return { reason: path.length === 1 ? 'unknown_subcommand' : 'invalid_value', detail: extra };
    return { reason: path.length === 1 ? 'missing_subcommand' : 'missing_argument' };
}
function allowed(parsed, names) {
    const permitted = new Set(['json', 'non-interactive', 'no-browser', 'help', ...names]);
    for (const name of parsed.flags.keys())
        if (!permitted.has(name))
            return `Unknown flag: --${name}`;
    return undefined;
}
function actionRequired(output, json, message, flag) {
    const decision = flag ? consentDecision(flag) : undefined;
    if (json)
        output.json({
            status: 'action_required',
            reason: 'consent_required',
            ...(flag ? { flag } : {}),
            action: message,
            ...(decision
                ? { question: decision.question, then: decision.then, answers: decision.answers }
                : {}),
        });
    else if (flag)
        for (const line of consentLines(flag))
            output.error(line);
    else
        output.error(/^[a-z][a-z0-9_]*$/u.test(message) ? humanReason(message) : message);
    return 3;
}
/**
 * A scanner wait that ran out with nobody at the terminal: `--retry` waits once
 * more, then gives up; without it the wait gives up at once.
 */
function retryOnce(flags) {
    if (!flags.has('retry'))
        return undefined;
    let retried = false;
    return async () => (retried ? 'skip' : ((retried = true), 'retry'));
}
function requireConsent(parsed, output, required) {
    for (const flag of required) {
        if (!parsed.flags.has(flag))
            return actionRequired(output, parsed.flags.has('json'), `Rerun with --${flag}`, `--${flag}`);
    }
    return undefined;
}
function placeholder(output, json, command, owner) {
    const result = { status: 'not_implemented', command, owner };
    if (json)
        output.json(result);
    else
        output.line(`${command}: not available in this build (${owner}).`);
    return 3;
}
function auth(deps, output, noBrowser) {
    return (deps.cliAuth ??
        createCliAuth({
            stateDir: deps.installStateDir,
            noBrowser,
            print: (line) => output.line(line),
        }));
}
async function ensureCliAuth(deps, output, noBrowser, showIdentity = true, fresh = false) {
    const cliAuth = auth(deps, output, noBrowser);
    // A fresh sign-in never reads the stored token: the server already refused it.
    let bearer = fresh
        ? { status: 'ACTION_REQUIRED', reason: 'renew' }
        : await cliAuth.getCliBearer().catch((error) => {
            if (isCredentialSessionUnavailableError(error))
                return { status: 'ACTION_REQUIRED', reason: error.reason };
            throw error;
        });
    if (typeof bearer !== 'string') {
        await cliAuth.signIn();
        bearer = await cliAuth.getCliBearer();
    }
    if (typeof bearer !== 'string')
        throw new Error(bearer.reason);
    if (showIdentity && cliAuth.accountEmail)
        output.signedIn(await cliAuth.accountEmail(bearer));
    return bearer;
}
async function hostDependencies(deps, output, state) {
    if (deps.hostManagement)
        return deps.hostManagement;
    const cliAuth = auth(deps, output, false);
    const grants = grantTransport(async () => {
        const bearer = await cliAuth.getCliBearer();
        if (typeof bearer !== 'string')
            throw new Error(bearer.reason);
        return bearer;
    }, deps.grantFetch);
    const bearer = await cliAuth.getCliBearer();
    if (typeof bearer !== 'string')
        throw new Error(bearer.reason);
    if (!cliAuth.accountEmail)
        throw new Error('account_identity_failed');
    const email = await cliAuth.accountEmail(bearer);
    const installation = JSON.parse(await readFile(join(state, 'installation.json'), 'utf8').catch(() => '{}'));
    return {
        stateDir: state,
        account: typeof installation.account === 'string' ? installation.account : email,
        grants,
        getCliBearer: async () => {
            const bearer = await cliAuth.getCliBearer();
            if (typeof bearer !== 'string')
                throw new Error(bearer.reason);
            return bearer;
        },
        credentialFetch: deps.grantFetch,
    };
}
async function updateHostDependencies(deps, state, output) {
    if (deps.hostManagement)
        return { ...deps.hostManagement, stateDir: state };
    const installation = JSON.parse(await readFile(join(state, 'installation.json'), 'utf8').catch(() => '{}'));
    // The stored CLI sign-in, never a new one: update replaces a hook family the server
    // revoked only when that needs no person (runHosts says plainly when it does). It
    // often runs unattended, from a coding tool's session start.
    const cliAuth = auth(deps, output, true);
    return {
        stateDir: state,
        account: typeof installation.account === 'string' ? installation.account : '',
        getCliBearer: async () => {
            const bearer = await cliAuth.getCliBearer();
            if (typeof bearer !== 'string')
                throw new Error(bearer.reason);
            return bearer;
        },
        authorizeInstallSession: async () => {
            throw new Error('install_session_needs_person');
        },
        credentialFetch: deps.grantFetch,
    };
}
async function packageVersion() {
    const contents = await readFile(new URL('../package.json', import.meta.url), 'utf8');
    return JSON.parse(contents).version;
}
async function runHostCommand(command, parsed, deps, output, scannerSelected = false) {
    const json = parsed.flags.has('json');
    const state = deps.hostManagement?.stateDir ??
        deps.installStateDir ??
        stateDirectory(process.platform, process.env, deps.home);
    const host = parsed.flags.get('host');
    const component = parsed.flags.get('component');
    const fullUninstall = command === 'uninstall' && !host && !component;
    if ((host && !hostOrder.includes(host)) ||
        (component && !['hooks', 'mcp', 'companion'].includes(String(component))))
        return usageFailure(output, parsed, {
            reason: 'invalid_value',
            detail: String(host && !hostOrder.includes(host) ? host : component),
        }, 'Invalid host or component');
    if (command === 'uninstall')
        await abandonInterrupted(state);
    // A scanner approval killed while it waited changed nothing; it must not
    // block the host step. One still running keeps its lease and is named below.
    else if (command === 'update')
        await closeUntouchedScannerRun(state).catch(() => false);
    let selections;
    if (command === 'install') {
        const names = String(parsed.flags.get('hosts') ?? hostOrder.join(',')).split(',');
        const unknownHost = names.find((name) => !hostOrder.includes(name));
        if (unknownHost !== undefined)
            return usageFailure(output, parsed, { reason: 'invalid_value', detail: unknownHost }, 'Invalid hosts');
        const components = String(parsed.flags.get('components') ?? 'hooks,mcp').split(',');
        if (components.some((c) => !['hooks', 'mcp'].includes(c)))
            return placeholder(output, json, 'install scanner', 'scanner setup');
        const missing = requireConsent(parsed, output, [
            ...(scannerSelected ? [] : ['accept-limited']),
            'apply',
        ]);
        if (missing !== undefined)
            return missing;
        await ensureCliAuth(deps, output, parsed.flags.has('no-browser'), false);
        selections = [...new Set(names)].flatMap((name) => [...new Set(components)].map((component) => ({
            component: component,
            host: name,
            scope: 'user',
            home: deps.home ?? homedir(),
            projectRoot: deps.cwd ?? process.cwd(),
        })));
    }
    else {
        const resolved = await selectOwned(state, host ? String(host) : undefined, undefined, component ? String(component) : undefined);
        resolved.selected = resolved.selected.filter((target) => hostOrder.includes(target.host) &&
            // An MCP connection holds nothing that comes with a release.
            (command !== 'update' || target.component !== 'mcp'));
        resolved.ambiguous = resolved.ambiguous.filter((profile) => resolved.selected.some((target) => target.profilePath === profile));
        if (resolved.ambiguous.length && personPresent(parsed, deps)) {
            const profile = await chooseHostProfile(deps.input ?? process.stdin, output, resolved.ambiguous);
            if (!profile)
                return actionRequired(output, false, 'Select one recorded host profile.');
            resolved.selected = resolved.selected.filter((t) => t.profilePath === profile);
        }
        else if (resolved.ambiguous.length) {
            if (json)
                output.json({
                    status: 'ACTION_REQUIRED',
                    reason: 'ambiguous_profile',
                    profiles: resolved.ambiguous,
                });
            else
                output.line(`ACTION_REQUIRED: ambiguous profiles: ${resolved.ambiguous.join(', ')}`);
            return 3;
        }
        selections = resolved.selected;
        if ((host || component) && !selections.length && !(await interrupted(state)).length) {
            if (json)
                output.json({
                    status: 'ACTION_REQUIRED',
                    reason: 'no_recorded_targets',
                    targets: [],
                });
            else
                output.line('No recorded host targets.');
            return 3;
        }
    }
    try {
        const launcherOptions = { ...deps.launcher, home: deps.home, stateDir: state };
        if (command === 'update')
            await retryUpdateOnce(() => ensureLauncher(launcherOptions));
        else if (command === 'repair')
            await ensureLauncher(launcherOptions);
        const all = command === 'update' && !host && !component;
        const store = new RuntimeStore(state);
        const cli = all
            ? await retryUpdateOnce(() => updateCli(store), (result) => result.status === 'FAILED')
            : undefined;
        const updatedCli = selections.length && (cli?.status === 'UPDATED' || cli?.status === 'UP_TO_DATE')
            ? await retryUpdateOnce(() => store.verifyRuntime('cli'))
            : undefined;
        const managed = selections.length || (await interrupted(state)).length
            ? command === 'update'
                ? await retryUpdateOnce(() => updateHostDependencies(deps, state, output))
                : await hostDependencies(deps, output, state)
            : undefined;
        const maintainHosts = (dependencies) => runHosts(command, selections, {
            ...dependencies,
            noBrowser: parsed.flags.has('no-browser'),
            source: dependencies.source ??
                (updatedCli
                    ? (host) => hostSource(host, join(updatedCli.directory, 'node_modules/@mnemonik/cli/package.json'))
                    : undefined),
            instruction: json ? undefined : (text) => output.line(text),
            apply: parsed.flags.has('apply'),
        }, false);
        // A host step that throws is that step's failure, named below; the scanner
        // step still runs and the update never collapses into one generic line.
        let hostError;
        const result = managed
            ? command === 'update'
                ? await retryUpdateOnce(() => maintainHosts(managed), hostUpdateFailed).catch((error) => {
                    hostError = error.message;
                    return { journal: { state: 'FAILED' }, results: [], reports: [] };
                })
                : await maintainHosts(managed)
            : { journal: { state: 'READY' }, results: [], reports: [] };
        let scanner;
        let launcher;
        let scannerRecovery;
        if (all &&
            (await readFile(`${state}/scanner/state.json`).then(() => true, () => false))) {
            // A scanner paused for an updated notice needs the approval, not a new copy.
            const pausedForApproval = pausedForConsent(await scannerReceipt(state));
            // The scanner comes from the release the CLI now runs, as the hooks do: the
            // release file inside the CLI runtime this run verified. Without one (the CLI
            // did not update, or its runtime cannot be read), the release this process
            // was built with, as before.
            const cliRuntime = cli?.status === 'UPDATED' || cli?.status === 'UP_TO_DATE'
                ? (updatedCli ?? (await store.verifyRuntime('cli').catch(() => undefined)))
                : undefined;
            const scannerSource = deps.scannerEnable?.source ??
                (cliRuntime
                    ? async () => {
                        const release = await bundledScannerRelease(store, cliRuntime);
                        return release ? scannerReleaseSource(release) : releaseSource('scanner');
                    }
                    : undefined);
            try {
                if (pausedForApproval)
                    throw new ScannerConsentRequired();
                const before = await store.verifyRuntime('scanner').catch(() => undefined);
                const runtime = await retryUpdateOnce(() => updateScanner({
                    stateDir: state,
                    ...deps.scannerService,
                    onScannerRestartRequested: () => {
                        if (!json)
                            output.line(SCANNER_RESTART_MESSAGE);
                    },
                    onAbandonedPauseResumed: () => {
                        if (!json)
                            output.line(ABANDONED_PAUSE_RESUMED);
                    },
                }, scannerSource));
                scanner = {
                    status: before?.reference.version === runtime.reference.version ? 'UP_TO_DATE' : 'UPDATED',
                    version: runtime.manifest.version,
                };
            }
            catch (error) {
                if (error instanceof ScannerConsentRequired) {
                    const approval = await approveScannerUpdate(parsed, deps, output, state, pausedForApproval ? 'scanner_consent_required' : 'scanner_update_consent_required', scannerSource);
                    scanner =
                        approval.status === 'approved'
                            ? { status: 'UPDATED' }
                            : {
                                status: 'ACTION_REQUIRED',
                                reason: approval.reason,
                                action: SCANNER_APPROVAL_ACTION,
                                approval: SCANNER_APPROVAL_NOTE,
                            };
                }
                else
                    scanner = { status: 'FAILED', reason: error.message };
                if (!json && scanner.status === 'FAILED')
                    scannerRecovery = await scannerRecoveryAction(error, {
                        stateDir: state,
                        ...deps.scannerService,
                    });
            }
        }
        let failed = scanner?.status === 'FAILED' || cli?.status === 'FAILED';
        const scannerConsentPending = scanner?.status === 'ACTION_REQUIRED';
        const hostExit = maintenanceExitCode(result.results);
        const remaining = command === 'repair' ? await collectCurrentInstallation(deps, output) : undefined;
        const remainingExit = remaining?.installation.state === 'FAILED'
            ? 1
            : remaining?.installation.state === 'READY' || !remaining
                ? 0
                : 3;
        const hostsFailed = hostError !== undefined || hostUpdateFailed(result);
        const codexTrustPending = result.results.some((target) => target.reason === 'codex_trust_pending');
        // Every host update is journaled: a failed one has already put the previous
        // runtime back. The record says so to the console through the readiness report.
        // A scanner update held for approval is neither current nor a failure: the
        // running scanner keeps indexing and status names the step that installs it.
        if (all)
            await recordUpdateCheck(state, failed || hostsFailed
                ? 'failed'
                : scannerConsentPending
                    ? 'consent_pending'
                    : cli?.status === 'UPDATED' ||
                        result.reports.length > 0 ||
                        scanner?.status === 'UPDATED'
                        ? 'updated'
                        : 'current');
        // Only the detached daily updater should spend time rechecking
        // thousands of old package files. Never make a person wait for it.
        if (all &&
            parsed.flags.has('automatic') &&
            !failed &&
            !hostsFailed &&
            !scannerConsentPending &&
            !codexTrustPending &&
            hostExit === 0) {
            const artifacts = ['cli', ...selections.map((s) => s.host)];
            if (scanner)
                artifacts.push('scanner');
            // A busy or incomplete install simply waits for another update.
            await pruneRuntimeVersions(store, artifacts).catch(() => undefined);
        }
        if (fullUninstall && hostExit === 0) {
            // A damaged install can lose the runtime pointer and still leave a service
            // registered, so the saved scanner state also counts as one to remove. A
            // machine that never had a scanner must not be asked about one.
            const installed = await Promise.all([new RuntimeStore(state).pointerPath('scanner'), `${state}/scanner/state.json`].map((path) => readFile(path).then(() => true, () => false)));
            if (installed.some(Boolean)) {
                try {
                    await scannerService({ stateDir: state, ...deps.scannerService }).uninstall();
                    scanner = {
                        status: 'uninstalled',
                        verbs: ['stop collection', 'remove local software'],
                        retained: ['credentials', 'cloud data', 'consent'],
                    };
                }
                catch (error) {
                    const failure = scannerFailure(error) ??
                        new ScannerServiceLimited('scanner_service_unavailable', error.message);
                    scanner = {
                        status: 'failed',
                        reason: error.message,
                        action: failure.action,
                        summary: failure.summary,
                    };
                    failed = true;
                }
            }
            else
                scanner = { status: 'not_installed' };
            if (!failed) {
                const removed = await removeLauncher({
                    ...launcherOptions,
                    instruction: json ? undefined : (text) => output.line(text),
                });
                launcher = { status: removed ? 'removed' : 'not_installed' };
            }
            else
                launcher = { status: 'retained' };
        }
        if (json)
            output.json({
                status: failed || remainingExit === 1
                    ? 'FAILED'
                    : remainingExit === 3
                        ? 'ACTION_REQUIRED'
                        : scanner?.status === 'uninstalled'
                            ? 'uninstalled'
                            : result.journal.state,
                targets: result.results,
                reports: result.reports,
                ...(scanner ? { scanner } : {}),
                ...(launcher ? { launcher } : {}),
                ...(cli ? { cli } : {}),
                ...(remaining ? { remaining } : {}),
            });
        else if (command === 'update') {
            if (failed || hostsFailed) {
                // A part that updated is said so, and only the part that did not gets a step.
                if (cli?.status === 'UPDATED')
                    output.line('The mnemonik command updated.');
                if (result.reports.length > 0 && !hostsFailed)
                    output.line('Your coding tools updated.');
                if (scanner?.status === 'UPDATED')
                    output.line('The scanner updated.');
                if (cli?.status === 'FAILED') {
                    output.error('The mnemonik command could not update.');
                    output.error('Run npx -y @mnemonik/cli@latest install to update it.');
                }
                if (hostsFailed) {
                    output.error('Your coding tools could not update.');
                    if (hostError && INTERRUPTED_INSTALL.test(hostError)) {
                        output.error(INTERRUPTED_INSTALL_MESSAGE.sentence);
                        output.error(INTERRUPTED_INSTALL_MESSAGE.nextStep);
                    }
                    else if (hostError === 'lock_held')
                        output.error(humanReason(hostError));
                    else {
                        // Repair cannot fetch files the registry will not serve or cannot be reached for.
                        const registry = registryFailure(hostError, result.results);
                        if (registry)
                            for (const line of humanReport(registry).split('\n'))
                                output.error(line);
                        else
                            output.error('Run mnemonik repair, then start a new session in each coding tool.');
                    }
                }
                if (scanner?.status === 'FAILED') {
                    output.error(scannerRecovery?.message ?? 'The scanner could not update.');
                    output.error(scannerRecovery?.action ?? SCANNER_RETRY_MESSAGE);
                }
            }
            else if (codexTrustPending) {
                output.line('Mnemonik updated.');
                output.line(CODEX_TRUST_MESSAGE.sentence);
                output.line(CODEX_TRUST_MESSAGE.nextStep);
            }
            else if (cli?.status === 'UPDATED' ||
                result.reports.length > 0 ||
                scanner?.status === 'UPDATED')
                output.line('Mnemonik updated.');
            else
                output.line('Mnemonik is up to date.');
            // The scanner's update waits for the person's approval.
            if (scannerConsentPending)
                for (const line of approvalLines(scanner?.reason ?? 'scanner_update_consent_required', !personPresent(parsed, deps)))
                    output.line(line);
        }
        else {
            const hermesSaid = new Set();
            for (const target of result.results)
                if (target.status !== 'READY' &&
                    target.action &&
                    /^(?:invalid_hermes_config|hermes_[a-z_]+)$/u.test(target.reason)) {
                    // Hermes's hooks and connection share one settings file, so one fault is said once.
                    if (hermesSaid.has(target.reason))
                        continue;
                    hermesSaid.add(target.reason);
                    const known = humanReport(`hermes: ${target.reason}.`);
                    output.line(known.includes(' was skipped ') ? known : 'Hermes Agent was skipped.');
                    output.line(target.action);
                }
                else if (target.status !== 'READY' &&
                    target.detail &&
                    /^(?:invalid_mcp_toml|mcp_toml_write_refused)$/u.test(target.reason)) {
                    // The settings file the tool cannot read is named, with the line, and left unchanged.
                    output.line(`${target.detail}.`);
                    if (target.action)
                        output.line(target.action);
                }
                else
                    output.line(target.status === 'READY' ? 'Done.' : humanReason(target.reason));
            for (const report of result.reports)
                output.line(humanReport(report));
            if (remaining)
                renderStatusSummaries(remaining, output, { agent: !personPresent(parsed, deps) });
            if (!selections.length && !fullUninstall && !remaining)
                output.line('No recorded host targets.');
            if (fullUninstall && !failed && hostExit === 0)
                output.line('Stopped collection; removed local software. Credentials, cloud data and consent retained.');
            // A failure is said once, as an error below, never also as a line here.
            else if (scanner && scanner.status !== 'failed')
                output.line(scanner.reason
                    ? humanReason(scanner.reason)
                    : scanner.status === 'not_installed'
                        ? 'The scanner is not installed.'
                        : 'The scanner was uninstalled.');
        }
        if (scanner?.status === 'failed') {
            // Machine output keeps the reason on stderr; stdout stays pure JSON.
            if (json)
                output.error(scanner.reason ?? 'scanner_uninstall_failed', false);
            else {
                output.error(scanner.summary ?? SCANNER_FAILURE_MESSAGE);
                if (scanner.action)
                    output.error(scanner.action);
            }
        }
        if (failed || remainingExit === 1)
            return 1;
        // An earlier run in the way needs the person, not a retry.
        if (hostError)
            return INTERRUPTED_INSTALL.test(hostError) || hostError === 'lock_held' ? 3 : 1;
        return (hostExit || remainingExit || (scannerConsentPending && !parsed.flags.has('automatic') ? 3 : 0));
    }
    catch (error) {
        if (command === 'update' && !host && !component)
            await recordUpdateCheck(state, 'failed');
        if (command === 'update' && !json) {
            output.error(updateFailureMessage);
            return error instanceof LauncherError ? 3 : 1;
        }
        if (error instanceof LauncherError) {
            if (json)
                output.json({ status: error.status, reason: error.message, launcher: error.launcher });
            else
                output.error(humanReason(error.message));
            return 3;
        }
        const reason = installFailureReason(error);
        if (reason === 'lock_held') {
            if (json)
                output.json({ status: 'FAILED', reason });
            else
                output.error('Another mnemonik command holds the state lock; retry in a moment.');
        }
        else
            output.error(humanReason(reason));
        return 1;
    }
}
async function hostCommand(command, parsed, deps, output, scannerSelected = false) {
    const code = await runHostCommand(command, parsed, deps, output, scannerSelected);
    if (command === 'repair' || command === 'update')
        await reportCurrentInstallation(deps, output);
    return code;
}
function scannerFailure(error) {
    if (error instanceof ScannerServiceLimited)
        return error;
    if (error instanceof Error && error.message === 'scanner_stop_failed')
        return new ScannerServiceLimited('scanner_stop_failed');
    return undefined;
}
async function scannerRecoveryAction(error, options) {
    const failure = scannerFailure(error);
    if (failure?.reason !== 'scanner_replacement_rolled_back' &&
        !failure?.reason.startsWith('mac_authorization_') &&
        (await scannerService(options)
            .status()
            .catch(() => undefined))?.running)
        return undefined;
    return {
        message: failure?.summary ?? SCANNER_FAILURE_MESSAGE,
        action: failure?.action ?? SCANNER_RETRY_MESSAGE,
    };
}
// Enable already named the folder and why it cannot be used; nothing more to say.
const FOLDER_REFUSED = /^(?:filesystem_root|home_directory|temporary_directory|mnemonik_state_directory|user_data_directory|host_config_directory|broad_workspace_parent)$/u;
const ENABLE_FAILURES = {
    browser_consent_required: {
        summary: 'The folders were not approved in your browser.',
        action: SCANNER_ENABLE_ACTION,
    },
    consent_declined: {
        summary: 'Background indexing was not approved.',
        action: SCANNER_ENABLE_ACTION,
    },
    scanner_approval_declined: {
        summary: 'Background indexing was not approved.',
        action: SCANNER_ENABLE_ACTION,
    },
    scanner_approval_expired: {
        summary: 'The approval request expired before it was approved.',
        action: SCANNER_ENABLE_ACTION,
    },
    // The scanner this CLI carries names a notice the account's approval does not cover.
    release_consent_required: {
        summary: 'This version of Mnemonik cannot install the newer scanner yet.',
        action: 'mnemonik update',
    },
    scan_roots_required: {
        summary: 'No folder was chosen for background indexing.',
        action: `${SCANNER_ENABLE_ACTION} --scan-roots <folder>`,
    },
};
function folderFailure(code, folder) {
    if (code === 'ENOENT')
        return {
            reason: 'folder_missing',
            folder,
            summary: `This folder does not exist: ${folder}`,
            action: 'Pass folders that exist in --scan-roots, or leave --scan-roots out to keep the folders already approved.',
        };
    if (code === 'EACCES' || code === 'EPERM')
        return {
            reason: 'folder_unreadable',
            folder,
            summary: `Mnemonik cannot open this folder: ${folder}`,
            action: 'Give the user read access to the folder, or choose another, then run the command again.',
        };
    return undefined;
}
/** The real cause of a failed enable, never a blanket "run install". */
function enableFailure(error) {
    const message = error.message;
    const limited = scannerFailure(error);
    // The service's own sentences, including steps only a person can take.
    if (limited)
        return { reason: message, summary: limited.summary, step: limited.action };
    const { code, path } = error;
    const folder = path ? folderFailure(code, path) : undefined;
    if (folder)
        return folder;
    if (FOLDER_REFUSED.test(message))
        return { reason: message, summary: '' };
    // A browser that said no, or a link that lapsed, has its own reason.
    const stopped = error instanceof OAuthProtocolError ? approvalStopped(error, message) : message;
    const known = ENABLE_FAILURES[stopped];
    if (known)
        return { reason: stopped, ...known };
    if (message === 'lock_held')
        return { reason: message, summary: humanReason(message) };
    const words = knownReason(message);
    if (words)
        return { reason: message, summary: words.sentence, step: words.nextStep };
    return {
        reason: message,
        summary: SCANNER_LIMITED_SENTENCE,
        action: SCANNER_ENABLE_ACTION,
    };
}
function enableFailed(output, json, agent, failure) {
    const action = failure.action ?? failure.step;
    if (json)
        output.json({
            status: 'ACTION_REQUIRED',
            reason: failure.reason,
            ...(failure.folder ? { folder: failure.folder } : {}),
            ...(action ? { action } : {}),
        });
    else {
        if (failure.summary)
            output.error(failure.summary);
        // A person reads only their own step; the agent running this reads its own.
        const next = agent ? action : failure.step;
        if (next)
            output.error(/^mnemonik /u.test(next) ? `Run ${next}.` : next);
    }
    return 3;
}
/** The folders this machine already approved, as the saved scanner state holds them. */
async function approvedSelection(stateDir) {
    const saved = JSON.parse(await readFile(join(stateDir, 'scanner/state.json'), 'utf8').catch(() => 'null'));
    const roots = saved?.config?.roots;
    if (!Array.isArray(roots) || !roots.length || !roots.every((r) => typeof r === 'string'))
        return undefined;
    const exclusions = saved?.config?.exclusions;
    return {
        roots,
        exclusions: Array.isArray(exclusions)
            ? exclusions.filter((e) => typeof e === 'string')
            : [],
    };
}
async function enableCommand(parsed, deps, output) {
    const json = parsed.flags.has('json');
    const present = personPresent(parsed, deps);
    const stateDir = deps.installStateDir ?? stateDirectory(process.platform, process.env, deps.home);
    const home = deps.home ?? homedir();
    if (!present) {
        const missing = requireConsent(parsed, output, ['accept-indexing', 'apply']);
        if (missing !== undefined)
            return missing;
    }
    const rootsFlag = parsed.flags.get('scan-roots');
    const exclusionsFlag = parsed.flags.get('exclusions');
    // Folders as status prints them (`~/...`) are folders on this machine.
    let roots = typeof rootsFlag === 'string' ? folderList(rootsFlag, home) : undefined;
    let exclusions = typeof exclusionsFlag === 'string' ? folderList(exclusionsFlag, home) : undefined;
    // Without --scan-roots, a run that applies (an agent, or a person who passed
    // --apply) keeps the folders already approved; a person with neither chooses
    // them in the picker.
    if (!roots && (!present || parsed.flags.has('apply'))) {
        const approved = await approvedSelection(stateDir);
        if (approved) {
            roots = approved.roots;
            exclusions ??= approved.exclusions;
        }
    }
    if (!present && !roots)
        return actionRequired(output, json, 'Supply --scan-roots with approved roots', '--scan-roots');
    // A folder that is not there is said before anything starts or has to be undone.
    for (const folder of [...(roots ?? []), ...(exclusions ?? [])]) {
        const failure = await realpath(folder).then(() => undefined, (error) => folderFailure(error.code, folder));
        if (failure)
            return enableFailed(output, json, !present, failure);
    }
    try {
        await closeUntouchedScannerRun(stateDir).catch(() => false);
        const result = await enableScanner({
            stateDir,
            cwd: deps.cwd ?? process.cwd(),
            home: deps.home,
            input: deps.input ?? process.stdin,
            output,
            nonInteractive: !present,
            noBrowser: parsed.flags.has('no-browser'),
            timeout: retryOnce(parsed.flags),
            // An agent's run hands over the browser approval link as soon as it exists.
            ...(present
                ? {}
                : { onApprovalLink: relayApprovalLink(output, json, 'scanner_consent_required') }),
            ...(roots ? { roots } : {}),
            ...(exclusions ? { exclusions } : {}),
            ...deps.scannerService,
            ...deps.scannerEnable,
            projectExecutor: deps.projectExecutor,
            projectStateDir: deps.projectStateDir,
        });
        if (json)
            output.json(result);
        else
            renderStatusSummaries(result, output, { agent: !present });
        return result.installation.state === 'READY' ? 0 : 3;
    }
    catch (error) {
        return enableFailed(output, json, !present, enableFailure(error));
    }
}
async function installCommand(parsed, deps, output) {
    const invalid = allowed(parsed, [
        'components',
        'hosts',
        'scan-roots',
        'exclusions',
        'accept-indexing',
        'accept-limited',
        'without-scanner',
        'apply',
        'no-browser',
        'dry-run',
        'retry',
        'skip',
    ]);
    if (invalid)
        return flagError(output, parsed, invalid);
    if (parsed.flags.has('retry') && parsed.flags.has('skip'))
        return flagError(output, parsed, 'Unknown flag combination: --retry --skip');
    if (!deps.install && !parsed.flags.has('dry-run')) {
        const { joinedInstall } = await import('./install/journey.js');
        const state = deps.hostManagement?.stateDir ??
            deps.installStateDir ??
            stateDirectory(process.platform, process.env, deps.home);
        return joinedInstall(parsed.flags, deps, output, () => ensureCliAuth(deps, output, parsed.flags.has('no-browser'), false), () => hostDependencies(deps, output, state));
    }
    const simulation = parsed.flags.has('dry-run')
        ? simulatedInstall(deps.installStateDir)
        : undefined;
    if (parsed.flags.has('non-interactive') || parsed.flags.has('json'))
        return actionRequired(output, parsed.flags.has('json'), 'Run interactively to review the install transaction');
    if (!simulation) {
        try {
            await ensureCliAuth(deps, output, parsed.flags.has('no-browser'));
        }
        catch (error) {
            output.error(humanReason(installFailureReason(error)));
            return 1;
        }
    }
    if (simulation)
        output.line('Simulated dry run: declarations are isolated under the state directory; host sign-ins, projects and uploads are simulated.');
    const terminal = simulation
        ? terminalInstallUI(deps.input ?? process.stdin, output, simulation.roots)
        : undefined;
    const install = simulation && terminal
        ? { ...simulation, ui: terminal.ui, signal: terminal.signal }
        : deps.install;
    if (!install)
        return actionRequired(output, false, 'Install adapters are unavailable');
    try {
        // A stale install journal is recovered here, not abandoned: runInstall
        // offers Resume or Rollback. Only uninstall abandons one.
        const pending = await interrupted(install.stateDir);
        const result = await runInstall(install, pending[0]);
        output.line(`${result.state}: install ${result.runId}`);
        for (const report of result.reports)
            output.line(humanReport(report));
        return result.phase === 'rolled_back'
            ? 130
            : result.state === 'FAILED'
                ? 1
                : result.state === 'READY'
                    ? 0
                    : 3;
    }
    catch (error) {
        output.error(humanReason(installFailureReason(error)));
        return 1;
    }
    finally {
        terminal?.close();
    }
}
/** The state directory status and doctor read the scanner's receipt from. */
function refusalStateDir(deps) {
    return (deps.projectStateDir ??
        deps.installStateDir ??
        stateDirectory(process.platform, process.env, deps.home));
}
/**
 * What each coding tool itself stores for Mnemonik's MCP server here, read the
 * way the tool reads it; undefined for a tool with no OAuth declaration here.
 */
async function storedAuthorizations(deps, hosts) {
    const home = deps.home ?? homedir();
    const readers = {
        'claude-code': () => claudeCodeStoredAuthorization({ home, ...deps.claudeCodeStore }),
        codex: () => codexStoredAuthorization({ home, ...deps.codexStore }),
        cursor: () => cursorStoredAuthorization({ home, ...deps.cursorStore }),
        // Antigravity keeps its MCP sign-in in its own token store, which no reader
        // here understands yet; the server's record answers for it.
        antigravity: async () => undefined,
        hermes: () => hermesStoredAuthorization({ home, ...deps.hermesStore }),
    };
    return new Map(await Promise.all(hosts.map(async (host) => [host, await readers[host]().catch(() => undefined)])));
}
/** What Hermes stores for Mnemonik Companion; undefined when it is not connected there. */
const storedCompanion = (deps) => hermesStoredAuthorization({ home: deps.home ?? homedir(), ...deps.hermesStore }, 'mnemonik-companion').catch(() => undefined);
/**
 * Everything `status`, `connect` and `auth status` say about authorization on
 * this computer: the CLI's own sign-in, and each coding tool's MCP
 * authorization from both sides, the server's record by the console's
 * validity rule and what the tool itself stores (mcpAuthorization). Bounded
 * like the readiness upload.
 */
async function authorizationEvidence(deps, output, hosts) {
    const [server, stored] = await Promise.all([
        serverAuthorizations(deps, output, hosts),
        storedAuthorizations(deps, hosts),
    ]);
    const problem = server.cli.state === 'locked'
        ? 'cli_locked'
        : server.cli.state === 'not_signed_in' || server.cli.state === 'signed_out'
            ? 'cli_not_signed_in'
            : 'unreachable';
    return {
        cli: server.cli,
        mcp: new Map(hosts.map((host) => [
            host,
            mcpAuthorization(server.tools?.get(host), stored.get(host), problem),
        ])),
    };
}
/**
 * The CLI's own sign-in, and each coding tool's MCP authorization on this
 * machine as the server holds it; `tools` is undefined when the server could
 * not be asked (the CLI's sign-in is unusable, or Mnemonik cannot be reached).
 */
async function serverAuthorizations(deps, output, hosts) {
    const bearer = await auth(deps, output, false)
        .getCliBearer()
        .catch((error) => isCredentialSessionUnavailableError(error) ? 'locked' : undefined);
    if (bearer === 'locked')
        return { cli: { state: 'locked' } };
    if (typeof bearer !== 'string')
        return {
            cli: {
                state: bearer?.reason === 'family_missing'
                    ? 'not_signed_in'
                    : bearer?.status === 'ACTION_REQUIRED'
                        ? 'signed_out'
                        : 'unconfirmed',
            },
        };
    // With no coding tool to ask about, the account is the one recorded at
    // sign-in, and status reaches the server only for its readiness upload.
    if (!hosts.length)
        return {
            cli: {
                state: 'signed_in',
                email: await installationEmail(deps.installStateDir ?? stateDirectory(process.platform, process.env, deps.home)),
            },
        };
    const send = deps.grantFetch ?? globalThis.fetch;
    const grants = grantTransport(async () => bearer, (url, options) => send(url, { ...options, signal: AbortSignal.timeout(2500) }));
    const here = await grants.list({ here: true }).catch(() => undefined);
    if (!here)
        return { cli: { state: 'unconfirmed' } };
    const tools = new Map(hosts.map((host) => [host, serverAuthorization(host, here)]));
    // Only a tool that can run on another machine is looked for there.
    if ([...tools].some(([host, found]) => host === 'cursor' && found.state !== 'authorized')) {
        const everywhere = await grants.list().catch(() => undefined);
        if (everywhere)
            tools.set('cursor', serverAuthorization('cursor', here, everywhere));
    }
    return { cli: { state: 'signed_in', email: here.email ?? null }, tools };
}
async function doctorCommand(parsed, deps, output) {
    const invalid = allowed(parsed, []);
    if (invalid)
        return flagError(output, parsed, invalid);
    const result = await runPreflight({ cwd: deps.cwd, home: deps.home, ...deps.preflight });
    output.setContext({ home: deps.home ?? homedir(), projectRoot: result.project.root });
    const document = await collectStatusDocument({
        preflight: result,
        cwd: deps.cwd ?? process.cwd(),
        home: deps.home,
        input: deps.input ?? process.stdin,
        executor: deps.projectExecutor,
        resolver: deps.projectResolver ??
            (deps.preflight?.resolveIdentity
                ? { resolveProjectIdentity: deps.preflight.resolveIdentity }
                : undefined),
        stateDir: deps.projectStateDir ?? deps.installStateDir,
        getCliBearer: deps.getCliBearer,
        transport: deps.projectTransport,
        scannerStatus: deps.scannerStatus,
        installationConditions: deps.installationConditions,
        // A settings file the coding tool cannot read is named, with its line.
        ...(deps.installationConditions
            ? {}
            : { pendingInstallationConditions: unreadableSettingsConditions(deps.home ?? homedir()) }),
        projectHookConditions: deps.projectHookConditions,
        configuredHosts: deps.configuredHosts ?? deps.install?.input.hosts,
        details: deps.statusDetails,
        generatedAt: deps.statusGeneratedAt,
        launcher: {
            ...deps.launcher,
            stateDir: deps.hostManagement?.stateDir ?? deps.installStateDir,
            home: deps.home,
        },
    });
    if (parsed.flags.has('json'))
        output.json(document);
    else {
        renderPreflight(result, output);
        renderStatusSummaries(document, output, { diagnostics: true });
        for (const line of await hookActivityLines(deps.installStateDir ?? stateDirectory(process.platform, process.env, deps.home), deps.hooksLog?.now?.() ?? Date.now(), deps.hooksLog?.alive).catch(() => []))
            output.line(line);
        if (document.installation.reasons.some((reason) => reason === 'scanner_failing' || reason === 'scanner_signed_out'))
            await renderScannerFailure(refusalStateDir(deps), output);
        await renderRefusals(refusalStateDir(deps), output, true);
    }
    // The console's device card shows what the last report said, so doctor sends one as status does.
    await reportCurrentInstallation(deps, output);
    return document.installation.state === 'READY'
        ? 0
        : document.installation.state === 'FAILED'
            ? 1
            : 3;
}
async function collectCurrentInstallation(deps, output, announce) {
    const result = await runPreflight({
        cwd: deps.cwd,
        home: deps.home,
        ...deps.preflight,
        fetch: async () => new Response(null, { status: 204 }),
    });
    output.setContext({ home: deps.home ?? homedir(), projectRoot: result.project.root });
    const hostStateDir = deps.hostManagement?.stateDir ??
        deps.installStateDir ??
        stateDirectory(process.platform, process.env, deps.home);
    // The installed CLI's own runtime is verified alongside everything else.
    const installedCliRuntime = new RuntimeStore(hostStateDir)
        .verifyRuntime('cli')
        .catch(() => undefined);
    // Read while the status document is collected; it is awaited only where the
    // document needs it, after the project's own status has been asked for.
    const localConditions = deps.projectHookConditions
        ? Promise.resolve([])
        : Promise.all([
            localInstallationConditions(deps.home ?? homedir(), hostStateDir, deps.launcher),
            // Installed Codex hooks that Codex has not trusted cannot run.
            (deps.codexTrustConditions ??
                (() => codexTrustConditions({
                    stateDir: hostStateDir,
                    env: deps.hostManagement?.env,
                    imports: deps.hostManagement?.imports,
                })))(),
        ]).then((lists) => lists.flat());
    localConditions.catch(() => undefined);
    const document = await collectStatusDocument({
        preflight: result,
        cwd: deps.cwd ?? process.cwd(),
        home: deps.home,
        input: deps.input ?? process.stdin,
        executor: deps.projectExecutor,
        resolver: deps.projectResolver ??
            (deps.preflight?.resolveIdentity
                ? { resolveProjectIdentity: deps.preflight.resolveIdentity }
                : undefined),
        stateDir: deps.projectStateDir ?? deps.installStateDir,
        // The project section reports project access, as doctor and the console
        // route do. Local evidence still decides the installation verdict.
        getCliBearer: deps.getCliBearer,
        transport: deps.projectTransport,
        scannerStatus: deps.scannerStatus,
        installationConditions: deps.installationConditions ?? [],
        pendingInstallationConditions: localConditions,
        projectHookConditions: deps.projectHookConditions ?? [],
        configuredHosts: deps.configuredHosts ?? deps.install?.input.hosts,
        details: deps.statusDetails,
        generatedAt: deps.statusGeneratedAt,
        launcher: { ...deps.launcher, stateDir: hostStateDir, home: deps.home },
        expectedDisclosureVersion: deps.scannerDisclosureVersion,
        ...(announce
            ? {
                abandonedPause: {
                    ...deps.scannerService,
                    onAbandonedPauseResumed: () => announce(ABANDONED_PAUSE_RESUMED),
                },
            }
            : {}),
    });
    const versions = await readInstallVersions(hostStateDir, document.scanner?.version ?? undefined);
    const installedCli = await installedCliRuntime;
    if (installedCli)
        versions.cli = installedCli.reference.version;
    return { ...document, versions };
}
/**
 * The web console's devices page reads the row this writes. Local evidence has
 * already decided the verdict and the exit code, so the upload is best effort:
 * it is bounded like the update hint and changes nothing a person sees.
 *
 * Resolves `signed_out` when nothing was sent because this computer's own
 * sign-in is unusable (L-166), and `refused` with the store's reason when the
 * credential file itself was refused (L-131: readable by other users). Those
 * are the failures a person can fix, which `status` says. Any other failure
 * says nothing about this machine.
 */
async function reportCurrentInstallation(deps, output, document) {
    let refused;
    const bearer = await auth(deps, output, false)
        .getCliBearer()
        .catch((error) => {
        // The same reading ensureCliAuth gives a credential store it cannot open.
        if (isCredentialSessionUnavailableError(error))
            return { status: 'ACTION_REQUIRED' };
        const reason = error?.reason;
        if (error?.name === 'CredentialError' &&
            typeof reason === 'string')
            refused = reason;
        return undefined;
    });
    if (refused)
        return { refused };
    if (typeof bearer !== 'string')
        return bearer?.status === 'ACTION_REQUIRED' ? 'signed_out' : 'failed';
    const send = deps.grantFetch ?? globalThis.fetch;
    return postCurrentReadiness(bearer, baseReadiness(document ?? (await collectCurrentInstallation(deps, output))), (url, options) => send(url, { ...options, signal: AbortSignal.timeout(2500) })).then(() => 'sent', 
    /* An unreachable server says nothing about this machine. */
    () => 'failed');
}
/**
 * Delete a project, from the folder it belongs to or by id or name. The server
 * takes the name back as the confirmation, so the person types it either at the
 * prompt or in --confirm; nothing is sent until it matches.
 */
async function deleteProjectCommand(parsed, rest, deps, output) {
    const json = parsed.flags.has('json');
    const cwd = deps.cwd ?? process.cwd();
    const resolve = deps.projectResolver?.resolveProjectIdentity ?? resolveProjectIdentity;
    const here = await resolve(cwd);
    const hereId = here.kind === 'ok' ? here.identity.projectId : undefined;
    const root = 'root' in here ? here.root : cwd;
    const target = rest[0] ?? hereId;
    if (!target) {
        output.error('This folder is not connected to a project. Run mnemonik project delete <name> instead.');
        return 3;
    }
    const bearer = await ensureCliAuth(deps, output, parsed.flags.has('no-browser'), false);
    const send = deps.grantFetch ?? fetch;
    const listed = await send(`${apiOrigin()}/api/v1/users/me/projects?days=0&limit=200`, {
        headers: { Authorization: `Bearer ${bearer}` },
    }).catch(() => undefined);
    if (!listed?.ok) {
        // Only a request that got no answer means Mnemonik could not be reached.
        const reason = !listed
            ? 'unreachable'
            : listed.status === 401 || listed.status === 403
                ? 'renew'
                : 'server_error';
        if (json)
            output.json({ status: 'action_required', reason, action: accountActions[reason] });
        else
            output.error(humanReason(reason));
        return 3;
    }
    const listing = await listed.json().catch(() => []);
    const projects = (Array.isArray(listing) ? listing : []);
    const project = projects.find((candidate) => candidate.id === target || candidate.name?.toLowerCase() === target.toLowerCase());
    if (!project) {
        output.error(`There is no project called ${target} in your account.`);
        return 3;
    }
    const supplied = parsed.flags.get('confirm');
    let typed = typeof supplied === 'string' ? supplied : '';
    if (typeof supplied !== 'string') {
        if (parsed.flags.has('non-interactive') || json) {
            output.error(`To skip this check, run mnemonik project delete ${project.name} --confirm "${project.name}".`);
            return 3;
        }
        output.line(projectDeletionWarning(project.name));
        output.line('Type the project name to confirm.');
        const readline = createInterface({ input: deps.input ?? process.stdin, terminal: false });
        typed = String((await readline[Symbol.asyncIterator]().next()).value ?? '').trim();
        readline.close();
        if (typed.toLowerCase() !== project.name.toLowerCase()) {
            output.line(NOTHING_DELETED_LINE);
            return 130;
        }
    }
    if (typed.toLowerCase() !== project.name.toLowerCase()) {
        output.error('That is not the project name. Nothing was deleted.');
        return 3;
    }
    const response = await send(`${apiOrigin()}/api/v1/projects/${encodeURIComponent(project.id)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
        body: JSON.stringify({ confirmProjectName: typed }),
    });
    if (!response.ok) {
        output.error(response.status === 403
            ? `Only the owner of ${project.name} can delete it.`
            : response.status === 404
                ? `There is no project called ${target} in your account.`
                : `${project.name} could not be deleted. Try again in a moment.`);
        return 3;
    }
    const result = await response.json().catch(() => ({ success: true }));
    const stateDir = deps.installStateDir ?? stateDirectory(process.platform, process.env, deps.home);
    const saved = JSON.parse(await readFile(`${stateDir}/scanner/state.json`, 'utf8').catch(() => 'null'));
    let stillWatched = false;
    if (hereId === project.id && saved?.config.roots.includes(root)) {
        // The project is already gone, so a watched list that will not update is
        // reported rather than thrown: the person is told the one command that
        // clears it.
        const update = await updateScannerRoots({
            stateDir,
            bearer,
            add: [],
            remove: [root],
            fetch: deps.grantFetch,
        }).catch(() => undefined);
        stillWatched = update?.status !== 'updated';
    }
    if (json)
        output.json(result);
    else {
        output.line(projectDeletedLine(project.name));
        if (stillWatched)
            output.line(stillWatchedLine(root));
        if (hereId === project.id)
            output.line(identityFileKeptLine);
    }
    return 0;
}
export async function runCli(args, deps = {}) {
    const parsed = parse(args);
    const helpIndex = args.findIndex((argument) => argument === '--help' || argument.startsWith('--help='));
    const silent = helpIndex === -1 && parsed.flags.has('automatic');
    const discard = { write: () => { } };
    const stdout = silent ? discard : (deps.stdout ?? process.stdout);
    const stderr = silent ? discard : (deps.stderr ?? process.stderr);
    const output = new Output(stdout, stderr, {
        home: deps.home ?? homedir(),
    });
    const usageError = (positionals, failure = usageReason(parsed.positionals, positionals)) => usageFailure(output, parsed, { path: positionals, ...failure }, () => stderr.write(helpScreen(positionals) ?? help));
    /** Too few or too many arguments after the command's words. */
    const argumentError = (screen, words, given, most) => usageError(screen, given.length > most
        ? { reason: 'invalid_value', detail: given[most], path: words }
        : { reason: 'missing_argument', path: words });
    if (helpIndex !== -1) {
        const positionals = args.slice(0, helpIndex).filter((argument) => !argument.startsWith('--'));
        const screen = helpScreen(positionals);
        stdout.write(screen ?? helpScreen(positionals.slice(0, 1)) ?? help);
        return screen ? 0 : 2;
    }
    if (process.env.MNEMONIK_DEV_RELEASE_DIR && !silent)
        stderr.write('WARNING: MNEMONIK_DEV_RELEASE_DIR uses development artifacts; readiness remains LIMITED.\n');
    if (parsed.error)
        return flagError(output, parsed, parsed.error);
    if (parsed.flags.has('version')) {
        if (parsed.positionals.length || parsed.flags.size !== 1)
            return flagError(output, parsed, 'Unknown flag combination: --version');
        output.line(await packageVersion());
        return 0;
    }
    if (!parsed.positionals.length) {
        stdout.write(help);
        return 0;
    }
    const [command, subcommand, ...rest] = parsed.positionals;
    if (command === 'install') {
        if (subcommand)
            return usageError(['install']);
        return installCommand(parsed, deps, output);
    }
    if (command === 'roots' || command === 'add' || command === 'remove') {
        const action = command === 'roots' ? subcommand : command;
        const actionArguments = command === 'roots' ? rest : [subcommand, ...rest].filter(Boolean);
        // `--non-git` is accepted and ignored: a folder is a project with or without Git.
        // `remove` keeps --accept-indexing: a disclosure change sends it through enable.
        const invalid = allowed(parsed, [
            'no-browser',
            'non-git',
            ...(action === 'list' ? [] : ['accept-indexing', 'apply']),
        ]);
        if (invalid ||
            !['add', 'remove', 'list'].includes(action ?? '') ||
            actionArguments.length !== (action === 'list' ? 0 : 1))
            return invalid
                ? flagError(output, parsed, invalid)
                : !['add', 'remove', 'list'].includes(action ?? '')
                    ? usageError([command])
                    : argumentError([command], command === 'roots' ? [command, action ?? ''] : [command], actionArguments.map(String), action === 'list' ? 0 : 1);
        const stateDir = deps.installStateDir ?? stateDirectory(process.platform, process.env, deps.home);
        const saved = JSON.parse(await readFile(`${stateDir}/scanner/state.json`, 'utf8').catch(() => 'null'));
        if (!saved)
            return actionRequired(output, parsed.flags.has('json'), 'mnemonik install');
        if ((action === 'add' || action === 'remove') &&
            pausedForConsent(await scannerReceipt(stateDir)))
            return scannerConsentRequired(output, parsed.flags.has('json'), !personPresent(parsed, deps));
        if (action === 'list') {
            if (parsed.flags.has('json'))
                output.json(saved.config.roots);
            else
                for (const root of saved.config.roots)
                    output.line(root);
            return 0;
        }
        if ((action === 'add' || action === 'remove') &&
            !personPresent(parsed, deps) &&
            !parsed.flags.has('apply'))
            return actionRequired(output, parsed.flags.has('json'), 'Rerun with --apply', '--apply');
        const pathArgument = actionArguments[0] ?? '';
        const named = action === 'add'
            ? await realpath(pathArgument)
            : (saved.config.roots.find((root) => root === pathArgument) ?? pathArgument);
        // A folder inside a project is part of it: adding one connects the project's folder.
        const requested = action === 'add'
            ? await projectFolderFor(named, deps.projectExecutor ?? { resolveProjectIdentity })
            : named;
        const name = requested.split(/[\\/]/u).filter(Boolean).at(-1) ?? requested;
        if (requested !== named && !parsed.flags.has('json'))
            output.line(insideProjectLine(named.split(/[\\/]/u).filter(Boolean).at(-1) ?? named, requested));
        // Already connected and watched: say so and stop. Nothing is asked again.
        if (action === 'add' && saved.config.roots.includes(requested)) {
            if (parsed.flags.has('json'))
                output.json(saved.config.roots);
            else
                output.line(alreadyConnectedFolderLine(name));
            return 0;
        }
        if (personPresent(parsed, deps)) {
            output.line(action === 'add' ? connectFolderPrompt(name) : removeFolderPrompt(name));
            const readline = createInterface({ input: deps.input ?? process.stdin, terminal: false });
            const answer = String((await readline[Symbol.asyncIterator]().next()).value ?? '').trim();
            readline.close();
            if ((action === 'add' && /^(?:n|no)$/iu.test(answer)) ||
                (action === 'remove' && !/^(?:y|yes)$/iu.test(answer)))
                return 130;
        }
        const bearer = await ensureCliAuth(deps, output, parsed.flags.has('no-browser'), false);
        if (action === 'add') {
            let executor = deps.projectExecutor;
            if (!executor)
                executor = (await createRealProjectRuntime({
                    stateDir: deps.projectStateDir ?? stateDir,
                    getCliBearer: async () => bearer,
                    fetch: deps.grantFetch,
                })).executor;
            const resolution = await executor.resolveProjectIdentity(requested, { namedRoot: true });
            const decision = await evaluateRoot(resolution, { cwd: requested, home: deps.home });
            if (!decision.allowed) {
                if (parsed.flags.has('json'))
                    return actionRequired(output, true, decision.reason);
                for (const line of folderRefusalMessage(decision.reason, decision.root))
                    output.line(line);
                return 3;
            }
            const project = await ensureProjectRoot(requested, executor);
            const limit = projectLimitMessage(project, requested);
            if (limit) {
                if (parsed.flags.has('json'))
                    output.json({
                        status: 'ACTION_REQUIRED',
                        state: 'project_limit_reached',
                        message: limit.join(' '),
                    });
                else
                    for (const line of limit)
                        output.line(line);
                return 3;
            }
            if (project.status !== 'done') {
                const state = 'state' in project ? String(project.state) : project.status;
                if (parsed.flags.has('json'))
                    output.json({ status: 'ACTION_REQUIRED', state });
                else
                    for (const line of folderRefusalMessage(state, requested))
                        output.line(line);
                return 3;
            }
        }
        const updated = await updateScannerRoots({
            stateDir,
            bearer,
            add: action === 'add' ? [requested] : [],
            remove: action === 'remove' ? [requested] : [],
            fetch: deps.grantFetch,
        });
        if (updated.status === 'updated') {
            if (parsed.flags.has('json'))
                output.json(updated.state.config.roots);
            else
                output.line(action === 'add' ? connectedFolderLine(name) : removedFolderLine(name));
            return 0;
        }
        const roots = action === 'add'
            ? [...new Set([...saved.config.roots, requested])]
            : saved.config.roots.filter((root) => root !== requested);
        parsed.flags.set('scan-roots', roots.join(','));
        parsed.flags.set('exclusions', (saved.config.exclusions ?? []).join(','));
        return enableCommand(parsed, deps, output);
    }
    if (command === 'auth' &&
        subcommand === 'logout' &&
        parsed.flags.get('component') === 'scanner') {
        const invalid = allowed(parsed, ['component']);
        if (invalid || rest.length)
            return invalid ? flagError(output, parsed, invalid) : usageError(['auth', 'logout']);
        try {
            await revokeScannerCredential(deps, output, deps.installStateDir ?? stateDirectory(process.platform, process.env, deps.home));
            const result = {
                status: 'revoked',
                verbs: ['revoke access'],
                retained: ['local software', 'cloud data'],
                action: SCANNER_ENABLE_ACTION,
            };
            if (parsed.flags.has('json'))
                output.json(result);
            else
                output.line('Revoked scanner access. Collection stops on the next rejected upload. Local software and cloud data retained.');
            return 0;
        }
        catch (error) {
            output.error(humanReason(error.message));
            return 3;
        }
    }
    if (command === 'data') {
        const invalid = allowed(parsed, ['project', 'confirm']);
        const project = parsed.flags.get('project');
        if (invalid || subcommand !== 'delete' || rest.length || typeof project !== 'string')
            return invalid ? flagError(output, parsed, invalid) : usageError(['data', 'delete']);
        if (!parsed.flags.has('confirm')) {
            if (parsed.flags.has('non-interactive') || parsed.flags.has('json'))
                return actionRequired(output, parsed.flags.has('json'), 'Rerun with --confirm', '--confirm');
            output.line(dataDeletePrompt(project));
            const readline = createInterface({ input: deps.input ?? process.stdin, terminal: false });
            const answer = String((await readline[Symbol.asyncIterator]().next()).value ?? '').trim();
            readline.close();
            if (!/^(?:y|yes)$/iu.test(answer)) {
                output.line(NOTHING_DELETED_LINE);
                return 130;
            }
        }
        try {
            const bearer = await ensureCliAuth(deps, output, false);
            const result = await deleteScannerIndex(project, bearer, deps.grantFetch);
            if (parsed.flags.has('json'))
                output.json(result);
            else
                output.line(`Deleted uploaded cloud data: ${result.deletedChunks} chunks; verified count 0. Local software, credentials, durable memories and tasks retained.`);
            return 0;
        }
        catch (error) {
            output.error(humanReason(error.message));
            return 3;
        }
    }
    if ((command === 'update' || command === 'uninstall') &&
        parsed.flags.get('component') === 'scanner') {
        const invalid = allowed(parsed, ['component', ...(command === 'uninstall' ? ['confirm'] : [])]);
        if (invalid || subcommand)
            return invalid ? flagError(output, parsed, invalid) : usageError([command]);
        // The same act as mnemonik scanner uninstall: an opt-out.
        if (command === 'uninstall') {
            const declined = await confirmScannerOptOut(parsed, deps, output);
            if (declined !== undefined)
                return declined;
        }
        try {
            const options = {
                stateDir: deps.installStateDir ?? stateDirectory(process.platform, process.env, deps.home),
                ...deps.scannerService,
            };
            if (command === 'update') {
                // A scanner paused for an updated notice needs the approval, not a new copy.
                if (pausedForConsent(await scannerReceipt(options.stateDir)))
                    throw new ScannerConsentRequired(true);
                const store = new RuntimeStore(options.stateDir);
                const before = await store.verifyRuntime('scanner').catch(() => undefined);
                const runtime = await retryUpdateOnce(() => updateScanner({
                    ...options,
                    onScannerRestartRequested: () => {
                        if (!parsed.flags.has('json'))
                            output.line(SCANNER_RESTART_MESSAGE);
                    },
                    onAbandonedPauseResumed: () => {
                        if (!parsed.flags.has('json'))
                            output.line(ABANDONED_PAUSE_RESUMED);
                    },
                }, deps.scannerEnable?.source));
                const result = {
                    status: before?.reference.version === runtime.reference.version ? 'up_to_date' : 'updated',
                    version: runtime.manifest.version,
                    cli: { status: 'NOT_SELECTED' },
                    ...(process.env.MNEMONIK_DEV_RELEASE_DIR
                        ? { status: 'LIMITED', reason: 'dev_release_source' }
                        : {}),
                };
                if (parsed.flags.has('json'))
                    output.json(result);
                else
                    output.line(result.status === 'updated' ? 'Mnemonik updated.' : 'Mnemonik is up to date.');
            }
            else
                return await uninstallScannerOptOut(deps, output, scannerService(options), parsed.flags.has('json'));
            return 0;
        }
        catch (error) {
            if (command === 'update' && error instanceof ScannerConsentRequired) {
                const stateDir = deps.installStateDir ?? stateDirectory(process.platform, process.env, deps.home);
                const approval = await approveScannerUpdate(parsed, deps, output, stateDir, error.paused ? 'scanner_consent_required' : 'scanner_update_consent_required');
                if (approval.status === 'approved') {
                    if (parsed.flags.has('json'))
                        output.json({ status: 'updated' });
                    else
                        output.line('Mnemonik updated.');
                    return 0;
                }
                if (parsed.flags.has('json'))
                    output.json({
                        status: 'ACTION_REQUIRED',
                        reason: approval.reason,
                        action: SCANNER_APPROVAL_ACTION,
                        approval: SCANNER_APPROVAL_NOTE,
                    });
                else
                    for (const line of approvalLines(approval.reason, !personPresent(parsed, deps)))
                        output.line(line);
                return 3;
            }
            const failure = scannerFailure(error);
            if (command === 'uninstall' && parsed.flags.has('json'))
                output.json({
                    status: 'FAILED',
                    reason: failure?.reason ?? error.message,
                    action: failure?.action,
                });
            else
                output.error(command === 'update'
                    ? updateFailureMessage
                    : (failure?.summary ?? humanReason(error.message)));
            // A failure that leaves nothing to do says so on one line, not a blank one.
            if (command === 'uninstall' && !parsed.flags.has('json') && failure?.action)
                output.error(failure.action);
            if (command === 'update' && !parsed.flags.has('json')) {
                const action = await scannerRecoveryAction(error, {
                    stateDir: deps.installStateDir ?? stateDirectory(process.platform, process.env, deps.home),
                    ...deps.scannerService,
                });
                if (action) {
                    output.error(action.message);
                    if (action.action)
                        output.error(action.action);
                }
            }
            return 3;
        }
    }
    if (command === 'repair' || command === 'update' || command === 'uninstall') {
        const invalid = allowed(parsed, command === 'repair'
            ? ['host', 'component', 'apply']
            : command === 'update'
                ? ['host', 'automatic']
                : ['host', 'component', 'confirm']);
        if (invalid || subcommand)
            return invalid ? flagError(output, parsed, invalid) : usageError([command]);
        if (command === 'uninstall' && parsed.flags.has('non-interactive')) {
            const missing = requireConsent(parsed, output, ['confirm']);
            if (missing !== undefined)
                return missing;
        }
        if (!deps.runtimeUpdate || command !== 'update')
            return hostCommand(command, parsed, deps, output);
    }
    if (command === 'update') {
        const invalid = allowed(parsed, ['automatic']);
        if (invalid || subcommand)
            return invalid ? flagError(output, parsed, invalid) : usageError(['update']);
        const runtimeUpdate = deps.runtimeUpdate;
        if (!runtimeUpdate)
            return placeholder(output, parsed.flags.has('json'), 'update', 'runtime release and service restart');
        let runtime;
        try {
            runtime = await retryUpdateOnce(() => updateRuntime(runtimeUpdate));
        }
        catch {
            output.error(updateFailureMessage);
            return 3;
        }
        if (parsed.flags.has('json'))
            output.json({
                status: 'updated',
                artifact: runtime.manifest.artifact,
                version: runtime.manifest.version,
            });
        else
            output.line('Mnemonik updated.');
        return 0;
    }
    if (command === 'doctor') {
        if (subcommand)
            return usageError(['doctor']);
        return doctorCommand(parsed, deps, output);
    }
    if (command === 'diagnostics') {
        const invalid = allowed(parsed, subcommand === 'preview' ? ['out'] : []);
        const bundleId = rest[0];
        if (invalid ||
            !['preview', 'send'].includes(subcommand ?? '') ||
            (subcommand === 'preview' && rest.length) ||
            (subcommand === 'send' && (rest.length !== 1 || !bundleId)))
            return invalid
                ? flagError(output, parsed, invalid)
                : subcommand === 'preview' || subcommand === 'send'
                    ? argumentError(['diagnostics'], ['diagnostics', subcommand], rest, subcommand === 'send' ? 1 : 0)
                    : usageError(['diagnostics']);
        try {
            const result = subcommand === 'preview'
                ? await previewDiagnostics(parsed.flags.get('out'), deps.diagnostics)
                : await sendDiagnostics(bundleId, deps.diagnostics);
            const stream = deps.stdout ?? process.stdout;
            if (parsed.flags.has('json'))
                stream.write(`${JSON.stringify(result)}\n`);
            else if (subcommand === 'preview') {
                const preview = result;
                stream.write(`${JSON.stringify(preview.manifest, null, 2)}\nSHA-256: ${preview.sha256}\nPreview: ${preview.path}\n`);
            }
            else {
                stream.write(`Sent diagnostics bundle ${bundleId}.\n`);
            }
            return 0;
        }
        catch (error) {
            const nativeCode = error.code;
            const code = error instanceof DiagnosticsError
                ? error.code
                : typeof nativeCode === 'string'
                    ? nativeCode
                    : 'diagnostics_failed';
            if (parsed.flags.has('json'))
                output.json({ status: 'error', error: code });
            else if (/^(?:bundle_id_invalid|bundle_hash_mismatch|diagnostics_preview_invalid|ENOENT)$/u.test(code))
                output.error('Saved diagnostics could not be used.\nRun mnemonik diagnostics preview, then try again.');
            else
                output.error(subcommand === 'preview'
                    ? 'Diagnostics could not be created.\nRun mnemonik install to try again.'
                    : 'Diagnostics could not be sent.\nCheck your internet connection, then try again.');
            return 1;
        }
    }
    if (command === 'hooks') {
        const invalid = allowed(parsed, ['host', 'last', 'follow']);
        if (invalid)
            return flagError(output, parsed, invalid);
        if (subcommand !== 'log')
            return usageError(['hooks']);
        if (rest.length)
            return argumentError(['hooks', 'log'], ['hooks', 'log'], rest, 0);
        const host = parsed.flags.get('host');
        if (host !== undefined && !tracedHosts.includes(host))
            return usageFailure(output, parsed, { reason: 'invalid_value', path: ['hooks', 'log'], detail: String(host) }, `Unknown coding tool: ${String(host)}. Use claude-code, codex, cursor, antigravity or hermes.`);
        const lastFlag = parsed.flags.get('last');
        const last = lastFlag === undefined ? 20 : Number(lastFlag);
        if (!Number.isInteger(last) || last < 1 || last > 10_000)
            return usageFailure(output, parsed, { reason: 'invalid_value', path: ['hooks', 'log'], detail: String(lastFlag) }, '--last takes a whole number from 1 to 10000.');
        const json = parsed.flags.has('json');
        const follow = parsed.flags.has('follow');
        const stop = new AbortController();
        const interrupt = () => stop.abort();
        if (follow && !deps.hooksLog?.signal)
            process.once('SIGINT', interrupt);
        try {
            const shown = await hooksLog({
                stateDir: deps.installStateDir ?? stateDirectory(process.platform, process.env, deps.home),
                hosts: host ? [host] : undefined,
                alive: deps.hooksLog?.alive,
                now: deps.hooksLog?.now,
                last,
                follow: follow && {
                    signal: deps.hooksLog?.signal ?? stop.signal,
                    pollMs: deps.hooksLog?.pollMs,
                },
                print: (invocation) => {
                    if (json && follow)
                        output.json(invocation);
                    else if (!json)
                        output.line(invocationLine(invocation));
                },
            });
            if (json && !follow)
                output.json({ invocations: shown });
            else if (!json && !shown.length && !follow)
                output.line(hookTraceEnabled(process.env)
                    ? "No hook runs were found in this machine's Mnemonik state folder."
                    : "No hook runs were found in this machine's Mnemonik state folder. MNEMONIK_HOOK_TRACE=off is set here, so hooks started from this environment record nothing.");
        }
        finally {
            process.removeListener('SIGINT', interrupt);
        }
        return 0;
    }
    if (command === 'status') {
        const invalid = allowed(parsed, []);
        if (invalid || subcommand)
            return invalid ? flagError(output, parsed, invalid) : usageError(['status']);
        // Each separately authorized part on this computer: every installed coding
        // tool's MCP connection (the server's record and the tool's own store) and
        // hooks, the scanner, and the CLI. One line each; none is ever dropped.
        const stateDir = deps.hostManagement?.stateDir ??
            deps.installStateDir ??
            stateDirectory(process.platform, process.env, deps.home);
        const editors = await installedCodingTools(deps.home ?? homedir(), stateDir);
        const version = await packageVersion();
        const store = new RuntimeStore(deps.installStateDir ?? stateDirectory(process.platform, process.env, deps.home));
        // The installation, the server's record of this machine's authorizations
        // and the update hint do not depend on one another, so they are read at the
        // same time. Each probe is already bounded and says "unknown" rather than
        // wait: the grants and the hint 2.5 s, project requests 5 s, git 2 s. Only
        // the readiness upload below needs the finished document.
        const documentRead = collectCurrentInstallation(deps, output, parsed.flags.has('json') ? undefined : (line) => output.line(line));
        // The readiness upload needs only the document, so it starts as soon as
        // the document is known; what it found is said at the end, as before.
        const reportSent = documentRead.then((document) => reportCurrentInstallation(deps, output, document));
        reportSent.catch(() => undefined);
        const [document, evidence, companion, hint] = await Promise.all([
            documentRead,
            authorizationEvidence(deps, output, editors
                .map((editor) => editor.host)
                .filter((host) => hostOrder.includes(host))),
            storedCompanion(deps),
            cliUpdateHint(store, version, { fetcher: deps.registryFetch }),
        ]);
        const tools = codingToolStatuses(editors, document.conditions ?? [], evidence.mcp, await hookAuthorizations(stateDir, editors));
        // The scanner's state is read where collectStatusDocument reads it.
        const scanner = await scannerAuthorization(deps.projectStateDir ??
            deps.installStateDir ??
            stateDirectory(process.platform, process.env, deps.home));
        const shown = withCodingTools(document, tools, evidence.mcp, scanner);
        const authorizations = authorizationEntries({
            tools,
            mcp: evidence.mcp,
            ...(companion ? { companion } : {}),
            conditions: shown.conditions ?? [],
            scanner,
            cli: evidence.cli,
        });
        if (!parsed.flags.has('json')) {
            renderStatusSummaries(shown, output, { agent: !personPresent(parsed, deps) });
            for (const entry of authorizations)
                if (entry.component === 'cli' && entry.state === 'signed_in')
                    output.cliSignedIn(entry.email);
                else
                    output.line(entry.line);
            await renderRefusals(refusalStateDir(deps), output);
        }
        if (parsed.flags.has('json'))
            output.json({
                ...shown,
                // The account is shown to the person only; JSON stays free of it.
                authorizations: authorizations.map((entry) => entry.component === 'cli' && entry.state === 'signed_in'
                    ? { component: 'cli', state: 'signed_in', line: 'CLI: signed in.' }
                    : entry),
                cli: { version, ...(hint ? { updateAvailable: hint } : {}) },
            });
        else if (hint)
            output.line(hint);
        // The console reads authorizations live, so the machine report keeps only
        // what this machine itself showed: a line stored there would go stale.
        const reported = await reportSent;
        if (reported === 'signed_out' && !parsed.flags.has('json'))
            output.line(REPORT_NOT_SENT.sentence);
        else if (typeof reported === 'object' && !parsed.flags.has('json'))
            output.line(humanReason(reported.refused));
        return statusExitCode(shown);
    }
    if (command === 'connect') {
        const invalid = allowed(parsed, []);
        if (invalid)
            return flagError(output, parsed, invalid);
        if (!subcommand || rest.length || !hostOrder.includes(subcommand))
            return subcommand && !hostOrder.includes(subcommand)
                ? usageError(['connect'], { reason: 'invalid_value', detail: subcommand })
                : argumentError(['connect'], ['connect'], [subcommand ?? '', ...rest].filter(Boolean), 1);
        const host = subcommand;
        const editor = (await localEditorStatus(deps.home ?? homedir())).find((candidate) => candidate.host === host);
        // A tool already authorized here (or, for one that opens this machine from
        // another computer, there) needs nothing. Idle time is not an ended
        // authorization: the tool renews it when next used. The tool's own store
        // decides whether it still holds what the server lists (2026-10-12), and a
        // side that could not be checked is said, never assumed.
        const tool = launchHostLabels[host];
        const mcp = editor?.mcp === 'ready'
            ? (await authorizationEvidence(deps, output, [host])).mcp.get(host)
            : undefined;
        const json = parsed.flags.has('json');
        const connected = !!mcp &&
            ['authorized', 'authorized_elsewhere', 'store_unchecked', 'server_unchecked'].includes(mcp.state);
        const companion = host === 'hermes' ? await storedCompanion(deps) : undefined;
        const companionPending = !!companion && companionState(companion) === 'not_authorized';
        if (!companionPending && ((mcp && connected) || (companion && editor?.mcp === 'missing'))) {
            const line = [
                ...(mcp && connected ? [mcpLine(tool, host, mcp)] : []),
                ...(companion ? [companionLines[companionState(companion)]] : []),
            ].join(' ');
            if (json)
                output.json({ status: 'READY', reason: line, mcp });
            else
                output.line(line);
            return 0;
        }
        // Codex and Hermes have a headless login command, so they can be authorized
        // from here; the others print their own instructions as before. An agent
        // runs this for the person, with --json and without a terminal, so under
        // --json the link comes first as its own line for the agent to hand over.
        const loginCommand = loginCommands[host];
        const logins = [];
        if (loginCommand && editor?.mcp === 'ready' && !connected)
            logins.push({
                command: loginCommand,
                signedIn: signedInMessage(tool),
                linkReason: signInLinkReason(tool),
                notApproved: connectNotApprovedMessage(tool, host),
            });
        if (companionPending)
            logins.push({
                command: ['hermes', 'mcp', 'login', 'mnemonik-companion', '--flow', 'browser'],
                signedIn: COMPANION_SIGNED_IN,
                linkReason: COMPANION_LINK_REASON,
                notApproved: COMPANION_NOT_APPROVED,
            });
        const signedIn = [];
        if (logins.length) {
            const bearer = await auth(deps, output, false)
                .getCliBearer()
                .catch(() => undefined);
            for (const login of typeof bearer === 'string' ? logins : []) {
                const outcome = await runEditorLogin({
                    command: login.command,
                    apiOrigin: apiOrigin(),
                    issuer: process.env.MNEMONIK_OAUTH_ISSUER ?? 'https://auth.mnemonik.ai',
                    bearer: () => Promise.resolve(String(bearer)),
                    print: (line) => {
                        if (!json)
                            output.line(line);
                        else if (/^https?:\/\//u.test(line))
                            output.json({ status: 'SIGN_IN_LINK', url: line, reason: login.linkReason });
                    },
                    fetch: deps.grantFetch,
                    ...deps.editorLogin,
                });
                if (outcome === 'not_approved') {
                    if (json)
                        output.json({
                            status: 'ACTION_REQUIRED',
                            reason: login.notApproved,
                            actions: [`mnemonik connect ${host}`],
                        });
                    else
                        output.line(login.notApproved);
                    return 1;
                }
                // A tool that could not be started at all still has its own instructions.
                if (outcome !== 'signed_in')
                    break;
                if (!json)
                    output.line(login.signedIn);
                signedIn.push(login.signedIn);
            }
            if (signedIn.length === logins.length) {
                const next = host === 'hermes' ? await finishHermesSignIn(parsed, deps, output) : undefined;
                if (json)
                    output.json({
                        status: 'READY',
                        reason: signedIn.join(' '),
                        ...(next ? { actions: [next] } : {}),
                    });
                else if (next)
                    output.line(next);
                return 0;
            }
        }
        // Studio is authorized, or is not part of this installation: only Companion is left to do.
        if (companionPending && (connected || signedIn.length || editor?.mcp !== 'ready')) {
            const reason = companionLines.not_authorized;
            const actions = hermesLoginSteps('mnemonik-companion');
            if (json)
                output.json({ status: 'ACTION_REQUIRED', reason, actions });
            else
                for (const line of [reason, ...actions])
                    output.line(line);
            return 3;
        }
        const reason = editor?.mcp === 'invalid' && editor.unreadable
            ? editor.unreadable
            : editor?.mcp === 'disabled'
                ? `${tool} MCP: turned off.`
                : editor?.mcp === 'ready' && mcp
                    ? mcpLine(tool, host, mcp, false)
                    : `${tool} MCP: not set up on this computer.`;
        const actions = editor?.mcp === 'ready'
            ? host === 'hermes'
                ? hermesLoginSteps('mnemonik')
                : editorAuthorizationRows([host])
            : [
                editor?.mcp === 'invalid'
                    ? UNREADABLE_SETTINGS_ACTION
                    : editor?.mcp === 'disabled'
                        ? mcpTurnOnAction[host]
                        : 'Run mnemonik install to set it up again.',
            ];
        if (json)
            output.json({ status: 'ACTION_REQUIRED', reason, actions, ...(mcp ? { mcp } : {}) });
        else {
            output.line(reason);
            for (const action of actions)
                output.line(action);
        }
        return 3;
    }
    if (command === 'project') {
        if (!subcommand ||
            !['init', 'setup', 'status', 'link', 'ensure', 'delete'].includes(subcommand))
            return usageError(['project']);
        if (subcommand === 'delete') {
            const unknown = allowed(parsed, ['confirm']);
            if (unknown || rest.length > 1)
                return unknown
                    ? flagError(output, parsed, unknown)
                    : argumentError(['project', 'delete'], ['project', 'delete'], rest, 1);
            return deleteProjectCommand(parsed, rest, deps, output);
        }
        const invalid = allowed(parsed, subcommand === 'ensure'
            ? ['agent']
            : subcommand === 'status'
                ? []
                : subcommand === 'link'
                    ? ['apply', 'non-git', 'confirm-mismatch', 'replace']
                    : subcommand === 'setup'
                        ? ['apply', 'non-git', 'owner', 'cancel']
                        : ['apply', 'non-git', 'owner']);
        if (invalid)
            return flagError(output, parsed, invalid);
        if (subcommand === 'ensure') {
            // The output is always JSON, so `--json` changes nothing, and it never
            // asks. `--agent` is the hook's: only then is a request id read from
            // stdin, so an agent's shell with stdin left open does not wait forever.
            if (rest.length)
                return usageError(['project', 'ensure']);
            return ensureProjectForAgent({
                output,
                cwd: deps.cwd ?? process.cwd(),
                executor: deps.projectExecutor,
                input: deps.input ?? process.stdin,
                handoff: parsed.flags.has('agent'),
                // The same sign-in reader status and every other command use.
                runtime: {
                    stateDir: deps.projectStateDir ?? deps.installStateDir,
                    fetch: deps.grantFetch,
                    getCliBearer: auth(deps, output, true).getCliBearer,
                },
            });
        }
        if (subcommand !== 'status' && subcommand !== 'setup' && parsed.flags.has('non-interactive')) {
            const missing = requireConsent(parsed, output, ['apply']);
            if (missing !== undefined)
                return missing;
        }
        if ((subcommand === 'link' && (rest.length < 1 || rest.length > 2)) ||
            (subcommand !== 'link' && rest.length > 1))
            return argumentError(['project', subcommand], ['project', subcommand], rest, subcommand === 'link' ? 2 : 1);
        return runProjectCommand({
            command: subcommand,
            ...(subcommand === 'link' ? { projectId: rest[0], path: rest[1] } : { path: rest[0] }),
            json: parsed.flags.has('json'),
            nonInteractive: parsed.flags.has('non-interactive'),
            apply: parsed.flags.has('apply'),
            confirmMismatch: parsed.flags.has('confirm-mismatch'),
            replace: parsed.flags.has('replace'),
            cancel: parsed.flags.has('cancel'),
            owner: typeof parsed.flags.get('owner') === 'string'
                ? parsed.flags.get('owner')
                : undefined,
        }, {
            output,
            input: deps.input ?? process.stdin,
            cwd: deps.cwd ?? process.cwd(),
            home: deps.home,
            executor: deps.projectExecutor,
            resolver: deps.projectResolver,
            stateDir: deps.projectStateDir ?? deps.installStateDir,
            getCliBearer: deps.getCliBearer,
            transport: deps.projectTransport,
        });
    }
    if (command === 'identity') {
        if (subcommand !== 'migrate')
            return usageError(['identity', 'migrate']);
        const invalid = allowed(parsed, ['report', 'backup', 'apply', 'verify', 'rollback']);
        if (invalid)
            return flagError(output, parsed, invalid);
        const selected = ['report', 'backup', 'apply', 'verify', 'rollback'].filter((flag) => parsed.flags.has(flag));
        if (selected.length > 1)
            return usageFailure(output, parsed, { reason: 'invalid_flag', detail: `--${selected[1]}` }, 'Choose one migration phase: --report, --backup, --apply, --verify, or --rollback');
        const mode = (selected[0] ?? 'report');
        if (rest.length && mode !== 'report' && mode !== 'backup')
            return usageFailure(output, parsed, { reason: 'invalid_value', detail: rest[0] }, 'Paths are only accepted by --report and --backup');
        let result;
        try {
            result = await runIdentityMigration({
                mode,
                paths: rest,
                runId: typeof parsed.flags.get('rollback') === 'string'
                    ? parsed.flags.get('rollback')
                    : undefined,
                home: deps.home,
                cwd: deps.cwd,
                stateDir: deps.identityStateDir,
            });
        }
        catch (error) {
            output.error(humanReason(error.message));
            return 1;
        }
        if (parsed.flags.has('json'))
            output.json(result);
        else if ('report' in result) {
            for (const entry of result.report.entries)
                output.line(`${entry.path}: ${humanIdentityState(entry.state)}`);
            output.line(`Checked ${result.report.entries.length} project identity files.`);
            if (result.status === 'backed_up')
                output.line(`Backup run: ${result.runId} (${result.count} file(s))`);
        }
        else {
            output.line(`Identity migration: ${result.passed} passed; ${result.failed} failed.`);
            for (const failure of result.failures)
                output.error(humanReason(failure));
        }
        return 'failed' in result && result.failed > 0 ? 1 : 0;
    }
    if (command === 'scanner') {
        if (!subcommand ||
            rest.length ||
            ![
                'enable',
                'start',
                'stop',
                'pause',
                'resume',
                'export-preview',
                'uninstall',
                'status',
            ].includes(subcommand))
            return usageError(subcommand && helpScreen(['scanner', subcommand]) ? ['scanner', subcommand] : ['scanner']);
        const invalid = allowed(parsed, subcommand === 'enable'
            ? ['accept-indexing', 'apply', 'scan-roots', 'exclusions', 'no-browser', 'retry', 'skip']
            : subcommand === 'export-preview'
                ? ['out']
                : subcommand === 'uninstall'
                    ? ['confirm']
                    : subcommand === 'start'
                        ? ['retry', 'skip']
                        : []);
        if (invalid)
            return flagError(output, parsed, invalid);
        if (parsed.flags.has('retry') && parsed.flags.has('skip'))
            return flagError(output, parsed, 'Unknown flag combination: --retry --skip');
        if (subcommand === 'enable')
            return enableCommand(parsed, deps, output);
        if (subcommand === 'uninstall') {
            const declined = await confirmScannerOptOut(parsed, deps, output);
            if (declined !== undefined)
                return declined;
        }
        if (subcommand === 'status' && deps.scannerStatus) {
            const status = await deps.scannerStatus();
            const omitted = status.repositories
                .filter((repository) => !repository.selected)
                .map((repository) => ({
                kind: 'scanner_omitted',
                component: repository.path,
                reason: `${repository.path} was omitted from scanner coverage.`,
                action: 'Run mnemonik scanner enable to change coverage.',
            }));
            const projects = status.repositories.map((repository) => {
                const conditions = !repository.selected
                    ? [
                        {
                            kind: 'scanner_omitted',
                            reason: 'Scanner coverage was deliberately omitted.',
                            action: 'Run mnemonik scanner enable to add this project.',
                        },
                    ]
                    : repository.state === 'not_set_up' || repository.state === 'action_required'
                        ? [
                            {
                                kind: 'project_identity_choice_pending',
                                reason: 'Project setup is not complete.',
                                action: `Run mnemonik project init ${repository.path}.`,
                            },
                        ]
                        : [];
                return {
                    displayName: repository.path,
                    repositoryMatch: repository.state,
                    summary: { conditions },
                    action: conditions[0]?.action ?? null,
                };
            });
            const document = serializeReadiness({
                installation: { conditions: omitted },
                projects,
                scanner: {
                    roots: status.roots,
                    heartbeatAt: null,
                    version: null,
                    readiness: null,
                    acceptedDisclosureVersion: null,
                },
                limitedMode: omitted.length
                    ? {
                        acknowledgement: 'Scanner coverage was deliberately limited.',
                        enableScannerAction: 'npx -y @mnemonik/cli@latest scanner enable',
                    }
                    : null,
            });
            if (parsed.flags.has('json'))
                output.json(document);
            else {
                renderScannerStatus(status, output);
                output.line(describeReadiness(document.installation));
                await renderRefusals(refusalStateDir(deps), output);
            }
            return document.projects?.some((project) => project.summary.state === 'FAILED')
                ? 1
                : document.projects?.some((project) => project.summary.state !== 'READY')
                    ? 3
                    : 0;
        }
        const json = parsed.flags.has('json');
        const service = scannerService({
            stateDir: deps.installStateDir ?? stateDirectory(process.platform, process.env, deps.home),
            waiting: json
                ? undefined
                : (phase, ms) => output.line(`Waiting for scanner ${phase} (up to ${ms / 1000} seconds).`),
            timeout: json || parsed.flags.has('non-interactive')
                ? retryOnce(parsed.flags)
                : async (phase) => (await chooseHostProfile(deps.input ?? process.stdin, output, [
                    `Retry scanner ${phase}`,
                    'Skip scanner',
                ]))?.startsWith('Retry')
                    ? 'retry'
                    : 'skip',
            ...deps.scannerService,
        });
        try {
            const options = {
                stateDir: deps.installStateDir ?? stateDirectory(process.platform, process.env, deps.home),
                ...deps.scannerService,
            };
            // Resume cannot lift a pause for consent; say what can.
            if (subcommand === 'resume' && pausedForConsent(await scannerReceipt(options.stateDir)))
                return scannerConsentRequired(output, json, !personPresent(parsed, deps));
            if (subcommand === 'pause' || subcommand === 'resume')
                await controlScanner(subcommand, options);
            else if (subcommand === 'export-preview') {
                const out = parsed.flags.get('out');
                if (typeof out !== 'string')
                    return actionRequired(output, json, 'Supply --out for a local payload preview');
                const result = await service.exportPreview(out);
                output.line(result.stdout.trim());
                return 0;
            }
            else if (subcommand === 'start') {
                const supervisor = await service.status();
                if (supervisor.running) {
                    if (json)
                        output.json({
                            status: 'ACTION_REQUIRED',
                            reason: 'instance_running',
                            pid: supervisor.pid,
                        });
                    else
                        output.line(`Scanner is already running (PID ${supervisor.pid}).`);
                    return 3;
                }
                await service.start();
            }
            else if (subcommand === 'stop') {
                // Tell the server this stop was chosen, so it is not taken for a reboot.
                // A scanner that is not running has nothing to announce.
                await controlScanner('stop', options).catch(() => undefined);
                await service.stop();
                // The boot registration stays, so say what stopping does and does not do.
                if ((deps.scannerService?.platform ?? process.platform) === 'darwin')
                    output.line('Background indexing will start again when this Mac restarts.');
            }
            else if (subcommand === 'uninstall')
                return await uninstallScannerOptOut(deps, output, service, json);
            const includesStatus = ['status', 'pause', 'resume'].includes(subcommand);
            const supervisor = includesStatus ? await service.status() : undefined;
            const receipt = includesStatus ? await scannerReceipt(options.stateDir) : undefined;
            const result = {
                status: service.verified ? 'READY' : 'ok',
                ...(supervisor
                    ? {
                        supervisor,
                        receipt: receipt
                            ? { ...receipt, snapshot: { ...receipt.snapshot, supervisor } }
                            : receipt,
                    }
                    : {}),
            };
            if (json)
                output.json(result);
            else {
                output.line(subcommand === 'status' && supervisor
                    ? supervisor.installed
                        ? `Scanner status: ${result.status} (service: ${supervisor.kind}, ${supervisor.running ? 'running' : 'stopped'})`
                        : `Scanner status: ${result.status} (service not registered; run mnemonik scanner start)`
                    : `Scanner ${subcommand}: ${result.status}`);
                if (subcommand === 'status')
                    await renderRefusals(options.stateDir, output);
            }
            return 0;
        }
        catch (error) {
            const failure = scannerFailure(error) ??
                new ScannerServiceLimited('scanner_service_unavailable', error.message);
            const result = {
                status: 'LIMITED',
                reason: failure.reason,
                detail: failure.message,
                action: failure.action,
                choices: ['retry', 'skip'],
            };
            if (json)
                output.json(result);
            else {
                output.line(failure.summary);
                if (failure.action)
                    output.line(failure.action);
            }
            return 3;
        }
    }
    if (command === 'auth') {
        const invalid = allowed(parsed, [
            'host',
            'no-browser',
            'reopen-install',
            ...(subcommand === 'logout' ? ['confirm'] : []),
        ]);
        if (invalid ||
            rest.length ||
            !['login', 'renew', 'status', 'logout'].includes(subcommand ?? '') ||
            (parsed.flags.has('reopen-install') && subcommand !== 'login' && subcommand !== 'renew'))
            return invalid
                ? flagError(output, parsed, invalid)
                : usageError(subcommand && helpScreen(['auth', subcommand]) ? ['auth', subcommand] : ['auth'], !rest.length && ['login', 'renew', 'status', 'logout'].includes(subcommand ?? '')
                    ? { reason: 'invalid_flag', detail: '--reopen-install' }
                    : undefined);
        const host = parsed.flags.get('host');
        if (host && !hostOrder.includes(host))
            return usageFailure(output, parsed, { reason: 'invalid_value', detail: String(host) }, 'Invalid host');
        // `auth renew` is `auth login` that always signs in again, as on a machine
        // with no sign-in: the renew action follows a token the server refused.
        if (subcommand === 'login' || subcommand === 'renew') {
            if (host)
                return usageFailure(output, parsed, { reason: 'invalid_flag', detail: '--host' }, 'Use mnemonik connect <host> for a host login');
            const noBrowser = parsed.flags.has('no-browser');
            const bearer = await ensureCliAuth(deps, output, noBrowser, true, subcommand === 'renew');
            if (parsed.flags.has('reopen-install')) {
                const current = await currentInstallSession(bearer, deps.grantFetch);
                if (current) {
                    if (typeof current.expires_at !== 'string')
                        throw new Error('invalid_install_session');
                    output.line(`An install session is already open until ${current.expires_at}; run the install again`);
                    return 0;
                }
                const installation = (await grantTransport(async () => bearer, deps.grantFetch).list())
                    .deviceInstallationId;
                if (!installation)
                    throw new Error('installation_required');
                const sessionAuth = deps.cliAuth ??
                    createCliAuth({
                        stateDir: deps.installStateDir,
                        deviceInstallationId: installation,
                        noBrowser,
                        print: (line) => output.line(line),
                    });
                await ensureInstallSession({
                    bearer,
                    deviceInstallationId: installation,
                    currentSession: null,
                    authorize: async () => {
                        await sessionAuth.signIn();
                        const reopened = await sessionAuth.getCliBearer();
                        if (typeof reopened !== 'string')
                            throw new Error(reopened.reason);
                        return reopened;
                    },
                });
            }
            return 0;
        }
        if (subcommand === 'logout' && !host) {
            await auth(deps, output, false).logout();
            if (parsed.flags.has('json'))
                output.json({ status: 'logged_out' });
            else
                output.line('Logged out.');
            return 0;
        }
        const state = deps.hostManagement?.stateDir ??
            deps.installStateDir ??
            stateDirectory(process.platform, process.env, deps.home);
        let managed;
        try {
            managed = await hostDependencies(deps, output, state);
        }
        catch (error) {
            if (!isCredentialSessionUnavailableError(error))
                throw error;
            if (parsed.flags.has('json'))
                output.json({ status: 'ACTION_REQUIRED', reason: error.reason, detail: error.message });
            else
                output.line(error.message);
            return 3;
        }
        if (!managed.grants)
            return actionRequired(output, parsed.flags.has('json'), 'host_grant_unverified');
        if (subcommand === 'status') {
            const status = await managed.grants.list();
            if (status.account !== managed.account)
                return actionRequired(output, parsed.flags.has('json'), 'host_account_mismatch');
            const grants = status.grants
                .filter((g) => {
                const grantHostName = grantHost(g);
                return ((!grantHostName || hostOrder.includes(grantHostName)) &&
                    (!host || grantHostName === host));
            })
                .map((g) => ({ ...g, host: grantHost(g) ?? g.clientName ?? g.clientId }));
            // Revoked, expired and unfinished grants stay in --json with their status.
            const signedIn = grants.filter(validGrant);
            // The account's grants say an authorization exists; what each coding tool
            // stores on this computer says whether it can use one here.
            const tools = hostOrder.filter((tool) => !host || tool === host);
            const stored = await storedAuthorizations(deps, tools);
            const storedJson = Object.fromEntries([...stored].filter((entry) => !!entry[1]));
            if (parsed.flags.has('json'))
                output.json({
                    account: status.account,
                    grants,
                    ...(Object.keys(storedJson).length ? { stored: storedJson } : {}),
                });
            else if (!signedIn.length)
                output.line(host
                    ? `${launchHostLabels[host]} MCP: not authorized on any of your computers.`
                    : humanReason('not_signed_in'));
            else {
                output.cliSignedIn(status.email);
                const onThisComputer = (tool) => (summary) => {
                    const here = stored.get(tool);
                    const note = storeNote(launchHostLabels[tool], here);
                    if (!note)
                        return summary;
                    return `${summary}. ${note}${here?.state === 'missing' ? ` ${authorizeStep(tool)}` : ''}`;
                };
                for (const line of grantSummaryLines(signedIn, launchHostLabels, Date.now(), Object.fromEntries(tools.map((tool) => [tool, onThisComputer(tool)]))))
                    output.line(line);
                output.line("These are your account's authorizations on all your computers. Older ones stay valid until `mnemonik auth logout`, and `mnemonik auth status --json` lists every one.");
            }
            return 0;
        }
        const confirmed = parsed.flags.has('confirm') ||
            (await managed.offerRevoke?.(host)) ||
            (!parsed.flags.has('json') &&
                !parsed.flags.has('non-interactive') &&
                (await chooseHostProfile(deps.input ?? process.stdin, output, [
                    'Keep grant',
                    `Revoke ${host} grant`,
                ]))?.startsWith('Revoke'));
        if (!confirmed)
            return actionRequired(output, parsed.flags.has('json'), `Confirm revocation with mnemonik auth logout --host ${host} --confirm`);
        const revoked = await logoutHost(host, {
            ...managed,
            instruction: (text) => {
                if (!parsed.flags.has('json'))
                    output.line(text);
            },
        });
        if (parsed.flags.has('json'))
            output.json({ status: 'revoked', host, grants: revoked });
        else
            output.line(`Revoked ${revoked.length} ${host} grant(s).`);
        return 0;
    }
    if (command === 'logout') {
        if (subcommand)
            return usageError(['logout']);
        const invalid = allowed(parsed, []);
        if (invalid)
            return flagError(output, parsed, invalid);
        await auth(deps, output, false).logout();
        if (parsed.flags.has('json'))
            output.json({ status: 'logged_out' });
        else
            output.line('Logged out.');
        return 0;
    }
    return usageError([]);
}
const serializeReadiness = (input) => devReadiness(baseReadiness(input));
//# sourceMappingURL=router.js.map