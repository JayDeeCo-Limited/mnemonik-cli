import { type ProjectExecutor } from '../project.js';
import type { RepositoryOutcome } from './journey.js';
export interface HermesHomeOptions {
    /** The home folder of the Hermes profile being set up. */
    folder: string;
    executor: ProjectExecutor;
    /** The account's projects, asked for only when no more fit in the plan. */
    projects: () => Promise<{
        id: string;
        name: string;
    }[]>;
    /** Puts a choice to the person. Absent when nobody is at the terminal. */
    choose?: (title: string, choices: string[]) => Promise<string | undefined>;
}
export declare const HERMES_UPGRADE = "Upgrade for a separate project";
/**
 * Gives Hermes its home project: where memories go from a chat that is in no
 * project folder. It is one of the account's projects, so when the plan has no
 * room for another the person chooses: share one they have, or upgrade.
 */
export declare function connectHermesHome(options: HermesHomeOptions): Promise<RepositoryOutcome>;
//# sourceMappingURL=hermesHome.d.ts.map