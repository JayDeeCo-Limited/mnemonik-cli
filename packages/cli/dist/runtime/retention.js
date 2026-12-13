import { withLock } from '@mnemonik/local-setup';
import { missing, versionName } from '@mnemonik/shared/hook-runtime';
import { randomUUID } from 'node:crypto';
import { lstat, readdir, rename, rmdir, unlink } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bytesAt, interrupted } from '../install/journal.js';
import { readOwnership } from '../install/ownership.js';
import { scannerReceipt } from '../scanner/control.js';
import { newerVersion } from './bootstrap.js';
import { hash } from './store.js';
// Let an invocation finish even during a run of same-day releases. A normal
// update adds at most one version per component. Two retirements let an old
// installation catch up without a single update reading years of releases.
const RECENT_MS = 24 * 60 * 60 * 1000;
const PER_UPDATE = 2;
function distributed({ manifest: m }) {
    if (m.artifact === 'scanner')
        return m.source.kind === 'release' && !!m.signer;
    const pkg = m.artifact === 'cli' ? 'cli' : m.artifact + '-hooks';
    return (m.source.kind === 'npm' &&
        m.entry ===
            `node_modules/@mnemonik/${pkg}/dist/${m.artifact === 'cli' ? 'router' : 'hook'}.js` &&
        Array.isArray(m.source.packages) &&
        m.source.packages.some((p) => p?.name === '@mnemonik/' + pkg &&
            p.version === m.version &&
            p.tarball?.startsWith('https://registry.npmjs.org/')));
}
async function scannerPins(state, base) {
    const receipt = await scannerReceipt(state);
    if (!receipt?.snapshot.version || receipt.snapshot.devReleaseSource)
        return;
    const keep = [versionName(receipt.snapshot.version)];
    const binary = receipt.snapshot.supervisor?.binaryPath;
    if (binary)
        keep.push(relative(base, binary).split(sep)[0] ?? '');
    const pending = await readdir(join(state, 'scanner/service-replacement')).catch((error) => {
        if (missing(error))
            return [];
        throw error;
    });
    return pending.every((name) => name === 'result.json') ? keep : undefined;
}
async function retire(store, verified, unchanged) {
    const { directory, manifest, reference } = verified;
    const { artifact } = manifest;
    const { state } = store;
    const parents = new Set();
    const names = Object.keys(manifest.files);
    for (const name of names) {
        for (let i = name.indexOf('/'); i >= 0; i = name.indexOf('/', i + 1))
            parents.add(name.slice(0, i));
    }
    // The runtime reader permits extra empty folders. Leave them intact too.
    const entries = await readdir(directory, { recursive: true, withFileTypes: true });
    if (entries.length !== names.length + parents.size + 1)
        return false;
    // Verification, reading old journals and unlinking files can each take
    // longer than the installer's lock timeout. Hold the locks for the final
    // checks and a same-directory rename only. Yield to any running install.
    const retired = join(dirname(directory), '.retired-' + randomUUID());
    const moved = await store.withMutationLock(artifact, (assertMutation) => withLock(join(state, 'install-owner.json'), 0, async (assertInstall) => {
        if (!(await unchanged()))
            return;
        const move = async () => {
            if (hash(await store.bytes(join(directory, 'manifest.json'))) !== reference.manifestSha256)
                return false;
            await assertInstall();
            await assertMutation();
            await rename(directory, retired);
            return true;
        };
        if (artifact !== 'scanner')
            return move();
        // macOS can stage a replacement before publishing a new pointer.
        return withLock(join(state, 'scanner/replace'), 0, (assertReplace) => withLock(join(state, 'scanner/enable'), 0, async (assertEnable) => {
            const pins = await scannerPins(state, dirname(directory));
            if (!pins || pins.includes(reference.version))
                return;
            await assertReplace();
            await assertEnable();
            return move();
        }));
    }));
    if (!moved)
        return moved;
    // Never recursively remove a tree. Unexpected files stay in place.
    for (const name of names)
        await unlink(join(retired, name));
    for (const dir of [...parents].sort((a, b) => b.length - a.length))
        await rmdir(join(retired, dir));
    await unlink(join(retired, 'manifest.json'));
    await rmdir(retired);
    return true;
}
export async function pruneRuntimeVersions(store, artifacts) {
    const { state } = store;
    if (!artifacts.length || process.env.MNEMONIK_DEV_RELEASE_DIR)
        return 0;
    await store.inspect(state, true);
    const generation = async () => (await bytesAt(join(state, 'install-owner.json')))?.toString();
    const installation = await generation();
    const ownership = await readOwnership(state);
    if (ownership.devReleaseSource || (await interrupted(state)).length)
        return 0;
    let removed = 0;
    for (const artifact of new Set(artifacts)) {
        const pointer = store.pointerPath(artifact);
        const base = dirname(pointer);
        const original = await store.bytes(pointer).catch((error) => {
            if (missing(error))
                return undefined;
            throw error;
        });
        if (!original)
            continue;
        const { current, previous } = JSON.parse(original.toString());
        if (!previous)
            continue;
        for (const ref of [current, previous]) {
            const path = join(base, versionName(ref.version), 'manifest.json');
            if (hash(await store.bytes(path)) !== ref.manifestSha256)
                throw new Error('runtime_pointer_manifest_mismatch');
        }
        const keep = new Set();
        for (const target of ownership.targets) {
            if (target.host !== artifact)
                continue;
            keep.add(versionName(target.version));
            if (target.previous)
                keep.add(versionName(target.previous.version));
        }
        if (artifact !== 'scanner' && artifact !== 'cli' && !keep.size)
            continue;
        for (const entry of [fileURLToPath(import.meta.url), process.argv[1]]) {
            if (entry)
                keep.add(relative(base, entry).split(sep)[0] ?? '');
        }
        if (artifact === 'scanner') {
            const pins = await scannerPins(state, base);
            if (!pins)
                continue;
            for (const pin of pins)
                keep.add(pin);
        }
        let retired = 0;
        for (const entry of await readdir(base, { withFileTypes: true })) {
            const version = entry.name;
            if (!entry.isDirectory() ||
                !/^\d+\.\d+\.\d+$/.test(version) ||
                keep.has(version) ||
                !newerVersion(current.version, version) ||
                !newerVersion(previous.version, version))
                continue;
            const directory = join(base, version);
            const before = await lstat(directory);
            if (!before.isDirectory() || Date.now() - before.mtimeMs < RECENT_MS)
                continue;
            const bytes = await store.bytes(join(directory, 'manifest.json')).catch(() => undefined);
            if (!bytes)
                continue;
            const verified = await store
                .verifyRetainedRuntime(artifact, { version, manifestSha256: hash(bytes) })
                .catch(() => undefined);
            if (!verified || !distributed(verified))
                continue;
            const moved = await retire(store, verified, async () => {
                const now = await lstat(directory);
                return (now.isDirectory() &&
                    now.ino === before.ino &&
                    now.dev === before.dev &&
                    now.ctimeMs === before.ctimeMs &&
                    (await store.bytes(pointer)).equals(original) &&
                    (await generation()) === installation &&
                    JSON.stringify(await readOwnership(state)) === JSON.stringify(ownership));
            });
            // A changed install invalidates the whole snapshot, including other components.
            if (moved === undefined)
                return removed;
            if (!moved)
                continue;
            removed++;
            if (++retired === PER_UPDATE)
                break;
        }
    }
    return removed;
}
//# sourceMappingURL=retention.js.map