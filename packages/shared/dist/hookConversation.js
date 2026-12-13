import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, rm, utimes } from 'node:fs/promises';
import { dirname } from 'node:path';
import { withFileLock } from './settingsIo.js';
import { HOOK_REQUEST_ID_HEADER } from './hookTimeouts.js';
import { ensureWindowsPrivateDirectorySync } from './runtimeSigners.js';
const RETENTION_MS = 24 * 60 * 60 * 1000;
export const CONVERSATION_STATE_FILE = 'conversation.json';
/** Below this, an acquiring request cannot complete a round trip anyway. */
const LOCK_RESERVE_MS = 300;
const LOCK_RETRY_MS = 20;
const LOCK_RETRIES = 150;
/** Organizer only. Signature/developer authority is checked by the server. */
function boundedHandle(value) {
    return typeof value === 'string' && /^cv1\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/.test(value);
}
export class HookConversation {
    input;
    conversationId;
    /**
     * The hook call (x-mnemonik-hook-request-id) whose acquiring request holds
     * the conversation lock in this process. Its hedged second request
     * (hedgedHookRequest) is the same call: waiting for the lock would hold it
     * until the first request finished, which is exactly what the hedge exists
     * to route around. The server hands both requests the same answer, so the
     * second may save the handle without the lock.
     */
    lockHeldFor;
    scope;
    constructor(input) {
        this.input = input;
        this.scope = createHash('sha256')
            .update(JSON.stringify([
            input.server.replace(/\/$/, ''),
            input.account,
            input.host,
            input.nativeSessionId,
            input.agentId ?? '',
        ]))
            .digest('hex');
    }
    get id() {
        return this.conversationId;
    }
    /**
     * Re-reads the cache. Only a valid handle read from it replaces the one held:
     * a hook's calls run side by side, and a read that started before another's
     * save renamed the file (or one that fails) must not drop the handle, or the
     * call reaches the server without it. forget() is the one way to drop it.
     */
    async load() {
        const id = await this.read();
        if (id)
            this.conversationId = id;
        return this.conversationId;
    }
    async read() {
        let id;
        try {
            const directory = await lstat(dirname(this.input.stateFile));
            if (!directory.isDirectory() ||
                directory.isSymbolicLink() ||
                (process.platform !== 'win32' &&
                    ((process.getuid && directory.uid !== process.getuid()) || directory.mode & 0o077)))
                return;
            const file = await open(this.input.stateFile, constants.O_RDONLY | constants.O_NOFOLLOW);
            try {
                const stat = await file.stat();
                if (!stat.isFile() ||
                    stat.size > 4096 ||
                    (process.platform !== 'win32' &&
                        ((process.getuid && stat.uid !== process.getuid()) || stat.mode & 0o077)))
                    return;
                const cache = JSON.parse(await file.readFile('utf8'));
                if (cache.scope !== this.scope ||
                    !boundedHandle(cache.conversationId) ||
                    typeof cache.usedAt !== 'number' ||
                    Date.now() - stat.mtimeMs >= RETENTION_MS)
                    return;
                id = cache.conversationId;
            }
            finally {
                await file.close();
            }
            await utimes(this.input.stateFile, new Date(), new Date());
            return id;
        }
        catch {
            return id;
        }
    }
    async locked(run) {
        const directory = dirname(this.input.stateFile);
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const stat = await lstat(directory);
        if (!stat.isDirectory() ||
            stat.isSymbolicLink() ||
            (process.platform !== 'win32' &&
                ((process.getuid && stat.uid !== process.getuid()) || stat.mode & 0o077)))
            throw new Error('conversation cache unavailable');
        ensureWindowsPrivateDirectorySync(directory);
        const left = this.input.timeLeftMs?.();
        return withFileLock(`${this.input.stateFile}.lock`, run, {
            staleMs: 10_000,
            retries: left === undefined
                ? LOCK_RETRIES
                : Math.min(LOCK_RETRIES, Math.max(1, Math.floor((left - LOCK_RESERVE_MS) / LOCK_RETRY_MS))),
            retryMs: LOCK_RETRY_MS,
        });
    }
    async save(id) {
        const temporary = `${this.input.stateFile}.${randomBytes(8).toString('hex')}`;
        const file = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
        try {
            await file.writeFile(JSON.stringify({ v: 1, scope: this.scope, conversationId: id, usedAt: Date.now() }));
        }
        finally {
            await file.close();
        }
        try {
            await rename(temporary, this.input.stateFile);
            this.conversationId = id;
        }
        finally {
            await rm(temporary, { force: true });
        }
    }
    /** Existing authenticated response is the acquisition; no additional endpoint. */
    async request(url, init, post) {
        if (typeof init.body !== 'string' ||
            !url.startsWith(`${this.input.server.replace(/\/$/, '')}/api/v1/`))
            return post(init);
        let body;
        try {
            body = JSON.parse(init.body);
        }
        catch {
            return post(init);
        }
        const acquisition = this.input.acquire !== false &&
            (url.endsWith('/hooks/mcp-precheck') ||
                (url.endsWith('/hooks/injections') &&
                    ['SessionStart', 'SubagentStart', 'UserPromptSubmit'].includes(String(body.event))));
        let rejected;
        const send = async (holdsLock, retried = false) => {
            // The other calls made for this event can adopt a replacement while
            // this one is in flight. A refusal refers only to the handle we sent.
            const sent = await this.load();
            const response = await post({
                ...init,
                body: JSON.stringify({
                    ...body,
                    ...(sent ? { conversationId: sent } : {}),
                }),
            });
            const result = response.ok
                ? (await response
                    .clone()
                    .json()
                    .catch(() => null))
                : null;
            if (sent && result?.ok === false && result.reason === 'invalid_conversation') {
                if (acquisition && holdsLock && !retried) {
                    // An acquiring route refuses a handle before it does anything (the
                    // check follows authentication), so sending the same call once
                    // more without the handle is safe: the server mints a fresh one and
                    // this call carries it to the tool, instead of the session losing a
                    // call to the refusal (a handle signed for an identity that has
                    // since changed, or a signing-secret rotation). Once, never more.
                    await this.dropHeld(sent);
                    return send(holdsLock, true);
                }
                rejected = sent;
                return response;
            }
            if (acquisition && boundedHandle(result?.conversationId)) {
                const expected = sent ?? this.conversationId;
                if (expected && expected !== result.conversationId)
                    throw new Error('conversation response mismatch');
                // read() already refreshes retention. Rewriting a cached handle on
                // reply can roll back a newer bootstrap in another hook process.
                if (!expected)
                    await this.save(result.conversationId);
            }
            return response;
        };
        const callId = hookCallId(init.headers);
        let response;
        // The lock keeps two first events from minting two handles. A request
        // that already holds a handle mints nothing, so it never waits for it.
        if (!acquisition ||
            this.conversationId !== undefined ||
            (callId !== undefined && this.lockHeldFor === callId)) {
            response = await send(false);
        }
        else {
            response = await this.locked(async () => {
                this.lockHeldFor = callId;
                try {
                    return await send(true);
                }
                finally {
                    if (this.lockHeldFor === callId)
                        this.lockHeldFor = undefined;
                }
            });
        }
        // An acquiring request sent without the lock (it already held a handle)
        // and refused: drop the handle and send it once more under the lock, so
        // only one event mints the replacement. If another event already
        // replaced it, the resend carries that one.
        if (rejected && acquisition && !(callId !== undefined && this.lockHeldFor === callId)) {
            const refused = rejected;
            rejected = undefined;
            response = await this.locked(async () => {
                this.lockHeldFor = callId;
                try {
                    await this.dropHeld(refused);
                    return await send(true, true);
                }
                finally {
                    if (this.lockHeldFor === callId)
                        this.lockHeldFor = undefined;
                }
            });
        }
        // The server refused the cached handle (a signing-secret rotation, say).
        // Forget it so the next acquiring event mints a fresh one; this request
        // is never resent, and a handle another event acquired meanwhile stays.
        if (rejected)
            await this.forget(rejected);
        return response;
    }
    /** Drop a refused handle while this process holds the conversation lock. */
    async dropHeld(id) {
        await this.load();
        if (this.conversationId !== id)
            return;
        await rm(this.input.stateFile, { force: true });
        this.conversationId = undefined;
    }
    async forget(id) {
        await this.locked(async () => {
            await this.load();
            if (this.conversationId !== id)
                return;
            await rm(this.input.stateFile, { force: true });
            this.conversationId = undefined;
        }).catch(() => undefined);
    }
    /**
     * Adopts the conversation an authenticated explicit-bootstrap tool result
     * names (every host calls it after the
     * agent's own session_bootstrap).
     *
     * A result naming another conversation than the one held replaces it. That
     * happens when the agent bootstrapped without the hook's handle: the hook's
     * PreToolUse rewrite missed the host's timeout and the server minted a new
     * conversation (14 Nov 2026), or the held handle was one the account no longer
     * issues and the server replaced it. The agent's calls now carry the new
     * handle, so keeping the old one would split the session: hook events
     * serving one conversation, MCP calls the other. The server signs every
     * handle for its account, so a result can only name one of the caller's own.
     */
    async adopt(result) {
        const walk = (value, depth) => {
            if (depth > 5 || !value)
                return;
            if (typeof value === 'string' && value.length < 65536) {
                // Explicit bootstrap can be projected by a host as native plain text.
                // Only the server's reserved marker is a carrier; arbitrary IDs in
                // prose are never adopted. The server appends its marker after the
                // result's text (mcpEndpoint), so the last one is the carrier: a
                // digest may quote earlier text that held one.
                const marker = [
                    ...value.matchAll(/(?:^|[\s>])mnemonik-conversation:\s*(cv1\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{43})(?=$|[\s<])/g),
                ].at(-1);
                if (marker && boundedHandle(marker[1]))
                    return marker[1];
                try {
                    return walk(JSON.parse(value), depth + 1);
                }
                catch {
                    return;
                }
            }
            if (typeof value !== 'object')
                return;
            // Claude Code hands PostToolUse an MCP result's content blocks alone, a
            // bare array; the server's marker is on the last text block.
            if (Array.isArray(value)) {
                for (const child of value.slice(-16).reverse()) {
                    const id = walk(child, depth + 1);
                    if (id)
                        return id;
                }
                return;
            }
            const object = value;
            if (object.isError === true)
                return;
            if (boundedHandle(object.conversationId))
                return object.conversationId;
            if (typeof object.text === 'string' && object.text.length < 65536) {
                const id = walk(object.text, depth + 1);
                if (id)
                    return id;
            }
            for (const key of ['structuredContent', 'result', 'content']) {
                // Wrapped MCP content follows the same last-marker rule as bare blocks.
                const id = walk(object[key], depth + 1);
                if (id)
                    return id;
            }
            return;
        };
        const id = walk(result, 0);
        // Rewriting an echoed handle could undo another process's newer bootstrap.
        if (id && id !== this.conversationId)
            await this.locked(() => this.save(id));
    }
}
let active;
export async function configureHookConversation(input) {
    active = new HookConversation(input);
    await active.load();
}
export function currentConversationId() {
    return active?.id;
}
export function conversationMarker() {
    return active?.id
        ? `<system-reminder>mnemonik-conversation: ${active.id}</system-reminder>`
        : undefined;
}
export async function adoptHookConversation(result) {
    await active?.adopt(result);
}
function hookCallId(headers) {
    try {
        return new Headers(headers).get(HOOK_REQUEST_ID_HEADER) ?? undefined;
    }
    catch {
        return undefined;
    }
}
export function withHookConversation(url, init, post) {
    return active ? active.request(url, init, post) : post(init);
}
//# sourceMappingURL=hookConversation.js.map