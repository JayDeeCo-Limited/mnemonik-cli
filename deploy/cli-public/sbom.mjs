import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import process from 'node:process';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';

// Resolve each edge from its consumer. A top-level install may be for an
// unrelated tool. Both the scanner and its inventory need this same graph.
export function runtimePackages(workspace, root = process.cwd()) {
  const repo = realpathSync(root);
  const packages = new Map();
  const visit = (source, name) => {
    const directory = realpathSync(source);
    if (
      !directory.startsWith(repo + sep) ||
      (!name.startsWith('@mnemonik/') && relative(source, directory) !== '')
    )
      throw Error(`Unexpected runtime package location for ${name}`);
    const pkg = JSON.parse(readFileSync(join(directory, 'package.json')));
    if (pkg.name !== name) throw Error(`Expected ${name} at ${directory}`);
    const previous = packages.get(name);
    if (previous) {
      if (previous.pkg.version !== pkg.version)
        throw Error(`SBOM needs nested versions for ${name}`);
      return;
    }
    packages.set(name, { directory, pkg });
    for (const dependency of Object.keys(pkg.dependencies ?? {})) {
      let parent = directory;
      while (!existsSync(join(parent, 'node_modules', dependency, 'package.json'))) {
        if (parent === repo || dirname(parent) === parent)
          throw Error(`Missing SBOM dependency ${dependency}`);
        parent = dirname(parent);
      }
      visit(join(parent, 'node_modules', dependency), dependency);
    }
  };
  visit(join(repo, 'packages', workspace), `@mnemonik/${workspace}`);
  return packages;
}

// Give npm only the shipped dependency closure. Preserve deterministic CLI output.
export function sbom(workspace) {
  const scratch = mkdtempSync(join(tmpdir(), 'mnemonik-sbom-'));
  try {
    for (const [name, { pkg }] of runtimePackages(workspace)) {
      const target =
        name === `@mnemonik/${workspace}` ? scratch : join(scratch, 'node_modules', name);
      delete pkg.devDependencies;
      delete pkg.scripts;
      mkdirSync(target, { recursive: true });
      writeFileSync(join(target, 'package.json'), JSON.stringify(pkg));
    }
    const document = JSON.parse(
      execFileSync(
        process.platform === 'win32' ? 'npm.cmd' : 'npm',
        ['sbom', '--sbom-format=cyclonedx', '--omit=dev'],
        { cwd: scratch, shell: process.platform === 'win32' }
      )
    );
    // The CLI is rebuilt before publish and must match the signed tarball integrity.
    // CycloneDX permits omitting these per-build values.
    if (workspace === 'cli') {
      delete document.serialNumber;
      delete document.metadata.timestamp;
    }
    document.metadata.component.name = `@mnemonik/${workspace}`;
    if (workspace === 'scanner')
      document.components.push({
        type: 'application',
        name: 'node',
        version: process.versions.node,
        'bom-ref': `node@${process.versions.node}`,
        licenses: [{ license: { id: 'MIT' } }],
      });
    if (workspace === 'scanner')
      for (const name of readdirSync('packages/shared/wasm')) {
        document.components.push({
          type: 'file',
          name,
          'bom-ref': `grammar:${name}`,
          hashes: [
            {
              alg: 'SHA-256',
              content: createHash('sha256')
                .update(readFileSync(`packages/shared/wasm/${name}`))
                .digest('hex'),
            },
          ],
          properties: [
            {
              name: 'mnemonik:license-evidence',
              value: 'Version and license not recorded by existing grammar vendoring script',
            },
          ],
        });
      }
    return Buffer.from(JSON.stringify(document, null, 2) + '\n');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
