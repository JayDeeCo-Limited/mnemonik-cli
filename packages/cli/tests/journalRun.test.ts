import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { Journal, type JournalData } from '../src/install/journal.js';

// Hermes writes its own settings file. The journal keeps the original and can
// put it back, whatever Hermes wrote and however far it got.
let directory = '';
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});
const BEFORE = '# mine\nmodel: hermes-5\n';
async function staged(before: string | null) {
  directory = await mkdtemp(join(tmpdir(), 'journal-run-'));
  const path = join(directory, 'config.yaml');
  if (before !== null) await writeFile(path, before);
  const journal = new Journal(directory, {
    targets: [],
    declaredTargets: [],
    mutations: [],
    reports: [],
  } as unknown as JournalData);
  const bytes = before === null ? null : Buffer.from(before);
  const target = await journal.plan(path, bytes, { kind: 'host', host: 'hermes' });
  await journal.stage(target);
  const read = () => readFile(path, 'utf8').catch(() => null);
  return { path, journal, target, read };
}

it.each([BEFORE, null])('records what the program wrote and can undo it: %j', async (before) => {
  const { path, journal, target, read } = await staged(before);
  const written = await journal.commitRun(target, () =>
    writeFile(path, `${before ?? ''}ours: 1\n`)
  );
  expect(written?.toString()).toBe(`${before ?? ''}ours: 1\n`);
  expect(target.status).toBe('committed');
  expect((await journal.reconcile())[0]?.state).toBe('proposed');
  expect(await journal.restoreFiles()).toBe(true);
  expect(await read()).toBe(before);
});

it('undoes a program that failed halfway', async () => {
  const { path, journal, target, read } = await staged(BEFORE);
  await expect(
    journal.commitRun(target, async () => {
      await writeFile(path, `${BEFORE}half: 1\n`);
      throw new Error('hermes stopped');
    })
  ).rejects.toThrow('hermes stopped');
  expect(target.status).not.toBe('committed');
  await journal.restoreFiles();
  expect(await read()).toBe(BEFORE);
});

it("keeps the person's edits: before the run it stops, after it they stay", async () => {
  const { path, journal, target, read } = await staged(BEFORE);
  await writeFile(path, 'edited: 1\n');
  let ran = false;
  await expect(
    journal.commitRun(target, async () => {
      ran = true;
    })
  ).rejects.toThrow('File changed outside install');
  expect(ran).toBe(false);
  await writeFile(path, BEFORE);
  await journal.commitRun(target, () => writeFile(path, `${BEFORE}ours: 1\n`));
  await writeFile(path, `${BEFORE}ours: 1\nlater: 1\n`);
  await journal.restoreFiles();
  expect(await read()).toBe(`${BEFORE}ours: 1\nlater: 1\n`);
  expect(journal.data.reports).toEqual([`rollback_kept_file: ${path}`]);
});
