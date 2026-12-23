import { parse as parseToml } from 'smol-toml';
import { CODEX_TRUST_MESSAGE } from '../humanReason.js';
import { apiOrigin } from '@mnemonik/shared';
import { readFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { hostPackageImports, hostOrder, launchHosts, } from './adapters.js';
import { RuntimeStore, hash, hostNpmSource, } from '../runtime/store.js';
import { bytesAt, digest, interrupted, withInstall } from './journal.js';
import { readOwnership, rollbackHost, saveOwnership, } from './ownership.js';
import { ensureInstallSession } from '../auth/installSession.js';
import { createCliCredentials } from '../auth/credentials.js';
import { readInstallation } from '../installation.js';
/** The one Codex trust step, for every surface (status, doctor, install, update). */
export function codexTrustAction(_resolvedPath) {
    return CODEX_TRUST_MESSAGE.nextStep;
}
export const CODEX_TRUST_ACTION = codexTrustAction();
/** L-86: shown once, when an install drops the family from Codex's hook command. */
export const CODEX_TRUST_MIGRATION = "Mnemonik's Codex hooks no longer change when your sign-in changes. Codex will ask you to trust them one last time.";
// A command written before L-86: the credential family sat inside the text Codex fingerprints.
const LEGACY_CODEX_COMMAND = / --credential-family [A-Za-z0-9_-]+(?: --server \S+)? --mnemonik-owner=codex-hooks/;
const identity = (t) => `${t.host}:${t.component ?? 'hooks'}:${t.scope}:${t.profilePath ?? (t.scope === 'user' ? t.home : t.projectRoot)}`;
export async function hostSource(host, packagePath = new URL('../../package.json', import.meta.url)) {
    const pkg = JSON.parse(await readFile(packagePath, 'utf8'));
    return hostNpmSource(host, pkg.mnemonik.hosts[host]);
}
function targetFor(selection, runtime, store, owned) {
    return {
        component: selection.component ?? 'hooks',
        scope: selection.scope,
        projectRoot: selection.projectRoot,
        credentialFamily: '',
        runtimeEntry: runtime.entry,
        runtimeRoot: dirname(store.pointerPath(selection.host)),
        ...(owned
            ? { createdFiles: owned.files.filter((file) => file.created).map((file) => file.path) }
            : {}),
    };
}
function environment(selection, env = process.env, owned = false) {
    const result = { ...env, HOME: selection.home, USERPROFILE: selection.home };
    if (owned)
        result.MNEMONIK_CLI_OWNED_TARGET = '1';
    if (selection.scope === 'user' && selection.profilePath) {
        if (selection.host === 'codex')
            result.CODEX_HOME = dirname(selection.profilePath);
        if (selection.host === 'claude-code') {
            const folder = dirname(selection.profilePath);
            const standard = selection.component === 'mcp' ? selection.home : join(selection.home, '.claude');
            if (folder === standard)
                delete result.CLAUDE_CONFIG_DIR;
            else
                result.CLAUDE_CONFIG_DIR = folder;
        }
        if (selection.host === 'antigravity')
            result.GEMINI_HOME = dirname(dirname(selection.profilePath));
        // Hermes would otherwise follow the profile the person last switched to.
        if (selection.host === 'hermes')
            result.MNEMONIK_HERMES_HOME = dirname(selection.profilePath);
    }
    for (const key of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'GEMINI_HOME'])
        if (result[key])
            result[key] = resolve(result[key]);
    return result;
}
function packageImport(imports, host) {
    if (!hostOrder.includes(host))
        throw new Error('unsupported_host');
    return (imports ?? hostPackageImports)[host];
}
async function stage(journal, run, changes, runtime) {
    for (const change of changes)
        await journal.plan(change.path, change.remove || absent(change) ? null : change.content, {
            kind: 'host',
            host: run.host,
            group: run.id,
            staging: 'inactive',
            version: runtime.manifest.version,
            artifactDigest: runtime.reference.manifestSha256,
        });
    for (const change of changes)
        await journal.stage(absent(change) ? { ...change, remove: true } : change);
}
/** A file the host has yet to create, which its own command will. */
const absent = (change) => !!change.run && change.content.length === 0;
async function apply(journal, run, changes) {
    for (const target of journal.data.targets.filter((t) => t.group === run.id)) {
        const own = changes.find((change) => change.path === target.path && change.run);
        const write = own?.run;
        if (write && target.status === 'staged')
            own.content = (await journal.commitRun(target, () => write.call(own))) ?? Buffer.alloc(0);
        else
            await journal.commit(target);
    }
}
function actionFor(reason, selection, resolvedPath) {
    if (reason === 'unsupported_version')
        return `upgrade ${selection.host} to ${selection.host === 'codex' ? '0.145.0' : 'a supported version'} and retry`;
    if (reason === 'unverified_version')
        return `Verify ${selection.host} is installed and prints a supported version, then retry.`;
    if (reason === 'codex_trust_pending')
        return codexTrustAction(resolvedPath);
    if (reason === 'codex_trust_declined')
        return 'Approve the Mnemonik hook in Codex.';
    if (reason === 'codex_hooks_policy_disabled')
        return 'Review Codex [features] hooks = false, then rerun repair with --apply to re-enable it.';
    if (reason === 'mcp_name_conflict')
        return `Resolve the existing Mnemonik MCP declaration in ${selection.host}, then retry.`;
    if (reason === 'invalid_mcp_toml')
        return `Correct the line named above in ${selection.host}'s settings file, then run mnemonik repair --host ${selection.host}.`;
    if (reason === 'invalid_hermes_config')
        return 'Run hermes config edit, fix the formatting error, then retry.';
    if (reason === 'hermes_plugin_name_conflict')
        return `Hermes already has a different plugin named ${selection.component === 'companion' ? 'mnemonik-companion' : 'mnemonik'}. Rename or remove it, then retry.`;
    if (reason === 'hermes_unavailable')
        return 'Check that "hermes config path" works in this terminal, then retry.';
    if (reason === 'mcp_toml_write_refused')
        return `Nothing was written. Check ${selection.host}'s settings file by hand, then retry.`;
    if (reason === 'project_shared_declaration_conflict')
        return 'Ask the collaborator who owns the project declaration to reconcile it, then retry.';
    if (['hooks_missing', 'mcp_declaration_missing', 'companion_missing'].includes(reason))
        return `mnemonik repair --host ${selection.host} --component ${selection.component ?? 'hooks'}`;
    if (reason === 'installation_required')
        return 'Run mnemonik install first.';
    if (reason === 'digest_mismatch')
        return 'mnemonik repair';
    if (reason === 'hook_credential_authorization_required')
        return 'Run `mnemonik auth login --reopen-install` to start a new install session';
    if (reason === 'hook_credential_refused')
        return HOOK_CREDENTIAL_FIX;
    return undefined;
}
/** A person's step: issuing hook credentials needs this machine's CLI signed in and approved. */
const HOOK_CREDENTIAL_FIX = 'A person must approve a new sign-in: run `mnemonik auth login --reopen-install`, approve it in the browser, then run `mnemonik repair`.';
const HOOK_CREDENTIAL_NEEDS_PERSON = `Mnemonik's hooks have lost their sign-in and are not working. ${HOOK_CREDENTIAL_FIX}`;
/**
 * The server's record of a component family of this installation. Anything it cannot answer
 * (no CLI sign-in here, unreachable, a server without the route) is `unknown`, never a reason
 * to replace a family.
 */
async function serverFamilyState(id, deps) {
    const bearer = await deps.getCliBearer?.().catch(() => undefined);
    if (typeof bearer !== 'string' || !bearer)
        return 'unknown';
    const response = await (deps.credentialFetch ?? fetch)(`${apiOrigin()}/api/v1/component-credentials/${encodeURIComponent(id)}`, { headers: { authorization: `Bearer ${bearer}` }, signal: AbortSignal.timeout(5_000) }).catch(() => undefined);
    if (!response)
        return 'unknown';
    const body = (await response.json().catch(() => ({})));
    if (response.status === 404 && body.error === 'family_not_found')
        return 'not_found';
    if (!response.ok)
        return 'unknown';
    return body.state === 'active' || body.state === 'revoked' || body.state === 'superseded'
        ? body.state
        : 'unknown';
}
/**
 * The first candidate hook family that is still live: held here, inside its refresh window,
 * not refused by the server to a hook (the refusal a hook records), and not reported revoked,
 * superseded or unknown by the server.
 */
async function liveHookFamily(candidates, credentials, deps, states) {
    for (const id of candidates) {
        const family = await credentials.readFamily(id).catch(() => null);
        if (!family || !(Date.parse(family.refreshExpiresAt) > Date.now()))
            continue;
        if (await credentials.readRefusal(id).catch(() => null))
            continue;
        let state = states.get(id);
        if (!state)
            states.set(id, (state = serverFamilyState(id, deps)));
        const known = await state;
        if (known === 'active' || known === 'unknown')
            return id;
    }
    return undefined;
}
/** Issues this machine's hook family through the CLI sign-in and its install session. */
async function issueHookFamily(deps, credentials, journal) {
    let bearer = await deps.getCliBearer?.();
    if (!bearer)
        throw new Error('hook_credential_authorization_required');
    const issue = () => (deps.credentialFetch ?? fetch)(`${apiOrigin()}/api/v1/component-credentials`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${bearer}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({ component_kind: 'hook' }),
        signal: AbortSignal.timeout(10_000),
    });
    let response = await issue();
    const body = response.status === 403
        ? (await response.json().catch(() => ({})))
        : undefined;
    if (body?.error === 'install_session_required') {
        const installation = await readInstallation(deps.stateDir);
        if (!installation)
            throw new Error('hook_credential_authorization_required');
        try {
            bearer = await ensureInstallSession({
                stateDir: deps.stateDir,
                bearer,
                deviceInstallationId: installation,
                credentials,
                fetch: deps.credentialFetch,
                print: deps.instruction,
                noBrowser: deps.noBrowser,
                ...(deps.authorizeInstallSession ? { authorize: deps.authorizeInstallSession } : {}),
            });
        }
        catch (error) {
            throw new Error('hook_credential_authorization_required', { cause: error });
        }
        response = await issue();
    }
    if (!response.ok)
        throw new Error('hook_credential_authorization_required');
    const family = (await response.json());
    if (!/^[A-Za-z0-9_-]+$/.test(family.id))
        throw new Error('invalid_credential_family');
    // Journal only the reference, before storing any credential value.
    journal.data.credentials.push({ reference: family.id, kind: 'component' });
    await journal.save();
    await credentials.putFamily('hook', family);
    return family.id;
}
async function codexHooksDisabled(changes) {
    const config = changes.find((change) => change.path.endsWith('config.toml'));
    const raw = config ? (await bytesAt(config.path))?.toString() : undefined;
    if (!raw)
        return false;
    // Codex still accepts the legacy alias. Inspect the original TOML before
    // the installer canonicalizes the key, including quoted table/key names.
    const features = parseToml(raw).features;
    if (!features || typeof features !== 'object' || Array.isArray(features))
        return false;
    return (('hooks' in features && features.hooks === false) ||
        ('codex_hooks' in features && features.codex_hooks === false));
}
async function removeUnusedRuntimePointers(journal, store, stateDir, hosts) {
    const owned = await readOwnership(stateDir);
    for (const host of new Set(hosts)) {
        if (owned.targets.some((target) => target.host === host))
            continue;
        const pointer = store.pointerPath(host);
        if (!(await bytesAt(pointer)))
            continue;
        const target = await journal.plan(pointer, null, {
            kind: 'runtime',
            host,
            group: `uninstall-runtime:${host}`,
        });
        await journal.stage(target);
        await journal.commit(target);
    }
}
const protectInstall = (deps, work) => async (journal) => {
    try {
        return await work(journal);
    }
    catch (error) {
        if (!deps.afterHosts)
            throw error;
        journal.data.phase = 'rolling_back';
        journal.data.reports.push(error instanceof Error ? error.message : 'install_failed');
        await journal.save();
        if (deps.rollbackInstall)
            await deps.rollbackInstall(journal);
        else
            journal.data.phase = (await journal.restoreFiles()) ? 'rolled_back' : 'rolling_back';
        journal.data.state = 'FAILED';
        await journal.save();
        return {
            results: (journal.data.hostRuns ?? []).map((run) => ({
                target: run.id,
                elapsedMs: run.elapsedMs ?? 0,
                status: 'FAILED',
                reason: 'installation_rolled_back',
            })),
            reports: journal.data.reports,
            journal: journal.data,
        };
    }
};
/** All selected targets share the ownership lease; a failed target restores only its group. */
export async function runHosts(command, selections, deps, allowMigration = false) {
    if (command === 'install')
        selections = selections.map((selection) => ({ ...selection, scope: 'user' }));
    const pending = (await interrupted(deps.stateDir))[0];
    if (pending && !pending.data.hostRequest)
        throw new Error('resolve_interrupted_install_first');
    const outcome = await withInstall(deps.stateDir, {
        account: deps.account,
        ...(deps.afterHosts ? { joined: true } : {}),
        hosts: selections.map((s) => s.host),
        components: [...new Set(selections.map((s) => s.component ?? 'hooks'))],
        scopes: {},
        roots: [],
        credentials: [],
        hostRuns: [],
        hostRequest: { command, selections, allowMigration },
        ...deps.installPlan,
    }, pending, protectInstall(deps, async (journal) => {
        const results = [];
        const completionChecks = [];
        const store = new RuntimeStore(deps.stateDir);
        journal.data.hostRuns ??= [];
        if (pending?.data.joined) {
            const request = pending.data.hostRequest;
            if (!request || !deps.afterHosts || !deps.rollbackInstall)
                throw new Error('resolve_interrupted_install_first');
            if ((await deps.recovery?.(journal)) !== 'resume') {
                await deps.rollbackInstall(journal);
                return { results, reports: journal.data.reports, journal: journal.data };
            }
            const completed = journal.data.hostRuns.filter((run) => (run.status === 'complete' || run.status === 'verified') &&
                !journal.data.targets.some((target) => target.group === run.id && target.status === 'restored'));
            for (const run of journal.data.hostRuns.filter((r) => r.status !== 'rolled_back' && !completed.includes(r))) {
                await rollbackHost(deps.stateDir, journal, run.id);
                const restoredGroup = `restored:${journal.data.hostRuns.length}:${run.id}`;
                for (const target of journal.data.targets)
                    if (target.group === run.id)
                        target.group = restoredGroup;
                run.id = restoredGroup;
                run.status = 'rolled_back';
            }
            for (const run of completed) {
                if (run.status === 'verified') {
                    await saveOwnership(deps.stateDir, journal, run);
                    run.status = 'complete';
                }
                // Hooks and the MCP entry are cheap to write again, and the earlier
                // run's result may be stale, so Resume re-applies them rather than
                // trusting it. Their journal targets stay for a full rollback.
                for (const target of journal.data.targets)
                    if (target.group === run.id)
                        target.group = `superseded:${target.id}:${run.id}`;
            }
            journal.data.hostRuns = journal.data.hostRuns.filter((run) => !completed.includes(run));
            selections = request.selections;
        }
        else if (pending) {
            const request = pending.data.hostRequest;
            if (!request)
                throw new Error('host_request_missing');
            const retry = request.selections.filter((_, index) => !['complete', 'verified'].includes(journal.data.hostRuns?.[index]?.status ?? 'pending'));
            // An interrupted verified target can finish ownership publication without redoing native actions.
            for (const run of journal.data.hostRuns) {
                if (run.status === 'pending') {
                    await rollbackHost(deps.stateDir, journal, run.id);
                    run.status = 'rolled_back';
                    run.reason = 'interrupted_target_restored';
                }
                else if (run.status === 'verified') {
                    await saveOwnership(deps.stateDir, journal, run);
                    run.status = 'complete';
                }
                if (run.status === 'complete')
                    results.push({
                        target: run.id,
                        elapsedMs: run.elapsedMs ?? 0,
                        status: run.reason === 'codex_trust_pending' ? 'ACTION_REQUIRED' : 'READY',
                        reason: run.reason ?? 'declaration installed',
                    });
            }
            if (request.command === 'uninstall')
                await removeUnusedRuntimePointers(journal, new RuntimeStore(deps.stateDir), deps.stateDir, request.selections.map((selection) => selection.host));
            journal.data.phase = 'complete';
            await journal.event('complete');
            return {
                results,
                reports: journal.data.reports,
                journal: journal.data,
                recovery: { ...request, selections: retry },
            };
        }
        // Each recorded hook family is asked about once per run.
        const familyStates = new Map();
        for (const selection of selections) {
            const now = deps.now ?? Date.now;
            const startedAt = now();
            const record = await readOwnership(deps.stateDir);
            let old = record.targets.find((t) => t.host === selection.host &&
                t.component === (selection.component ?? 'hooks') &&
                t.scope === selection.scope &&
                (selection.profilePath
                    ? t.profilePath === selection.profilePath
                    : t.home === selection.home &&
                        (selection.scope === 'user' || t.projectRoot === selection.projectRoot)));
            const run = {
                id: old?.id ?? identity(selection),
                host: selection.host,
                status: 'pending',
            };
            journal.data.hostRuns.push(run);
            await journal.save();
            let freshRuntimeVersion;
            let hookCredentialRefused = false;
            let codexCommandMigration = false;
            let runtimeChanged = false;
            try {
                const pointer = store.pointerPath(selection.host);
                const beforePointer = await bytesAt(pointer);
                if (beforePointer)
                    await store.verifyRuntime(selection.host);
                let runtime;
                if (command === 'update' || command === 'install') {
                    const source = await (deps.source ?? hostSource)(selection.host);
                    const previous = beforePointer
                        ? JSON.parse(beforePointer.toString())
                        : undefined;
                    runtimeChanged = previous?.current.version !== source.manifest.version;
                    const proposed = previous?.current.version === source.manifest.version
                        ? beforePointer
                        : Buffer.from(JSON.stringify({
                            current: {
                                version: source.manifest.version,
                                manifestSha256: hash(JSON.stringify(source.manifest)),
                            },
                            previous: previous?.current,
                        }));
                    const runtimeTarget = await journal.plan(pointer, proposed, {
                        kind: 'runtime',
                        host: selection.host,
                        group: run.id,
                    });
                    await journal.stage(runtimeTarget);
                    // Store verifies before publishing current; journal has captured its prior value first.
                    runtime = await store.installRuntime(selection.host, source.manifest.version, source);
                    if (!beforePointer)
                        freshRuntimeVersion = runtime.reference.version;
                    await journal.commit(runtimeTarget);
                }
                else
                    runtime = await store.verifyRuntime(selection.host);
                const target = targetFor(selection, runtime, store, old);
                if (target.component === 'mcp' && target.scope === 'user') {
                    target.installationId = await readInstallation(deps.stateDir);
                    if (command !== 'uninstall' && !target.installationId)
                        throw new Error('installation_required');
                }
                const module = await packageImport(deps.imports, selection.host)(runtime);
                const adapter = module.createHostAdapter({
                    target,
                    env: environment(selection, deps.env, !!selection.profilePath && !!old),
                    version: runtime.manifest.version,
                    artifactDigest: runtime.reference.manifestSha256,
                });
                if (adapter.name !== selection.host)
                    throw new Error('adapter_identity_mismatch');
                if (!adapter.capabilities().components.includes(target.component))
                    throw new Error('unsupported_component');
                if (!adapter.capabilities().scopes.includes(selection.scope))
                    throw new Error('unsupported_scope');
                const beforeInspection = await adapter.inspect(target);
                const otherScopes = command === 'install' ? (beforeInspection.otherScopes ?? []) : [];
                if (otherScopes.length &&
                    !allowMigration &&
                    !(await deps.migrate?.(selection.host, selection.scope)))
                    throw new Error('integration_scope_required');
                if (target.component === 'hooks') {
                    const credentials = createCliCredentials({ stateDir: deps.stateDir });
                    const recorded = record.targets
                        .filter((candidate) => candidate.component === 'hooks' && launchHosts.includes(candidate.host))
                        .map((candidate) => candidate.credentialFamily);
                    // The last recorded family first, as before; the others only when it is not live.
                    const candidates = [
                        ...new Set([recorded.at(-1), ...recorded.slice(0, -1).reverse(), old?.credentialFamily].filter((id) => !!id)),
                    ];
                    target.credentialFamily = candidates[0] ?? '';
                    // A family the server revoked, or that this machine no longer holds, is replaced
                    // (2026-11-15: a revoked family stayed recorded and every hook was refused for a
                    // day). update replaces only a recorded family; it never adds one where none was.
                    const live = command === 'uninstall'
                        ? target.credentialFamily
                        : await liveHookFamily(candidates, credentials, deps, familyStates);
                    const replace = command !== 'uninstall' && !live && (command !== 'update' || candidates.length > 0);
                    if (live)
                        target.credentialFamily = live;
                    if (replace) {
                        try {
                            target.credentialFamily = await issueHookFamily(deps, credentials, journal);
                            if (candidates.length)
                                journal.data.reports.push(`${selection.host}: the hooks' sign-in was no longer valid; issued a new one.`);
                        }
                        catch (error) {
                            // update keeps the rest of its work: the hooks are already refused, and saying
                            // so (below) is all it can do without a person.
                            if (command !== 'update')
                                throw error;
                            hookCredentialRefused = true;
                        }
                    }
                    if (target.credentialFamily && command !== 'uninstall') {
                        const reference = await journal.plan(join(deps.stateDir, 'hook-families', `${hash(run.id)}.json`), Buffer.from(JSON.stringify({ credentialFamily: target.credentialFamily })), { kind: 'credential-reference', host: run.host, group: run.id });
                        await journal.stage(reference);
                        await journal.commit(reference);
                    }
                }
                const changes = [];
                let ownedChanges = changes;
                let profilePath;
                if (command === 'uninstall') {
                    target.originalFiles = {};
                    for (const file of old?.files ?? []) {
                        if (!file.original)
                            continue;
                        const bytes = await bytesAt(file.original.backup);
                        if (digest(bytes) !== file.original.hash)
                            throw new Error('host_backup_invalid');
                        target.originalFiles[file.path] = bytes;
                    }
                    await adapter.uninstall({
                        stage: async (c) => {
                            changes.push(c);
                        },
                    }, target);
                }
                else {
                    const plan = await adapter.plan(target);
                    if (plan.version !== runtime.manifest.version ||
                        plan.artifactDigest !== runtime.reference.manifestSha256)
                        throw new Error('adapter_provenance_mismatch');
                    const hooksFile = plan.changes.at(-1);
                    profilePath = hooksFile?.path;
                    if (selection.host === 'codex' && target.component === 'hooks' && hooksFile)
                        codexCommandMigration =
                            LEGACY_CODEX_COMMAND.test((await bytesAt(hooksFile.path))?.toString() ?? '') &&
                                !LEGACY_CODEX_COMMAND.test(hooksFile.content.toString());
                    if (command === 'repair' &&
                        selection.host === 'codex' &&
                        target.component === 'hooks' &&
                        !deps.apply &&
                        (await codexHooksDisabled(plan.changes)))
                        throw new Error('codex_hooks_policy_disabled');
                    if (command === 'install' &&
                        selection.scope === 'project' &&
                        !old &&
                        beforeInspection.declarationPresent) {
                        const declaration = plan.changes.at(-1);
                        const existing = declaration ? await bytesAt(declaration.path) : null;
                        if (!declaration || !existing || hash(existing) !== hash(declaration.content))
                            throw new Error('project_shared_declaration_conflict');
                        changes.push(...plan.changes.slice(0, -1));
                        ownedChanges = [...changes, { path: declaration.path, content: existing }];
                    }
                    else
                        changes.push(...plan.changes);
                }
                if (command !== 'uninstall') {
                    profilePath ??= changes.at(-1)?.path;
                    if (!profilePath)
                        throw new Error('adapter_empty_plan');
                    selection.profilePath = resolve(profilePath);
                    old = record.targets.find((t) => t.host === selection.host &&
                        t.component === (selection.component ?? 'hooks') &&
                        t.scope === selection.scope &&
                        t.profilePath === selection.profilePath);
                    const id = old?.id ?? identity(selection);
                    for (const entry of journal.data.targets)
                        if (entry.group === run.id)
                            entry.group = id;
                    run.id = id;
                    // Persist the concrete profile for recovery, even if the environment changes later.
                    await journal.save();
                }
                await stage(journal, run, changes, runtime);
                await journal.event('apply', run.id);
                await apply(journal, run, changes);
                await journal.event('host_intent', run.id);
                let inspection;
                if (command === 'uninstall') {
                    if ((await adapter.verify(target)).declarationPresent)
                        throw new Error('uninstall_verification_failed');
                }
                else {
                    inspection = await adapter.verify(target);
                    if (inspection.trustDeclined)
                        throw new Error('codex_trust_declined');
                    if (!inspection.declarationPresent)
                        throw new Error({
                            hooks: 'hooks_missing',
                            mcp: 'mcp_declaration_missing',
                            companion: 'companion_missing',
                        }[target.component]);
                    run.reason = inspection.trustPending
                        ? 'codex_trust_pending'
                        : {
                            hooks: 'hooks installed',
                            mcp: 'MCP entry declared',
                            companion: 'Companion installed',
                        }[target.component];
                    if (inspection.trustPending) {
                        if (codexCommandMigration)
                            journal.data.reports.push(`codex: ${CODEX_TRUST_MIGRATION}`);
                        journal.data.reports.push(`codex: ${codexTrustAction(inspection.resolvedPath)}`);
                    }
                }
                await journal.event('host_observed', run.id);
                // Keep the old scope until the requested scope has passed its native probe.
                const migrated = inspection?.declarationPresent ? otherScopes : [];
                for (const other of migrated) {
                    const removals = [];
                    const otherOwned = record.targets.find((candidate) => candidate.host === selection.host &&
                        candidate.component === target.component &&
                        candidate.scope === other.scope &&
                        candidate.profilePath === other.path);
                    await adapter.uninstall({
                        stage: async (c) => {
                            removals.push(c);
                        },
                    }, {
                        ...target,
                        scope: other.scope,
                        scopeMigration: true,
                        createdFiles: otherOwned?.files
                            .filter((file) => file.created)
                            .map((file) => file.path),
                    });
                    await stage(journal, run, removals, runtime);
                    await apply(journal, run, removals);
                    if ((await adapter.verify({ ...target, scope: other.scope })).declarationPresent)
                        throw new Error('scope_removal_failed');
                }
                run.remove = record.targets
                    .filter((t) => t.host === selection.host &&
                    t.component === (selection.component ?? 'hooks') &&
                    migrated.some((s) => s.path === t.profilePath))
                    .map((t) => t.id);
                if (command !== 'uninstall') {
                    const profilePath = old?.profilePath ?? ownedChanges.at(-1)?.path;
                    if (!profilePath)
                        throw new Error('adapter_empty_plan');
                    const candidate = {
                        ...selection,
                        id: run.id,
                        component: target.component,
                        credentialFamily: target.credentialFamily,
                        profilePath,
                        version: runtime.manifest.version,
                        artifactDigest: runtime.reference.manifestSha256,
                        runtimePointer: pointer,
                        files: ownedChanges.map((c) => {
                            const prior = old?.files.find((file) => file.path === c.path);
                            const planned = journal.data.targets.find((entry) => entry.group === run.id && entry.path === c.path);
                            return {
                                path: c.path,
                                hash: hash(c.content),
                                original: prior?.original ??
                                    record.targets
                                        .flatMap((entry) => entry.files)
                                        .find((file) => file.path === c.path && file.original)?.original ??
                                    (planned ? { backup: planned.backup, hash: planned.beforeHash } : undefined),
                                ...(prior?.created || planned?.beforeHash === null ? { created: true } : {}),
                            };
                        }),
                        ...(old
                            ? {
                                previous: {
                                    version: old.version,
                                    artifactDigest: old.artifactDigest,
                                    files: old.files,
                                    runtimePointer: old.runtimePointer,
                                },
                            }
                            : {}),
                    };
                    delete candidate.grant;
                    run.candidate = candidate;
                }
                run.reason ??= 'uninstalled';
                run.elapsedMs = Math.max(0, now() - startedAt);
                run.status = 'verified';
                await journal.save();
                await saveOwnership(deps.stateDir, journal, run);
                run.status = 'complete';
                await journal.event('local_commit', run.id);
                if (command === 'update' && runtimeChanged)
                    journal.data.reports.push(`${selection.host}: shared runtime updated for all scopes to ${runtime.manifest.version}.`);
                const result = {
                    target: run.id,
                    elapsedMs: run.elapsedMs ?? 0,
                    status: inspection?.trustPending ? 'ACTION_REQUIRED' : 'READY',
                    reason: run.reason,
                    ...((inspection?.grant ?? beforeInspection.grant) ? { signedIn: true } : {}),
                    ...(actionFor(run.reason, selection, inspection?.resolvedPath)
                        ? {
                            action: actionFor(run.reason, selection, inspection?.resolvedPath),
                        }
                        : {}),
                };
                if (hookCredentialRefused) {
                    result.status = 'ACTION_REQUIRED';
                    result.reason = 'hook_credential_refused';
                    result.action = actionFor(result.reason, selection);
                    journal.data.reports.push(`${selection.host}: ${HOOK_CREDENTIAL_NEEDS_PERSON}`);
                }
                results.push(result);
                if (command === 'install' && deps.afterHosts && inspection?.trustPending)
                    completionChecks.push(async () => {
                        const reread = await adapter.verify(target);
                        if (reread.trustDeclined) {
                            result.status = 'ACTION_REQUIRED';
                            result.reason = 'codex_trust_declined';
                            result.action = actionFor(result.reason, selection, reread.resolvedPath);
                            return;
                        }
                        if (reread.trustPending)
                            return;
                        if (target.component === 'hooks') {
                            result.status = reread.declarationPresent ? 'READY' : 'ACTION_REQUIRED';
                            result.reason = reread.declarationPresent ? 'hooks installed' : 'hooks_missing';
                            if (reread.declarationPresent)
                                delete result.action;
                            else
                                result.action = `mnemonik repair --host ${selection.host} --component hooks`;
                            for (const report of [
                                `codex: ${CODEX_TRUST_MIGRATION}`,
                                `codex: ${codexTrustAction(reread.resolvedPath)}`,
                            ]) {
                                const index = journal.data.reports.indexOf(report);
                                if (index >= 0)
                                    journal.data.reports.splice(index, 1);
                            }
                        }
                    });
            }
            catch (error) {
                if (deps.fault || (deps.afterHosts && error.code))
                    throw error;
                // A verified target's ownership publication is recoverable; never undo it after publication.
                if (run.status === 'verified' || run.status === 'complete')
                    throw error;
                await rollbackHost(deps.stateDir, journal, run.id);
                if (freshRuntimeVersion)
                    await rm(join(dirname(store.pointerPath(selection.host)), freshRuntimeVersion), {
                        recursive: true,
                        force: true,
                    });
                run.status = 'rolled_back';
                run.reason = error instanceof Error ? error.message : 'host_failed';
                const detail = error instanceof Error && error.cause instanceof Error
                    ? error.cause.message
                    : undefined;
                results.push({
                    target: run.id,
                    elapsedMs: run.elapsedMs ?? 0,
                    status: 'ACTION_REQUIRED',
                    reason: run.reason,
                    ...(detail ? { detail } : {}),
                    ...(actionFor(run.reason, selection)
                        ? { action: actionFor(run.reason, selection) }
                        : {}),
                });
                await journal.save();
            }
            finally {
                const result = results.at(-1);
                if (result?.target === run.id) {
                    run.elapsedMs = result.elapsedMs = Math.max(0, now() - startedAt);
                    await journal.save();
                }
            }
        }
        if (command === 'uninstall')
            await removeUnusedRuntimePointers(journal, store, deps.stateDir, selections.map((selection) => selection.host));
        journal.data.phase = 'complete';
        journal.data.state = results.some((r) => r.status === 'ACTION_REQUIRED')
            ? 'ACTION_REQUIRED'
            : results.every((r) => r.status === 'READY')
                ? 'READY'
                : 'LIMITED';
        if (deps.afterHosts) {
            journal.data.phase = 'review';
            await deps.afterHosts(journal, results, async () => {
                for (const check of completionChecks.splice(0))
                    await check();
                journal.data.state = results.some((r) => r.status === 'ACTION_REQUIRED')
                    ? 'ACTION_REQUIRED'
                    : results.every((r) => r.status === 'READY')
                        ? 'READY'
                        : 'LIMITED';
            });
            journal.data.phase = 'complete';
        }
        await journal.event('complete');
        return { results, reports: journal.data.reports, journal: journal.data };
    }), deps.fault);
    if (outcome.recovery?.selections.length) {
        const recovered = await runHosts(outcome.recovery.command, outcome.recovery.selections, deps, outcome.recovery.allowMigration);
        return {
            ...recovered,
            results: [...outcome.results, ...recovered.results],
            reports: [...outcome.reports, ...recovered.reports],
        };
    }
    return { results: outcome.results, reports: outcome.reports, journal: outcome.journal };
}
export async function selectOwned(state, host, scope, component) {
    const selected = (await readOwnership(state)).targets.filter((t) => (!host || t.host === host) &&
        (!scope || t.scope === scope) &&
        (!component || t.component === component));
    const ambiguous = selected.filter((t) => selected.some((other) => other.id !== t.id &&
        other.host === t.host &&
        other.scope === t.scope &&
        other.component === t.component));
    return { selected, ambiguous: ambiguous.map((t) => t.profilePath) };
}
export async function codexTrustConditions(deps) {
    const store = new RuntimeStore(deps.stateDir);
    for (const owned of (await readOwnership(deps.stateDir)).targets) {
        if (owned.host !== 'codex' || owned.component !== 'hooks')
            continue;
        try {
            const runtime = await store.verifyRuntime('codex');
            const target = targetFor(owned, runtime, store);
            const adapter = (await packageImport(deps.imports, 'codex')(runtime)).createHostAdapter({
                target,
                env: environment(owned, deps.env),
            });
            const inspection = await adapter.inspect(target);
            if (inspection.trustPending)
                return [
                    {
                        kind: 'host_trust_pending',
                        component: 'codex',
                        reason: 'codex_trust_pending',
                        action: codexTrustAction(inspection.resolvedPath),
                    },
                ];
        }
        catch {
            /* Existing hook_not_verified status covers an unavailable runtime or adapter. */
        }
    }
    return [];
}
export async function hookStatusConditions(deps, hosts) {
    const owned = (await readOwnership(deps.stateDir)).targets;
    const store = new RuntimeStore(deps.stateDir);
    const credentials = createCliCredentials({ stateDir: deps.stateDir });
    const conditions = [];
    for (const host of hosts) {
        const record = owned.find((target) => target.host === host && target.component === 'hooks');
        if (!record) {
            conditions.push({
                kind: 'hook_not_verified',
                component: host,
                reason: `${host} hooks are not installed.`,
                action: `run mnemonik status after the ${host} hook starts`,
            });
            continue;
        }
        let inspection;
        try {
            const runtime = await store.verifyRuntime(host);
            const target = targetFor(record, runtime, store);
            target.credentialFamily = record.credentialFamily ?? '';
            const adapter = (await packageImport(deps.imports, host)(runtime)).createHostAdapter({
                target,
                env: environment(record, deps.env),
            });
            inspection = await adapter.verify(target);
        }
        catch {
            conditions.push({
                kind: 'hook_not_verified',
                component: host,
                reason: `${host} hook configuration could not be inspected.`,
                action: `run mnemonik status after the ${host} hook starts`,
            });
            continue;
        }
        if (inspection.trustPending) {
            conditions.push({
                kind: 'host_trust_pending',
                component: 'codex',
                reason: 'codex_trust_pending',
                action: codexTrustAction(inspection.resolvedPath),
            });
            continue;
        }
        // The hooks' own authorization: stored here, and still inside its refresh window.
        const family = record.credentialFamily
            ? await credentials.readFamily(record.credentialFamily).catch(() => null)
            : null;
        const refused = record.credentialFamily && family
            ? await credentials.readRefusal(record.credentialFamily).catch(() => null)
            : null;
        const missing = !inspection.declarationPresent
            ? `${host} hook declaration is missing.`
            : !family || !(Date.parse(family.refreshExpiresAt) > Date.now())
                ? `${host} hook sign-in is missing or revoked.`
                : refused
                    ? `${host} hook sign-in was refused by Mnemonik, so the hooks are not working.`
                    : undefined;
        if (missing)
            conditions.push({
                kind: 'hooks_missing',
                component: host,
                reason: missing,
                action: `mnemonik repair --host ${host} --component hooks`,
            });
    }
    return conditions;
}
export async function revokeHostGrants(host, deps, grantId) {
    if (!deps.grants)
        throw new Error('host_grant_unverified');
    const status = await deps.grants.list();
    if (status.account !== deps.account)
        throw new Error('host_account_mismatch');
    const { grantHost } = await import('../auth/status.js');
    const grants = status.grants.filter((g) => (!grantId || g.id === grantId) && grantHost(g) === host && g.resource === `${apiOrigin()}/mcp`);
    for (const grant of grants)
        await deps.grants.revoke(grant.id);
    return grants.map((g) => g.id);
}
/** Local logout is secondary to server revocation and never reads host token storage. */
export async function logoutHost(host, deps) {
    const ids = await revokeHostGrants(host, deps);
    const store = new RuntimeStore(deps.stateDir);
    for (const owned of (await readOwnership(deps.stateDir)).targets.filter((t) => t.host === host && t.component === 'mcp')) {
        try {
            const runtime = await store.verifyRuntime(host);
            const adapter = (await packageImport(deps.imports, host)(runtime)).createHostAdapter({
                target: targetFor(owned, runtime, store),
                env: environment(owned, deps.env),
            });
            if (!owned.grant || !adapter.revoke || !(await adapter.revoke(owned.grant)))
                deps.instruction?.(adapter.revokeAction);
        }
        catch {
            deps.instruction?.(`${host}: grant revoked; local OAuth credentials could not be cleared.`);
        }
    }
    return ids;
}
/** Resume one concrete profile under the ownership lease, with no config/runtime plan or stage. */
export async function connectHost(selection, deps) {
    const now = deps.now ?? Date.now;
    const startedAt = now();
    const current = (await readOwnership(deps.stateDir)).targets.find((t) => t.id === selection.id);
    if (!current || current.component !== 'mcp')
        throw new Error('no_recorded_targets');
    const store = new RuntimeStore(deps.stateDir);
    const runtime = await store.verifyRuntime(current.host);
    const target = targetFor(current, runtime, store);
    const adapter = (await packageImport(deps.imports, current.host)(runtime)).createHostAdapter({
        target,
        env: environment(current, deps.env),
    });
    // Keep native login behind this single boundary; a later SSH relay can replace the invocation.
    const instruction = await adapter.launch();
    if (instruction)
        deps.instruction?.(instruction);
    return {
        target: current.id,
        elapsedMs: Math.max(0, now() - startedAt),
        status: 'READY',
        reason: 'native_login',
    };
}
//# sourceMappingURL=hosts.js.map