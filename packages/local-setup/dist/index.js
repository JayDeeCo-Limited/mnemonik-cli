import { randomUUID } from 'node:crypto';
import { realpath, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { actionRequired, } from './contracts.js';
import { atomicWrite, hash, readBytes, recordPath, syncDirectory, withLock, } from './storage.js';
export * from './contracts.js';
export * from './windowsPath.js';
export * from './automaticUpdate.js';
export { stateDirectory, recordPath, protectStateFile, windowsCurrentUserAcl, windowsCurrentAccount, verifyWindowsCurrentUserOnly, atomicWrite, withLock, } from './storage.js';
const MAX_ORIGINAL_BYTES = 64 * 1024;
const validDisplayName = (value) => typeof value === 'string' && value.length <= 200 && !/[\p{C}\p{Zl}\p{Zp}@]/u.test(value);
const digest = (bytes) => (bytes === null ? null : hash(bytes));
const accessResponseHash = (response) => hash(JSON.stringify({
    status: response.status,
    state: response.state,
    allowedActions: [...response.allowedActions].sort(),
    candidates: response.candidates,
}));
/**
 * Nothing was reserved, staged or written for this record: at most a question
 * is waiting. Such a record answers to its context and is replaced, never defended.
 */
const pristine = (record, diskHash) => !record.remote &&
    !record.staged &&
    !record.steps.remote.started &&
    !record.steps.identity.started &&
    !record.steps.rollback.started &&
    diskHash === record.before.hash;
const step = (beforeHash) => ({
    complete: false,
    beforeHash,
    afterHash: null,
});
const recordedCandidate = (remote, root, state) => ({
    status: 'project_setup_required',
    state,
    allowedActions: ['link', 'cancel'],
    candidates: [
        {
            projectId: remote.projectId,
            displayName: remote.displayName ?? basename(root),
        },
    ],
});
export function createProjectSetupExecutor(deps) {
    async function execute(options, mode, review) {
        const previewOnly = typeof review === 'function';
        const approved = previewOnly ? undefined : review;
        let resolution = await deps.resolver.resolveProjectIdentity(options.cwd, options);
        if (resolution.kind !== 'ok' && resolution.kind !== 'absent')
            return actionRequired(resolution.kind);
        const root = await realpath(resolution.root);
        const path = recordPath(root, deps.stateDir);
        const waitMs = deps.waitMs ?? 60_000;
        const attempt = await withLock(path, waitMs, async (assertOwned) => {
            // The lock was acquired after resolving. Detect a changed identity/root before using it.
            const fresh = await deps.resolver.resolveProjectIdentity(options.cwd, options);
            if (fresh.kind !== 'ok' && fresh.kind !== 'absent')
                return actionRequired(fresh.kind);
            if ((await realpath(fresh.root)) !== root)
                return actionRequired('identity_changed');
            resolution = fresh;
            const file = join(root, '.mnemonik.json');
            const bytes = await readBytes(file);
            const diskHash = digest(bytes);
            if (approved && (approved.root !== root || approved.diskHash !== diskHash))
                return actionRequired('setup_plan_changed');
            const saved = await readBytes(path);
            const freshRecord = () => ({
                schemaVersion: 1,
                operationId: randomUUID(),
                root,
                scopeKey: hash(deps.scopeKey),
                owner: options.owner,
                ...(options.intent ? { intent: options.intent } : {}),
                before: {
                    base64: bytes && bytes.length <= MAX_ORIGINAL_BYTES ? bytes.toString('base64') : null,
                    hash: diskHash,
                },
                steps: { remote: step(diskHash), identity: step(diskHash), rollback: step(diskHash) },
            });
            let record;
            let recordIsNew = !saved;
            if (saved) {
                try {
                    record = JSON.parse(saved.toString());
                }
                catch {
                    return actionRequired('record_invalid');
                }
                if (!record ||
                    record.schemaVersion !== 1 ||
                    record.root !== root ||
                    !record.operationId ||
                    !record.before ||
                    (record.before.base64 !== null && typeof record.before.base64 !== 'string') ||
                    (record.staged && typeof record.staged.content !== 'string') ||
                    !record.steps?.identity ||
                    !record.steps?.remote ||
                    !record.steps?.rollback ||
                    (record.ignored !== undefined &&
                        (!record.ignored ||
                            typeof record.ignored !== 'object' ||
                            (record.ignored.identityHash !== null &&
                                typeof record.ignored.identityHash !== 'string') ||
                            typeof record.ignored.responseHash !== 'string')) ||
                    (record.intent !== undefined &&
                        (record.intent.action !== 'link' ||
                            typeof record.intent.projectId !== 'string' ||
                            (record.intent.replace !== undefined && record.intent.replace !== true))))
                    return actionRequired('record_invalid');
                if ((record.before.base64 !== null &&
                    record.before.hash !== hash(Buffer.from(record.before.base64, 'base64'))) ||
                    (record.before.base64 !== null &&
                        Buffer.from(record.before.base64, 'base64').length > MAX_ORIGINAL_BYTES) ||
                    (record.staged && hash(record.staged.content) !== record.staged.hash) ||
                    (record.remote && hash(JSON.stringify(record.remote)) !== record.steps.remote.afterHash))
                    return actionRequired('record_invalid');
                // A new install of a completed identity is a new local operation, whoever
                // signed in for the earlier one. Preserve today's bytes for rollback and
                // recheck access/evidence on the server. An undone setup is finished too:
                // setting the folder up again starts over.
                if (mode === 'stage' &&
                    ((record.steps.identity.complete &&
                        !record.steps.rollback.started &&
                        resolution.kind === 'ok' &&
                        resolution.identity.projectId === record.remote?.projectId &&
                        (!options.intent ||
                            options.intent.projectId === record.remote.projectId ||
                            options.intent.replace)) ||
                        (record.steps.rollback.complete && diskHash === record.before.hash))) {
                    record = freshRecord();
                    recordIsNew = true;
                }
                // A finished operation on the project this folder already names is not a
                // changed context: a later command may ask for the same folder without
                // repeating how it was connected.
                const settled = record.steps.identity.complete &&
                    !record.steps.rollback.started &&
                    resolution.kind === 'ok' &&
                    resolution.identity.projectId === record.remote?.projectId &&
                    (!options.intent || options.intent.projectId === record.remote?.projectId);
                if (record.scopeKey !== hash(deps.scopeKey) ||
                    (options.owner !== undefined &&
                        JSON.stringify(record.owner) !== JSON.stringify(options.owner)) ||
                    (!settled && JSON.stringify(record.intent) !== JSON.stringify(options.intent))) {
                    if (pristine(record, diskHash)) {
                        record = freshRecord();
                        recordIsNew = true;
                    }
                    else {
                        if (record.ignored && !previewOnly) {
                            delete record.ignored;
                            await atomicWrite(path, Buffer.from(JSON.stringify(record, null, 2) + '\n'), undefined, assertOwned);
                        }
                        return actionRequired('operation_context_changed');
                    }
                }
            }
            else {
                if (mode === 'apply' || mode === 'rollback')
                    return actionRequired('record_missing');
                record = freshRecord();
            }
            if (options.intent &&
                resolution.kind === 'ok' &&
                resolution.identity.projectId !== options.intent.projectId &&
                !options.intent.replace)
                return {
                    status: 'ACTION_REQUIRED',
                    state: 'identity_exists',
                    allowedActions: ['replace', 'cancel'],
                };
            let permissionStatus = 'private';
            const save = async () => {
                // A suggestion must never take over an interrupted install or leave
                // a new operation behind when the person declines or closes the CLI.
                if (previewOnly)
                    return;
                permissionStatus = await atomicWrite(path, Buffer.from(JSON.stringify(record, null, 2) + '\n'), undefined, assertOwned);
            };
            const result = (status) => ({
                status,
                operationId: record.operationId,
                root,
                permissionStatus,
                projectId: record.remote?.projectId,
                ...(status === 'rolled_back' ? { retainedRemoteUUID: record.remote?.projectId } : {}),
            });
            const clearIgnore = async () => {
                if (!record.ignored)
                    return;
                delete record.ignored;
                await save();
            };
            const handleAccessResponse = async (response) => {
                const responseHash = accessResponseHash(response);
                if (options.ignore && response.allowedActions.includes('ignore')) {
                    record.ignored = { identityHash: diskHash, responseHash };
                    await save();
                    return result('ignored');
                }
                if (!record.ignored)
                    return response;
                if (!options.clearIgnore &&
                    record.ignored.identityHash === diskHash &&
                    record.ignored.responseHash === responseHash)
                    return result('ignored');
                await clearIgnore();
                return response;
            };
            if ((bytes && bytes.length > MAX_ORIGINAL_BYTES) ||
                (record.before.base64 === null && record.before.hash !== null)) {
                if (recordIsNew)
                    await save();
                return actionRequired('identity_too_large');
            }
            if (record.ignored && record.ignored.identityHash !== diskHash) {
                await clearIgnore();
                return actionRequired('identity_changed');
            }
            if (diskHash !== record.before.hash && diskHash !== record.staged?.hash)
                return actionRequired('identity_changed');
            if (mode === 'rollback') {
                // Durable undo intent precedes a write or removal, including crash recovery of undo.
                record.steps.rollback.started = true;
                record.steps.rollback.beforeHash = record.staged?.hash ?? record.before.hash;
                record.steps.rollback.afterHash = record.before.hash;
                await save();
                if (diskHash !== record.before.hash) {
                    if (record.before.base64 === null) {
                        await assertOwned();
                        await unlink(file);
                        await syncDirectory(dirname(file));
                    }
                    else
                        await atomicWrite(file, Buffer.from(record.before.base64, 'base64'), deps.fault, assertOwned);
                }
                record.steps.rollback.complete = true;
                record.steps.identity.complete = false;
                await save();
                return result('rolled_back');
            }
            if (record.steps.rollback.started)
                return actionRequired(record.steps.rollback.complete ? 'operation_rolled_back' : 'rollback_in_progress');
            const evidence = await deps.bindContext(root);
            if (approved && JSON.stringify(approved.evidence) !== JSON.stringify(evidence))
                return actionRequired('setup_plan_changed');
            // Review exactly the action the executor would take. No ID means
            // creation, so even one new exact match calls for a fresh decision.
            const reviewPlan = (projectId, displayName) => {
                if (previewOnly)
                    return {
                        status: 'preview',
                        root,
                        diskHash,
                        evidence,
                        projectId,
                        ...(validDisplayName(displayName) ? { displayName } : {}),
                    };
                if (approved && approved.projectId !== projectId)
                    return actionRequired('setup_plan_changed');
                return undefined;
            };
            // Recheck under the folder lock, before even an ordinary link can be issued.
            // A changed or removed remote could otherwise take a different setup path.
            const approval = options.confirmedMismatch;
            if (approval &&
                (approval.root !== root ||
                    approval.fingerprint.algorithmVersion !==
                        evidence.repositoryFingerprint?.algorithmVersion ||
                    approval.fingerprint.hash !== evidence.repositoryFingerprint.hash))
                return actionRequired('repository_changed');
            // A path-keyed journal can survive deletion of the repository it described.
            // When the identity file is gone, only a matching usable fingerprint may
            // authorize automatic reuse; otherwise the old UUID is display-only.
            const remote = record.remote;
            const resumingWithoutIdentity = !!remote && diskHash === record.before.hash && diskHash !== record.staged?.hash;
            if (mode !== 'apply' && remote && resumingWithoutIdentity) {
                const previousFingerprint = record.evidence?.repositoryFingerprint ?? null;
                const currentFingerprint = evidence.repositoryFingerprint;
                if (!previousFingerprint ||
                    !currentFingerprint ||
                    previousFingerprint.algorithmVersion !== currentFingerprint.algorithmVersion ||
                    previousFingerprint.hash !== currentFingerprint.hash) {
                    return recordedCandidate(remote, root, previousFingerprint && currentFingerprint
                        ? 'fingerprint_mismatch'
                        : 'confirmation_required');
                }
            }
            if (!resumingWithoutIdentity &&
                record.steps.identity.complete &&
                diskHash !== record.staged?.hash)
                return actionRequired('identity_changed');
            if (record.evidence && JSON.stringify(record.evidence) !== JSON.stringify(evidence)) {
                // A question asked about a context that no longer holds is not an operation.
                // The person's choice to leave the folder out outlives the question.
                if (!pristine(record, diskHash))
                    return actionRequired('operation_context_changed');
                const ignored = record.ignored;
                record = { ...freshRecord(), ...(ignored ? { ignored } : {}) };
                recordIsNew = true;
            }
            if (record.remote) {
                const review = reviewPlan(record.remote.projectId, record.remote.displayName);
                if (review)
                    return review;
            }
            if (recordIsNew)
                await save(); // Persist the operation before any remote mutation.
            if (record.steps.identity.complete && mode === 'ensure' && record.remote) {
                const validated = await deps.transport.issueSetupRequest({
                    ...evidence,
                    projectId: record.remote.projectId,
                });
                if (validated.status !== 'complete')
                    return handleAccessResponse(validated);
                await clearIgnore();
                if (validated.projectId !== record.remote.projectId)
                    return actionRequired('identity_changed');
            }
            if (!record.remote) {
                if (mode === 'apply')
                    return actionRequired('not_staged');
                record.evidence = evidence;
                await save();
                const identity = resolution.kind === 'ok' ? resolution.identity : null;
                // The identity file is the answer: a folder that already names a project
                // is linked to it, without asking anyone to choose again.
                const linkProjectId = options.intent?.projectId ?? identity?.projectId;
                const issued = await deps.transport.issueSetupRequest({
                    ...evidence,
                    ...(linkProjectId ? { projectId: linkProjectId } : {}),
                    ...(options.intent?.replace && identity && identity.projectId !== linkProjectId
                        ? { replace: true }
                        : {}),
                });
                if (issued.status !== 'complete') {
                    const handled = await handleAccessResponse(issued);
                    if (handled.status === 'ignored' || issued.status === 'ACTION_REQUIRED')
                        return handled;
                }
                else
                    await clearIgnore();
                let remote;
                let outcome = 'linked';
                if (issued.status === 'complete')
                    remote = issued;
                else if (linkProjectId &&
                    (issued.state === 'confirmation_required' ||
                        (issued.state === 'fingerprint_mismatch' &&
                            options.intent?.action === 'link' &&
                            approval &&
                            issued.candidates?.some((candidate) => candidate.projectId === linkProjectId))) &&
                    issued.requestId &&
                    issued.allowedActions.includes('link')) {
                    const review = reviewPlan(linkProjectId, issued.candidates?.find((c) => c.projectId === linkProjectId)?.displayName);
                    if (review)
                        return review;
                    remote = await deps.transport.consumeSetupRequest({
                        ...evidence,
                        requestId: issued.requestId,
                        action: 'link',
                        projectId: linkProjectId,
                    });
                    if (remote.status === 'ACTION_REQUIRED')
                        return remote;
                }
                else {
                    // Candidate/archived/conflict/etc. decisions remain with the person and server.
                    if (issued.state !== 'missing' ||
                        issued.candidates?.length ||
                        !issued.requestId ||
                        resolution.kind !== 'absent' ||
                        !options.allowCreate ||
                        !issued.allowedActions.includes('create'))
                        return issued;
                    const review = reviewPlan();
                    if (review)
                        return review;
                    remote = await deps.transport.consumeSetupRequest({
                        ...evidence,
                        requestId: issued.requestId,
                        action: 'create',
                        operationId: record.operationId,
                        displayName: options.displayName ?? basename(root),
                        owner: record.owner,
                    });
                    if (remote.status === 'ACTION_REQUIRED')
                        return remote;
                    outcome = 'created';
                }
                await deps.fault?.('after_remote_response');
                // Hook credentials also import local-setup. Keep the full shared
                // catalog (including code parsers) out of every hook's startup.
                const { isCanonicalUuid } = await import('@mnemonik/shared/project-identity-file');
                if (!isCanonicalUuid(remote.projectId) ||
                    (linkProjectId && remote.projectId !== linkProjectId))
                    return actionRequired('invalid_server_result');
                if (issued.status === 'complete') {
                    const review = reviewPlan(remote.projectId, remote.displayName);
                    if (review)
                        return review;
                }
                record.remote = {
                    projectId: remote.projectId,
                    ...(validDisplayName(remote.displayName) ? { displayName: remote.displayName } : {}),
                };
                record.steps.remote = {
                    complete: true,
                    outcome,
                    beforeHash: record.before.hash,
                    afterHash: hash(JSON.stringify(record.remote)),
                };
                await save();
                await deps.fault?.('after_remote_record');
            }
            if (!record.staged) {
                const content = JSON.stringify({
                    schemaVersion: 1,
                    projectId: record.remote.projectId,
                    projectName: record.remote.displayName,
                    ...(record.evidence?.repositoryFingerprint
                        ? { repositoryFingerprint: record.evidence.repositoryFingerprint }
                        : {}),
                }, null, 2) + '\n';
                record.staged = { content, hash: hash(content) };
                record.steps.identity.afterHash = record.staged.hash;
                await save();
            }
            const current = digest(await readBytes(file));
            if (current === record.staged.hash && !record.steps.identity.complete) {
                record.steps.identity.complete = true;
                await save();
            }
            if (mode === 'stage')
                return result('staged');
            if (current !== record.staged.hash) {
                if (current !== record.before.hash)
                    return actionRequired('identity_changed');
                await atomicWrite(file, Buffer.from(record.staged.content), deps.fault, assertOwned);
                await deps.fault?.('after_identity_rename');
            }
            record.steps.identity.complete = true;
            await save();
            return result('done');
        });
        if (attempt.status !== 'preview')
            return attempt;
        // Never wait for input under the folder lock. Check the same folder,
        // file, repository and proposed action again after reacquiring it.
        const { root: folder, projectId, displayName } = attempt;
        if (!previewOnly || !(await review({ root: folder, projectId, displayName })))
            return { status: 'ACTION_REQUIRED', state: 'cancelled', allowedActions: ['cancel'] };
        return execute(options, 'stage', attempt);
    }
    return {
        ensureProject: (options) => execute(options, 'ensure'),
        stage: (options, confirm) => execute(options, 'stage', confirm),
        apply: (options) => execute(options, 'apply'),
        rollback: (options) => execute(options, 'rollback'),
        cancel: async (options) => {
            const resolution = await deps.resolver.resolveProjectIdentity(options.cwd, options);
            return cancelProjectSetup('root' in resolution ? resolution.root : options.cwd, deps.stateDir, deps.waitMs);
        },
    };
}
/**
 * The answer `cancel` names. Removes the folder's setup notes, whatever state
 * they are in, so the next command starts fresh. An unfinished setup that had
 * already written the identity file puts the earlier bytes back; a finished
 * setup's file and any project the server reserved are left as they are.
 */
export async function cancelProjectSetup(folder, stateDir, waitMs = 60_000) {
    const root = await realpath(folder);
    const path = recordPath(root, stateDir);
    return withLock(path, waitMs, async (assertOwned) => {
        const saved = await readBytes(path);
        if (!saved)
            return { status: 'cancelled', root, cleared: false, restored: false };
        let record = null;
        try {
            record = JSON.parse(saved.toString());
        }
        catch {
            // Unreadable notes are exactly what cancel is for.
        }
        let restored = false;
        const staged = record?.staged;
        const before = record?.before;
        const settled = !!record?.steps?.identity?.complete && !record.steps.rollback?.started;
        if (!settled &&
            staged &&
            before &&
            typeof staged.hash === 'string' &&
            staged.hash !== before.hash) {
            const file = join(root, '.mnemonik.json');
            const earlier = typeof before.base64 === 'string' ? Buffer.from(before.base64, 'base64') : null;
            if (digest(await readBytes(file)) === staged.hash &&
                (earlier ? hash(earlier) === before.hash : before.hash === null)) {
                await assertOwned();
                if (earlier)
                    await atomicWrite(file, earlier, undefined, assertOwned);
                else {
                    await unlink(file);
                    await syncDirectory(root);
                }
                restored = true;
            }
        }
        await assertOwned();
        await unlink(path).catch((error) => {
            if (error.code !== 'ENOENT')
                throw error;
        });
        await syncDirectory(dirname(path));
        const remote = record?.remote?.projectId;
        return {
            status: 'cancelled',
            root,
            cleared: true,
            restored,
            ...(typeof remote === 'string' ? { retainedRemoteUUID: remote } : {}),
        };
    });
}
//# sourceMappingURL=index.js.map