import { createCliCredentials } from '../auth/credentials.js';
import { URLSearchParams } from 'node:url';
import { createCliAuth } from '../auth/index.js';
const DEFAULT_API = 'https://api.mnemonik.dev/';
/**
 * A project-setup request that has not answered by then is abandoned and
 * reported `unreachable` (the command's retryable failure). Without it a
 * server that accepted the connection and never answered held the command,
 * and the hook's detached `project ensure` helper, indefinitely.
 */
export const PROJECT_REQUEST_TIMEOUT_MS = 5_000;
const action = (state, allowedActions = ['retry', 'cancel']) => ({
    status: 'ACTION_REQUIRED',
    state,
    allowedActions,
});
const isAction = (value) => !!value &&
    typeof value === 'object' &&
    value.status === 'ACTION_REQUIRED';
/**
 * What to do next when the account cannot be reached, by the reason's name.
 * The hook that runs `mnemonik project ensure` relays `mnemonik auth renew`.
 */
export const accountActions = {
    not_signed_in: 'mnemonik install',
    renew: 'mnemonik auth renew',
    unreachable: 'retry',
    server_error: 'retry',
    invalid_request: 'retry',
};
/**
 * A sign-in that produced no bearer, named for what fixes it: there is none,
 * the server could not be reached or failed while renewing it, or the server
 * no longer accepts it.
 */
export function signInFailureState(failure) {
    if (failure.reason === 'family_missing')
        return 'not_signed_in';
    if (failure.reason === 'rotation_response_lost')
        return 'unreachable';
    return failure.status === 'RETRY_LATER' ? 'server_error' : 'renew';
}
const signInAction = (failure) => {
    const state = signInFailureState(failure);
    return action(state, [accountActions[state] ?? 'retry']);
};
export class ServerActionRequiredError extends Error {
    result;
    constructor(result) {
        super(result.state);
        this.result = result;
        this.name = 'ServerActionRequiredError';
    }
}
export function createServerTransport(options) {
    const resource = options.resource ?? process.env.MNEMONIK_API_RESOURCE ?? DEFAULT_API;
    const apiBase = (options.apiBase ?? resource).replace(/\/$/u, '');
    const fetchImpl = options.fetch ?? fetch;
    const credentials = options.credentials ?? createCliCredentials();
    const getCliBearer = options.getCliBearer ?? createCliAuth({ resource, fetch: fetchImpl, credentials }).getCliBearer;
    /** This request's time: its own bound, cut to what the deadline leaves (0: send nothing). */
    const requestBudget = () => Math.max(0, Math.min(options.requestTimeoutMs ?? PROJECT_REQUEST_TIMEOUT_MS, (options.deadline ?? Infinity) - Date.now()));
    const rotation = {
        async rotateCli(current) {
            const response = await fetchImpl(`${current.issuer.replace(/\/$/u, '')}/oauth/token`, {
                method: 'POST',
                headers: { 'content-type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({
                    grant_type: 'refresh_token',
                    client_id: current.clientId,
                    refresh_token: current.refreshToken,
                    resource,
                }),
                // A timeout throws: the credential adapter treats it as a lost response.
                signal: AbortSignal.timeout(Math.max(1, requestBudget())),
            });
            return {
                status: response.status,
                body: (await response.json().catch(() => ({}))),
                ...(response.headers.has('retry-after')
                    ? { retryAfterMs: Number(response.headers.get('retry-after')) * 1_000 }
                    : {}),
            };
        },
    };
    const request = async (method, path, payload, suppliedBearer) => {
        const firstBearer = suppliedBearer ?? (await getCliBearer());
        if (typeof firstBearer !== 'string')
            return signInAction(firstBearer);
        const send = async (bearer) => {
            const budget = requestBudget();
            if (budget <= 0)
                return { status: 503, body: action('unreachable') };
            try {
                const response = await fetchImpl(`${apiBase}${path}`, {
                    signal: AbortSignal.timeout(budget),
                    method,
                    headers: {
                        authorization: `Bearer ${bearer}`,
                        ...(payload ? { 'content-type': 'application/json' } : {}),
                    },
                    ...(payload ? { body: JSON.stringify(payload) } : {}),
                });
                return {
                    status: response.status,
                    body: (await response.json().catch(() => ({}))),
                };
            }
            catch {
                return { status: 503, body: action('unreachable') };
            }
        };
        const first = await send(firstBearer);
        if (first.status !== 401)
            return first;
        const refreshed = await credentials.rotateCli(rotation);
        if (!('accessToken' in refreshed))
            return signInAction(refreshed);
        const second = await send(refreshed.accessToken);
        return second.status === 401 ? signInAction({ reason: 'protected_unauthorized' }) : second;
    };
    const bodyOrAction = (response) => {
        if (isAction(response))
            return response;
        if (isAction(response.body))
            return response.body;
        if (response.status >= 200 && response.status < 300)
            return response.body;
        return action(typeof response.body.state === 'string'
            ? response.body.state
            : response.status >= 500
                ? 'server_error'
                : 'request_refused');
    };
    const setup = {
        async issueSetupRequest(input) {
            const context = await options.issueContext(input);
            const result = bodyOrAction(await request('POST', '/api/v1/project-setup/issue', {
                ...context,
                ...(input.replace ? { replace: true } : {}),
                ...(options.requestId ? { requestId: options.requestId } : {}),
            }));
            return result;
        },
        async consumeSetupRequest(input) {
            return bodyOrAction(await request('POST', '/api/v1/project-setup/consume', input));
        },
    };
    const accountContext = async (bearer) => {
        const result = bodyOrAction(await request('GET', '/api/v1/project-setup/default-owner', undefined, bearer));
        if (isAction(result))
            throw new ServerActionRequiredError(result);
        if (typeof result.userId !== 'string' ||
            typeof result.deviceInstallationId !== 'string' ||
            !(result.owner === 'personal' ||
                (!!result.owner &&
                    typeof result.owner === 'object' &&
                    typeof result.owner.teamId === 'string')))
            throw new ServerActionRequiredError(action('invalid_server_result'));
        return result;
    };
    return {
        ...setup,
        getCliBearer,
        credentials,
        accountContext,
        async getDefaultOwner(bearer) {
            return (await accountContext(bearer)).owner;
        },
        async readProjectState(projectId, bearer, localFingerprint) {
            const result = bodyOrAction(await request('GET', `/api/v1/project-setup/project-state?projectId=${encodeURIComponent(projectId)}`, undefined, bearer));
            if (isAction(result))
                throw new ServerActionRequiredError(result);
            if (typeof result.state !== 'string' ||
                !['access', 'archived', 'deleted', 'suspended', 'not_found'].includes(result.state))
                throw new ServerActionRequiredError(action('invalid_server_result'));
            const serverFingerprint = result.repositoryFingerprint;
            const mismatch = result.state === 'access' &&
                !!serverFingerprint &&
                !!localFingerprint &&
                (serverFingerprint.algorithmVersion !== localFingerprint.algorithmVersion ||
                    serverFingerprint.hash !== localFingerprint.hash);
            return { state: mismatch ? 'mismatch' : result.state };
        },
    };
}
//# sourceMappingURL=server.js.map