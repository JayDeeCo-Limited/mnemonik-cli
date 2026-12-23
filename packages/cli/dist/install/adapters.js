import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { basename, dirname, join, resolve } from 'node:path';
import { bytesAt } from './journal.js';
export const launchHosts = ['claude-code', 'codex', 'cursor', 'antigravity', 'hermes'];
export const hostOrder = launchHosts;
export const launchHostLabels = {
    'claude-code': 'Claude Code',
    codex: 'Codex',
    cursor: 'Cursor',
    antigravity: 'Antigravity',
    hermes: 'Hermes Agent',
};
// The caller supplies a freshly verified store result, never an npm cache path.
const loadAdapter = (runtime) => import(pathToFileURL(join(dirname(runtime.entry), 'adapter.js')).href);
export const hostPackageImports = {
    'claude-code': loadAdapter,
    codex: loadAdapter,
    cursor: loadAdapter,
    antigravity: loadAdapter,
    hermes: loadAdapter,
};
export class SimulatedHostAdapter {
    name;
    declaration;
    supportsRevoke;
    grant;
    authenticatedTools = true;
    launches = 0;
    revoked = [];
    revokeAction;
    constructor(name, declaration, supportsRevoke = true) {
        this.name = name;
        this.declaration = declaration;
        this.supportsRevoke = supportsRevoke;
        this.revokeAction = `Open ${name} connection settings and revoke the Mnemonik connection.`;
    }
    async detect() {
        return { supported: true, version: 'simulated' };
    }
    capabilities() {
        return {
            scopes: ['user', 'project'],
            components: ['hooks', 'mcp'],
            nativeConnect: true,
            revoke: this.supportsRevoke,
        };
    }
    async inspect() {
        return {
            authenticatedTools: this.authenticatedTools,
            grant: this.grant,
            declarationPresent: (await bytesAt(this.declaration.path)) !== null,
        };
    }
    async plan() {
        return {
            ...this.declaration,
            changes: [{ path: this.declaration.path, content: this.declaration.content }],
        };
    }
    async install(writer) {
        for (const change of (await this.plan()).changes)
            await writer.stage(change);
    }
    async update(writer) {
        await this.install(writer);
    }
    async repair(writer) {
        await this.install(writer);
    }
    async launch() {
        this.launches++;
        return '';
    }
    async verify() {
        return this.inspect();
    }
    async uninstall(writer) {
        await writer.stage({ path: this.declaration.path, content: Buffer.from('{}\n') });
    }
    async revoke(grant) {
        if (!this.supportsRevoke)
            return false;
        this.revoked.push(grant.id);
        this.grant = undefined;
        return true;
    }
}
/** The folder Hermes keeps everything in: HERMES_HOME, or the place it picks itself. */
export function hermesRoot(home, env = process.env, platform = process.platform) {
    return resolve(env.HERMES_HOME?.trim() ||
        (platform === 'win32'
            ? join(env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local'), 'hermes')
            : join(home, '.hermes')));
}
/**
 * The home folder of the Hermes profile in use, found as `hermes` finds it: a
 * folder under `profiles/` named by HERMES_HOME is taken as given; any other
 * home follows `active_profile`, the profile the person last switched to.
 */
export function hermesHome(home, env = process.env, platform = process.platform) {
    const root = hermesRoot(home, env, platform);
    if (basename(dirname(root)) === 'profiles')
        return root;
    let profile = '';
    try {
        profile = readFileSync(join(root, 'active_profile'), 'utf8').trim();
    }
    catch {
        /* No profile was ever chosen. */
    }
    return /^[A-Za-z0-9][\w-]*$/u.test(profile) && profile !== 'default'
        ? join(root, 'profiles', profile)
        : root;
}
/** Locations shared by read-only discovery and local connection diagnostics. */
export function userEditorFiles(home, env = process.env) {
    const profile = env.CLAUDE_CONFIG_DIR?.trim();
    const claude = profile ? resolve(profile) : join(home, '.claude');
    const codex = resolve(env.CODEX_HOME?.trim() || join(home, '.codex'));
    const hermes = hermesHome(home, env);
    const gemini = resolve(env.GEMINI_HOME?.trim() || join(home, '.gemini'));
    return {
        'claude-code': {
            hooks: join(claude, 'settings.json'),
            mcp: join(profile ? claude : home, '.claude.json'),
        },
        codex: { hooks: join(codex, 'hooks.json'), mcp: join(codex, 'config.toml') },
        cursor: { hooks: join(home, '.cursor', 'hooks.json'), mcp: join(home, '.cursor', 'mcp.json') },
        antigravity: {
            hooks: join(gemini, 'config', 'hooks.json'),
            mcp: join(gemini, 'config', 'mcp_config.json'),
        },
        hermes: {
            hooks: join(hermes, 'plugins', 'mnemonik', 'mnemonik.json'),
            mcp: join(hermes, 'config.yaml'),
        },
    };
}
//# sourceMappingURL=adapters.js.map