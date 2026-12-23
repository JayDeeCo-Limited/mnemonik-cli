import { apiOrigin, hostForGrantClient } from '@mnemonik/shared';
import type { HostName } from '@mnemonik/shared';
import type { StoredAuthorization } from './storedAuthorization.js';

export interface AccountGrant {
  deviceInstallationId?: string | null;
  id: string;
  clientId: string;
  clientName: string | null;
  softwareId: string | null;
  scopes: string[];
  resource: string;
  createdAt: string;
  activatedAt: string | null;
  /**
   * When the coding tool last renewed this sign-in (about once an hour while it
   * is in use); the server does not record each MCP request. Dates use only.
   */
  lastUsedAt: string | null;
  /** When the sign-in's refresh token expires; absent from older servers. */
  expiresAt?: string | null;
  /** The coding tool, by the shared mapping; absent from older servers. */
  host?: string | null;
  /**
   * The console's validity rule, decided by the server: `connected` is a
   * valid sign-in. Absent from older servers, which listed only unrevoked ones.
   */
  status?: 'connected' | 'disconnected' | 'expired' | 'incomplete';
}
export interface GrantStatus {
  deviceInstallationId?: string | null;
  account: string;
  /** The account's email, sent with the grants; the CLI reads it for sign-in too. */
  email?: string;
  /** Whether the account's plan includes Mnemonik Companion; absent from older servers. */
  companion?: boolean;
  grants: AccountGrant[];
}
// Display metadata is self-asserted. Account evidence comes only from the authenticated route.
export const grantHost = (grant: AccountGrant): HostName | undefined => hostForGrantClient(grant);

/** A sign-in that works: the server's status, or activated on a server too old to say. */
export const validGrant = (grant: AccountGrant): boolean =>
  grant.status ? grant.status === 'connected' : grant.activatedAt !== null;

/**
 * Editors that can run on one machine while their hooks run on another (Cursor
 * over SSH). Claude Code and Codex sign in
 * where their hooks run, so a sign-in elsewhere says nothing about this machine.
 */
const REMOTE_EDITOR_HOSTS: ReadonlySet<HostName> = new Set(['cursor']);

const newest = (grants: readonly AccountGrant[]) =>
  grants
    .map((grant) => grant.lastUsedAt)
    .filter((at): at is string => !!at)
    .sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;

const elsewhereGrants = (status: GrantStatus, host: HostName) => {
  const here = status.deviceInstallationId;
  return REMOTE_EDITOR_HOSTS.has(host) && here
    ? status.grants.filter(
        (grant) =>
          grantHost(grant) === host &&
          validGrant(grant) &&
          !!grant.deviceInstallationId &&
          grant.deviceInstallationId !== here
      )
    : [];
};

/**
 * An editor that opens this machine remotely (Cursor on a Mac over SSH) signs in
 * where it runs, while its hooks run here. A valid sign-in for the host on
 * another of the account's installations is that editor's sign-in, for the
 * editors above only (L-182; the server's computeMachineHealth reads the same
 * rule). How long ago it was used says nothing about whether it is valid.
 */
export function signedInElsewhere(status: GrantStatus, host: HostName) {
  return elsewhereGrants(status, host).length > 0;
}

/**
 * A coding tool's MCP authorization on this machine as the server records it.
 * `authorized_elsewhere`: valid on another of the account's computers, for the
 * tools that can run there while their hooks run here (Cursor over SSH).
 */
export type ServerAuthorizationState =
  'authorized' | 'authorized_elsewhere' | 'revoked_or_expired' | 'never_authorized';

/**
 * One coding tool's MCP authorization on this machine, from the server's
 * listing of this installation's grants (`?installation=current`, revoked ones
 * included). Revoked or expired only when it had grants here and none of them
 * is valid; never because of idle time. `everywhere`, the account-wide
 * listing, is read only for tools that can run on another machine.
 */
export function serverAuthorization(
  host: HostName,
  here: GrantStatus,
  everywhere?: GrantStatus
): { state: ServerAuthorizationState; lastUsedAt: string | null } {
  // A server too old to filter lists every machine's grants: keep this one's.
  const mine = here.grants.filter(
    (grant) =>
      grantHost(grant) === host &&
      (!here.deviceInstallationId || grant.deviceInstallationId === here.deviceInstallationId)
  );
  const valid = mine.filter(validGrant);
  if (valid.length) return { state: 'authorized', lastUsedAt: newest(valid) };
  const remote = everywhere ? elsewhereGrants(everywhere, host) : [];
  if (remote.length) return { state: 'authorized_elsewhere', lastUsedAt: newest(remote) };
  // An authorization started and never used to reach Mnemonik is one not finished yet.
  return mine.some((grant) => grant.status !== 'incomplete' && grant.activatedAt !== null)
    ? { state: 'revoked_or_expired', lastUsedAt: null }
    : { state: 'never_authorized', lastUsedAt: null };
}

/** Why the server's record could not be asked: the CLI's own sign-in (absent, or locked in the macOS Keychain), or the network. */
export type ServerProblem = 'cli_not_signed_in' | 'cli_locked' | 'unreachable';

/**
 * A coding tool's MCP authorization on this computer, from both sides:
 *
 * - `authorized`: the server holds a valid grant and the tool's own store holds
 *   a usable token (or the tool keeps nothing Mnemonik reads).
 * - `authorized_elsewhere`: valid on the computer the tool runs on (Cursor over SSH).
 * - `not_authorized`: nothing usable here; `reason` says which side decided.
 * - `store_unchecked`: the server holds a valid grant; the tool's store on this
 *   computer could not be read (`stored.reason` says why).
 * - `server_unchecked`: the tool's store holds a usable token; the server could
 *   not be asked (`serverProblem` says why).
 * - `unchecked`: neither side could be read.
 */
export type McpState =
  | 'authorized'
  | 'authorized_elsewhere'
  | 'not_authorized'
  | 'store_unchecked'
  | 'server_unchecked'
  | 'unchecked';

/**
 * Why a tool is not authorized: its grant here was revoked or expired; the
 * server holds a valid grant the tool no longer has (2026-10-12); or it was
 * never authorized on this computer.
 */
export type NotAuthorizedReason = 'revoked_or_expired' | 'not_held' | 'never_authorized';

export interface McpAuthorization {
  state: McpState;
  reason?: NotAuthorizedReason;
  /** The server's record; `unknown` when it could not be asked. */
  server: ServerAuthorizationState | 'unknown';
  serverProblem?: ServerProblem;
  /** What the tool itself stores here; absent when it keeps nothing Mnemonik reads. */
  stored?: StoredAuthorization;
  /** When the tool last renewed its grant; dates use, never decides it. */
  lastUsedAt: string | null;
}

const usable = (stored: StoredAuthorization | undefined) =>
  stored?.state === 'authorized' || stored?.state === 'renewable';

/**
 * The server decides revoked or expired; only the tool's own store can say the
 * tool still holds what the server lists (2026-10-12 outage). A store that
 * cannot be read, or a server that cannot be asked, vouches for nothing, and
 * the state says which side was not checked.
 */
export function mcpAuthorization(
  server: { state: ServerAuthorizationState; lastUsedAt: string | null } | undefined,
  stored: StoredAuthorization | undefined,
  serverProblem: ServerProblem = 'unreachable'
): McpAuthorization {
  const evidence = {
    server: server?.state ?? ('unknown' as const),
    ...(server ? {} : { serverProblem }),
    ...(stored ? { stored } : {}),
    lastUsedAt: server?.lastUsedAt ?? null,
  };
  const not = (reason: NotAuthorizedReason): McpAuthorization => ({
    state: 'not_authorized',
    reason,
    ...evidence,
    lastUsedAt: null,
  });
  if (server?.state === 'revoked_or_expired') return not('revoked_or_expired');
  if (server?.state === 'never_authorized') return not('never_authorized');
  if (stored?.state === 'missing')
    return not(server?.state === 'authorized' ? 'not_held' : 'never_authorized');
  if (!server) return { state: usable(stored) ? 'server_unchecked' : 'unchecked', ...evidence };
  if (server.state === 'authorized_elsewhere')
    return { state: usable(stored) ? 'authorized' : 'authorized_elsewhere', ...evidence };
  return { state: stored?.state === 'unreadable' ? 'store_unchecked' : 'authorized', ...evidence };
}

/** "just now", "5 minutes ago", "1 hour ago", "3 days ago", or "never". */
export function relativeTime(time: number | null, now: number): string {
  if (time === null) return 'never';
  const minutes = Math.floor((now - time) / 60_000);
  if (minutes < 1) return 'just now';
  const [count, unit] =
    minutes < 60
      ? [minutes, 'minute']
      : minutes < 1_440
        ? [Math.floor(minutes / 60), 'hour']
        : [Math.floor(minutes / 1_440), 'day'];
  return `${count} ${unit}${count === 1 ? '' : 's'} ago`;
}

/** The CLI's own grants carry this client name; their rows are sign-ins, not authorizations. */
export const CLI_CLIENT_NAME = 'Mnemonik CLI';

/**
 * One row per part for plain `auth status`, across all of the account's
 * computers: coding tools' MCP connections first ("Claude Code MCP"), then the
 * rest, each by most recent use; the CLI's own grants are sign-ins ("CLI").
 * Grant ids, dates and scopes are for --json. `onThisComputer` adds what the
 * tool itself stores on this computer to its row.
 */
export function grantSummaryLines(
  grants: readonly (AccountGrant & { host: string })[],
  tools: Readonly<Record<string, string>>,
  now = Date.now(),
  onThisComputer: Readonly<Record<string, (summary: string) => string>> = {}
): string[] {
  const rows = new Map<
    string,
    { host: string; name: string; tool: boolean; last: number | null; count: number }
  >();
  for (const grant of grants) {
    const row = rows.get(grant.host) ?? {
      host: grant.host,
      name:
        grant.host in tools
          ? `${tools[grant.host]} MCP`
          : grant.host === CLI_CLIENT_NAME
            ? 'CLI'
            : grant.host,
      tool: grant.host in tools,
      last: null,
      count: 0,
    };
    const used = grant.lastUsedAt ? Date.parse(grant.lastUsedAt) : null;
    if (used !== null && (row.last === null || used > row.last)) row.last = used;
    row.count += 1;
    rows.set(grant.host, row);
  }
  const ordered = [...rows.values()].sort(
    (a, b) => Number(b.tool) - Number(a.tool) || (b.last ?? 0) - (a.last ?? 0)
  );
  const width = Math.max(...ordered.map((row) => row.name.length)) + 2;
  return ordered.map((row) => {
    const [state, noun] =
      row.host === CLI_CLIENT_NAME ? ['signed in', 'sign-in'] : ['authorized', 'authorization'];
    const summary = `${state}, last used ${relativeTime(row.last, now)} (${row.count} ${noun}${row.count === 1 ? '' : 's'})`;
    return `${row.name.padEnd(width)}${onThisComputer[row.host]?.(summary) ?? summary}`;
  });
}

export function grantTransport(getBearer: () => Promise<string>, fetcher: typeof fetch = fetch) {
  const resource = apiOrigin();
  async function request(path: string, method = 'GET') {
    const response = await fetcher(new URL(path, resource), {
      method,
      headers: { authorization: `Bearer ${await getBearer()}` },
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as { error?: string } | null;
      throw new Error(body?.error ?? 'grant_request_failed');
    }
    return response.json() as Promise<unknown>;
  }
  return {
    /** Every machine's unrevoked sign-ins, or with `here` every sign-in on this one. */
    async list(options: { here?: boolean } = {}): Promise<GrantStatus> {
      const body = (await request(
        options.here ? '/api/v1/auth/grants?installation=current' : '/api/v1/auth/grants'
      )) as GrantStatus;
      if (
        !body ||
        typeof body.account !== 'string' ||
        !body.account ||
        (body.deviceInstallationId != null && typeof body.deviceInstallationId !== 'string') ||
        !Array.isArray(body.grants) ||
        body.grants.some(
          (g) =>
            !g ||
            typeof g.id !== 'string' ||
            typeof g.clientId !== 'string' ||
            typeof g.resource !== 'string' ||
            (g.deviceInstallationId != null && typeof g.deviceInstallationId !== 'string') ||
            !Array.isArray(g.scopes) ||
            !g.scopes.every((s) => typeof s === 'string') ||
            !Number.isFinite(Date.parse(g.createdAt)) ||
            ![g.clientName, g.softwareId, g.activatedAt, g.lastUsedAt].every(
              (v) => v === null || typeof v === 'string'
            ) ||
            (g.status !== undefined &&
              !['connected', 'disconnected', 'expired', 'incomplete'].includes(g.status))
        )
      )
        throw new Error('invalid_grant_status');
      return body;
    },
    async revoke(id: string) {
      await request(`/api/v1/auth/grants/${encodeURIComponent(id)}/revoke`, 'POST');
    },
  };
}
export type GrantTransport = ReturnType<typeof grantTransport>;
