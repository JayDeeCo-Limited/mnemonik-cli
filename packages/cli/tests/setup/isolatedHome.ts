import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll } from 'vitest';
import './localNetworkOnly.js';

// Loaded before every CLI test file (vitest.config.ts setupFiles). The CLI
// falls back to the real home directory and the real state directory whenever a
// fixture omits `home` or `installStateDir`. On the developer's machine that
// meant runtime.test.ts read the owner's sign-in and posted this box's
// readiness to production after `update`, and scannerService.test.ts found the
// owner's own ~/.local/bin/mnemonik and refused the uninstall (18 September
// 2026). CI has neither file, so CI never saw it. Every test file now runs
// with an empty home and state directory of its own; a test that needs a
// particular path still passes it explicitly.
const home = mkdtempSync(join(tmpdir(), 'mnemonik-cli-test-home-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.MNEMONIK_STATE_DIR = join(home, 'state');
// Plain-folder identity lookup stops at HOME. A sibling temporary directory
// would walk past that boundary and could overwrite the checkout's identity.
const temporary = join(home, 'tmp');
mkdirSync(temporary);
for (const key of ['TMPDIR', 'TMP', 'TEMP']) process.env[key] = temporary;
process.env.GIT_CEILING_DIRECTORIES = home;
for (const key of [
  'MNEMONIK_HOOK_FAMILY',
  'MNEMONIK_API_KEY',
  'MNEMONIK_TOKEN',
  'DBUS_SESSION_BUS_ADDRESS',
  'SSH_AUTH_SOCK',
  // Where each coding tool keeps its stored MCP authorization (auth/claudeCodeSignIn.ts,
  // auth/codexAuthorization.ts, auth/cursorAuthorization.ts).
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_SECURESTORAGE_CONFIG_DIR',
  'CLAUDE_CODE_FORCE_WINDOWS_CREDMAN',
  'CODEX_HOME',
  'GEMINI_HOME',
  'XDG_DATA_HOME',
  'XDG_CONFIG_HOME',
])
  delete process.env[key];
delete process.env.XDG_STATE_HOME;
delete process.env.MNEMONIK_DEV_RELEASE_DIR;

// PATH is the second way a test reaches the machine: the CLI walks it for
// claude, codex and cursor. The suite's PATH is now one directory holding only
// the tools the tests spawn (node, npm, npx, git, and sh for npm scripts),
// linked from wherever the real PATH found them, so an installed editor is
// invisible and a test that needs a fake editor puts one on a PATH it owns.
// Symlinks are not portable to Windows; there the real PATH stays.
if (process.platform !== 'win32') {
  const bin = join(home, 'bin');
  mkdirSync(bin);
  const realPath = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  const locate = (name: string) =>
    name === 'node'
      ? process.execPath
      : realPath.map((dir) => join(dir, name)).find((candidate) => existsSync(candidate));
  for (const tool of ['node', 'npm', 'npx', 'git', 'sh']) {
    const target = locate(tool);
    if (!target) continue;
    if (tool === 'git') {
      // The resolver intentionally sanitizes Git's environment and also probes
      // parent repositories explicitly. Enforce both boundaries in the test
      // executable, so fixtures cannot inherit a worktree's real identity.
      const quote = (value: string) => `'${value.replace(/'/gu, `'"'"'`)}'`;
      writeFileSync(
        join(bin, tool),
        `#!/bin/sh
if [ "$1" = rev-parse ]; then
case "$(pwd -P)/" in
  ${quote(home)}/*) ;;
  *) echo 'fatal: not a git repository (test boundary)' >&2; exit 128 ;;
esac
fi
GIT_CEILING_DIRECTORIES=${quote(home)} exec ${quote(target)} "$@"
`,
        { mode: 0o700 }
      );
    } else symlinkSync(target, join(bin, tool));
  }
  // The node symlink is sufficient for npm's env lookup. Adding node's real
  // directory would expose /usr/bin/secret-tool or security again.
  process.env.PATH = bin;
}

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});
