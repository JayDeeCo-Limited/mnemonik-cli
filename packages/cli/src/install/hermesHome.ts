import type { SetupResult } from '@mnemonik/local-setup';
import {
  answerCommands,
  folderRefusalMessage,
  projectLimitMessage,
  type ProjectExecutor,
} from '../project.js';
import { hermesProjectName } from '../project/eligibility.js';
import type { RepositoryOutcome } from './journey.js';

export interface HermesHomeOptions {
  /** The home folder of the Hermes profile being set up. */
  folder: string;
  executor: ProjectExecutor;
  /** The account's projects, asked for only when no more fit in the plan. */
  projects: () => Promise<{ id: string; name: string }[]>;
  /** Puts a choice to the person. Absent when nobody is at the terminal. */
  choose?: (title: string, choices: string[]) => Promise<string | undefined>;
}

/** More than this is a list to look through, not a choice to make in an installer. */
const MOST_CHOICES = 9;
export const HERMES_UPGRADE = 'Upgrade for a separate project';

/**
 * Gives Hermes its home project: where memories go from a chat that is in no
 * project folder. It is one of the account's projects, so when the plan has no
 * room for another the person chooses: share one they have, or upgrade.
 */
export async function connectHermesHome(options: HermesHomeOptions): Promise<RepositoryOutcome> {
  const { folder, executor } = options;
  const base = {
    cwd: folder,
    allowCreate: true,
    namedRoot: true as const,
    displayName: hermesProjectName(folder),
  };
  const outcome = (result: SetupResult): RepositoryOutcome =>
    result.status === 'done'
      ? {
          folder,
          outcome: 'connected',
          ...(result.projectId ? { projectId: result.projectId } : {}),
        }
      : refused('state' in result ? String(result.state) : result.status);
  const refused = (reason: string, action?: string): RepositoryOutcome => ({
    folder,
    outcome: 'not_connected',
    reason,
    action: action ?? folderRefusalMessage(reason, folder)[1] ?? '',
  });

  const first = await executor.ensureProject(base);
  const limit = projectLimitMessage(first, folder);
  if (!limit) return outcome(first);

  const projects = await options.projects().catch(() => []);
  const upgrade = `Upgrade your plan in the Mnemonik web console, then run: mnemonik project init ${folder}`;
  if (!options.choose || !projects.length || projects.length > MOST_CHOICES) {
    const [only] = projects.length === 1 ? projects : [];
    const share = answerCommands(['link'], folder, {
      candidates: [{ projectId: only?.id ?? '<project id>' }],
    })[0]?.command;
    return refused(
      'project_limit_reached',
      `${limit[0]} To share ${only ? `the project ${only.name}` : 'one of your projects'} with Hermes, run: ${share}. For a separate project, upgrade your plan in the Mnemonik web console, then run: mnemonik project init ${folder}`
    );
  }
  const shares = projects.map((project) => ({
    projectId: project.id,
    label: `Share ${project.name}`,
  }));
  const answer = await options.choose(
    `Hermes needs a project for chats outside your project folders. ${
      projects.length === 1
        ? `Your plan includes one project, and ${projects[0]?.name} uses it.`
        : `Your plan has no room for another project.`
    }`,
    [...shares.map(({ label }) => label), HERMES_UPGRADE]
  );
  const chosen = shares.find(({ label }) => label === answer);
  if (!chosen) return refused('project_limit_reached', upgrade);
  return outcome(
    await executor.ensureProject({
      ...base,
      intent: { action: 'link', projectId: chosen.projectId },
    })
  );
}
