import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { userEditorFiles } from '../install/adapters.js';
import {
  object,
  parseObject,
  present,
  unreadable,
  type StoredAuthorization,
} from './storedAuthorization.js';

/**
 * What Hermes Agent itself holds for one of Mnemonik's MCP servers on this
 * computer: the project one, or Mnemonik Companion's.
 *
 * Read the way Hermes 1.0.8 reads it (tools/mcp/auth/storage.py): one JSON file
 * per server in the profile's home folder, `mcp-tokens/<server>.json`, holding
 * the token response with `expires_at` in seconds. It renews an expired access
 * token with the refresh token beside it.
 *
 * Only presence and `expires_at` are looked at.
 */
export interface HermesStoreOptions {
  home: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}
export type HermesServer = 'mnemonik' | 'mnemonik-companion';

/** Hermes's stored Mnemonik authorization, or undefined when it has no OAuth declaration here. */
export async function hermesStoredAuthorization(
  options: HermesStoreOptions,
  server: HermesServer = 'mnemonik'
): Promise<StoredAuthorization | undefined> {
  const { mcp: settings } = userEditorFiles(options.home, options.env).hermes;
  let config: unknown;
  try {
    config = parseYaml(await readFile(settings, 'utf8'));
  } catch {
    return undefined;
  }
  const servers = object(config) ? config.mcp_servers : undefined;
  const declaration = object(servers) ? servers[server] : undefined;
  if (!object(declaration) || declaration.auth !== 'oauth') return undefined;
  let text: string;
  try {
    text = await readFile(join(dirname(settings), 'mcp-tokens', `${server}.json`), 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { state: 'missing', expiresAt: null }
      : unreadable('file_unreadable');
  }
  const entry = parseObject(text);
  if (!entry) return unreadable('file_unreadable');
  const expires =
    typeof entry.expires_at === 'number' && Number.isFinite(entry.expires_at)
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
  if (present(entry.access_token) && current) return { state: 'authorized', expiresAt };
  return { state: renewable ? 'renewable' : 'missing', expiresAt };
}
