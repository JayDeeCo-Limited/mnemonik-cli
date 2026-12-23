import { type StoredAuthorization } from './storedAuthorization.js';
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
export declare function hermesStoredAuthorization(options: HermesStoreOptions, server?: HermesServer): Promise<StoredAuthorization | undefined>;
//# sourceMappingURL=hermesAuthorization.d.ts.map