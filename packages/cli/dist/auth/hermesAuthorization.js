import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { userEditorFiles } from '../install/adapters.js';
import { object, parseObject, present, unreadable, } from './storedAuthorization.js';
/** Hermes's stored Mnemonik authorization, or undefined when it has no OAuth declaration here. */
export async function hermesStoredAuthorization(options, server = 'mnemonik') {
    const { mcp: settings } = userEditorFiles(options.home, options.env).hermes;
    let config;
    try {
        config = parseYaml(await readFile(settings, 'utf8'));
    }
    catch {
        return undefined;
    }
    const servers = object(config) ? config.mcp_servers : undefined;
    const declaration = object(servers) ? servers[server] : undefined;
    if (!object(declaration) || declaration.auth !== 'oauth')
        return undefined;
    let text;
    try {
        text = await readFile(join(dirname(settings), 'mcp-tokens', `${server}.json`), 'utf8');
    }
    catch (error) {
        return error.code === 'ENOENT'
            ? { state: 'missing', expiresAt: null }
            : unreadable('file_unreadable');
    }
    const entry = parseObject(text);
    if (!entry)
        return unreadable('file_unreadable');
    const expires = typeof entry.expires_at === 'number' && Number.isFinite(entry.expires_at)
        ? entry.expires_at * 1000
        : undefined;
    const expiresAt = expires === undefined ? null : new Date(expires).toISOString();
    const current = expires === undefined || expires > (options.now ?? Date.now)();
    const renewable = present(entry.refresh_token);
    // Repair can change the requested scopes, but only a new approval can
    // replace a still-current, access-only sign-in with a renewable one.
    const scope = object(declaration.oauth) ? declaration.oauth.scope : undefined;
    if (!renewable && typeof scope === 'string' && scope.split(/\s+/u).includes('offline_access'))
        return { state: 'missing', expiresAt };
    if (present(entry.access_token) && current)
        return { state: 'authorized', expiresAt };
    return { state: renewable ? 'renewable' : 'missing', expiresAt };
}
//# sourceMappingURL=hermesAuthorization.js.map