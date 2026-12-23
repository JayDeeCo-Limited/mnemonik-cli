import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { resolveProjectIdentity } from '@mnemonik/shared';
import { connectHermesHome, HERMES_UPGRADE } from '../src/install/hermesHome.js';
import type { ProjectExecutor } from '../src/project.js';
import { evaluateRoot } from '../src/project/eligibility.js';

const folder = '/home/me/.hermes';
const one = [{ id: '11111111-1111-4111-8111-111111111111', name: 'Shop' }];
const full = {
  status: 'ACTION_REQUIRED' as const,
  state: 'project_limit_reached',
  allowedActions: [],
  limit: 1,
  tier: 'free',
};
function executor(room: boolean) {
  const ensureProject = vi.fn(async (options: { intent?: { projectId: string } }) =>
    room || options.intent
      ? {
          status: 'done',
          root: folder,
          operationId: 'o',
          projectId: options.intent?.projectId ?? 'new',
        }
      : full
  );
  return { ensureProject, use: { ensureProject } as unknown as ProjectExecutor };
}

it('gives Hermes its own project, called Hermes, and asks nothing', async () => {
  const { ensureProject, use } = executor(true);
  const choose = vi.fn();
  const projects = vi.fn();
  expect(await connectHermesHome({ folder, executor: use, projects, choose })).toEqual({
    folder,
    outcome: 'connected',
    projectId: 'new',
  });
  expect(ensureProject).toHaveBeenCalledWith(
    expect.objectContaining({ cwd: folder, displayName: 'Hermes', namedRoot: true })
  );
  expect(choose).not.toHaveBeenCalled();
  expect(projects).not.toHaveBeenCalled();
  await connectHermesHome({ folder: `${folder}/profiles/work`, executor: use, projects });
  expect(ensureProject).toHaveBeenLastCalledWith(
    expect.objectContaining({ displayName: 'Hermes (work)' })
  );
});

it('on a full plan, shares the project the person picks', async () => {
  const { ensureProject, use } = executor(false);
  const choose = vi.fn(async (_title: string, _choices: string[]) => 'Share Shop');
  const answer = await connectHermesHome({
    folder,
    executor: use,
    projects: async () => one,
    choose,
  });
  expect(choose).toHaveBeenCalledWith(
    'Hermes needs a project for chats outside your project folders. Your plan includes one project, and Shop uses it.',
    ['Share Shop', HERMES_UPGRADE]
  );
  expect(answer).toEqual({ folder, outcome: 'connected', projectId: one[0]!.id });
  expect(ensureProject).toHaveBeenLastCalledWith(
    expect.objectContaining({ intent: { action: 'link', projectId: one[0]!.id } })
  );
});

it('on a full plan, choosing to upgrade shares nothing and says what to do', async () => {
  const { ensureProject, use } = executor(false);
  const answer = await connectHermesHome({
    folder,
    executor: use,
    projects: async () => one,
    choose: async () => HERMES_UPGRADE,
  });
  expect(ensureProject).toHaveBeenCalledTimes(1);
  expect(answer).toEqual({
    folder,
    outcome: 'not_connected',
    reason: 'project_limit_reached',
    action: `Upgrade your plan in the Mnemonik web console, then run: mnemonik project init ${folder}`,
  });
});

it('with nobody at the terminal, never shares a project unasked: it names both commands', async () => {
  const { ensureProject, use } = executor(false);
  const answer = await connectHermesHome({ folder, executor: use, projects: async () => one });
  expect(ensureProject).toHaveBeenCalledTimes(1);
  expect(answer.outcome).toBe('not_connected');
  expect(answer.action).toContain(
    `mnemonik project link ${one[0]!.id} ${folder} --non-interactive --apply`
  );
  expect(answer.action).toContain(`mnemonik project init ${folder}`);
});

const homes: string[] = [];
afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});
it('lets a command connect the Hermes home but never lets indexing have it', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'hermes-root-')));
  homes.push(home);
  const root = join(home, '.hermes');
  const profile = join(root, 'profiles', 'work');
  const inside = join(root, 'memories');
  for (const path of [profile, inside]) await mkdir(path, { recursive: true });
  const decide = async (cwd: string, allowHermesHome?: true) =>
    evaluateRoot(await resolveProjectIdentity(cwd, { namedRoot: true }), {
      cwd,
      home,
      env: {},
      ...(allowHermesHome ? { allowHermesHome } : {}),
    });
  for (const path of [root, profile]) {
    expect(await decide(path)).toMatchObject({ allowed: false, reason: 'host_config_directory' });
    expect(await decide(path, true)).toMatchObject({ allowed: true, reason: 'hermes_home' });
  }
  expect(await decide(inside, true)).toMatchObject({ allowed: false });
});
