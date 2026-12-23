export interface Digest {
    algorithmVersion: 1;
    hash: string;
}
export type Owner = 'personal' | {
    teamId: string;
};
/** Wire types mirror src/agent/projectSetup.ts, without importing server runtime. */
export interface SetupRequired {
    status: 'project_setup_required';
    state: string;
    allowedActions: string[];
    candidates?: Array<{
        projectId: string;
        displayName: string;
    }>;
    requestId?: string;
    expiresAt?: string;
    manualAction?: 'project_init' | 'project_setup';
}
export interface ActionRequired {
    status: 'ACTION_REQUIRED';
    state: string;
    allowedActions: string[];
    [key: string]: unknown;
}
export interface Evidence {
    deviceRootContext: Digest;
    repositoryFingerprint: Digest | null;
}
export interface ConsumeInput extends Evidence {
    requestId: string;
    action: 'create' | 'link' | 'restore';
    projectId?: string;
    operationId?: string;
    displayName?: string;
    owner?: Owner;
    confirmCandidate?: string;
}
export type Complete = {
    status: 'complete';
    projectId: string;
    displayName: string;
};
export interface SetupTransport {
    /** POST /api/v1/project-setup/issue; caller supplies OAuth, never this package. */
    issueSetupRequest(input: Evidence & {
        projectId?: string;
        replace?: true;
    }): Promise<SetupRequired | ActionRequired | Complete>;
    /** POST /api/v1/project-setup/consume; caller supplies OAuth, never this package. */
    consumeSetupRequest(input: ConsumeInput): Promise<Complete | ActionRequired>;
}
export interface EnsureOptions {
    cwd: string;
    owner?: Owner;
    allowCreate: boolean;
    /** What a new project is called; the folder's name by default. */
    displayName?: string;
    /** Act on exactly `cwd`, not the project it sits in: init, link or setup of a named folder. */
    namedRoot?: true;
    intent?: {
        action: 'link';
        projectId: string;
        replace?: true;
    };
    /** One explicit link only. Keep approval out of the journaled intent. */
    confirmedMismatch?: {
        root: string;
        fingerprint: Digest;
    };
    ignore?: true;
    clearIgnore?: true;
}
/** Interactive stage only. A missing project ID is a proposal to create. */
export type ConfirmSetupPlan = (plan: {
    root: string;
    projectId?: string;
    displayName?: string;
}) => Promise<boolean>;
export type SetupResult = ActionRequired | SetupRequired | {
    status: 'done' | 'staged' | 'rolled_back' | 'ignored';
    operationId: string;
    root: string;
    projectId?: string;
    retainedRemoteUUID?: string;
    permissionStatus: 'private' | 'acl_pending';
} | SetupCancelled;
/**
 * A cancelled setup: the folder's notes are gone, and the identity file is back
 * to its earlier bytes when an unfinished setup had already written it.
 */
export interface SetupCancelled {
    status: 'cancelled';
    root: string;
    /** False when nothing was waiting for the folder. */
    cleared: boolean;
    /** True when the identity file was put back as it was before the setup. */
    restored: boolean;
    /** A project the server had already reserved for the folder; it is kept. */
    retainedRemoteUUID?: string;
}
export declare const actionRequired: (state: string) => ActionRequired;
//# sourceMappingURL=contracts.d.ts.map