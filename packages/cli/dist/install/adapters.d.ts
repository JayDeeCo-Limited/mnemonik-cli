import type { Verified } from '../runtime/store.js';
import type { AdapterDependencies, AdapterWriter, Grant, HostAdapter, HostName, HostPlan, Inspection, Target } from '@mnemonik/shared';
export type { AdapterDependencies, AdapterWriter, FileChange, Grant, HostAdapter, HostName, HostPlan, Inspection, Target, } from '@mnemonik/shared';
export declare const launchHosts: readonly ['claude-code', 'codex', 'cursor', 'antigravity', 'hermes'];
export type LaunchHost = (typeof launchHosts)[number];
export declare const hostOrder: readonly ["claude-code", "codex", "cursor", "antigravity", "hermes"];
export declare const launchHostLabels: {
    readonly 'claude-code': 'Claude Code';
    readonly codex: 'Codex';
    readonly cursor: 'Cursor';
    readonly antigravity: 'Antigravity';
    readonly hermes: 'Hermes Agent';
};
export type HostPackageImports = {
    [H in LaunchHost]: (runtime: Verified) => Promise<{
        createHostAdapter(deps?: AdapterDependencies): HostAdapter;
    }>;
};
export declare const hostPackageImports: HostPackageImports;
export declare class SimulatedHostAdapter implements HostAdapter {
    readonly name: HostName;
    readonly declaration: Omit<HostPlan, 'changes'> & {
        path: string;
        content: Buffer;
    };
    readonly supportsRevoke: boolean;
    grant?: Grant;
    authenticatedTools: boolean;
    launches: number;
    revoked: string[];
    revokeAction: string;
    constructor(name: HostName, declaration: Omit<HostPlan, 'changes'> & {
        path: string;
        content: Buffer;
    }, supportsRevoke?: boolean);
    detect(): Promise<{
        supported: boolean;
        version: string;
    }>;
    capabilities(): {
        scopes: string[];
        components: Target['component'][];
        nativeConnect: boolean;
        revoke: boolean;
    };
    inspect(): Promise<Inspection>;
    plan(): Promise<{
        staging: 'inactive' | 'additive';
        requestedScope: string;
        effectiveScope: string;
        version: string;
        artifactDigest: string;
        path: string;
        content: Buffer;
        changes: {
            path: string;
            content: Buffer<ArrayBufferLike>;
        }[];
    }>;
    install(writer: AdapterWriter): Promise<void>;
    update(writer: AdapterWriter): Promise<void>;
    repair(writer: AdapterWriter): Promise<void>;
    launch(): Promise<string>;
    verify(): Promise<Inspection>;
    uninstall(writer: AdapterWriter): Promise<void>;
    revoke(grant: Grant): Promise<boolean>;
}
/** The folder Hermes keeps everything in: HERMES_HOME, or the place it picks itself. */
export declare function hermesRoot(home: string, env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform): string;
/**
 * The home folder of the Hermes profile in use, found as `hermes` finds it: a
 * folder under `profiles/` named by HERMES_HOME is taken as given; any other
 * home follows `active_profile`, the profile the person last switched to.
 */
export declare function hermesHome(home: string, env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform): string;
/** Locations shared by read-only discovery and local connection diagnostics. */
export declare function userEditorFiles(home: string, env?: NodeJS.ProcessEnv): {
    'claude-code': {
        hooks: string;
        mcp: string;
    };
    codex: {
        hooks: string;
        mcp: string;
    };
    cursor: {
        hooks: string;
        mcp: string;
    };
    antigravity: {
        hooks: string;
        mcp: string;
    };
    hermes: {
        hooks: string;
        mcp: string;
    };
};
//# sourceMappingURL=adapters.d.ts.map