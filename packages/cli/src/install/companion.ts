import type { GrantStatus } from '../auth/status.js';

export const COMPANION_QUESTION =
  'Add Mnemonik Companion to Hermes Agent? It gives Hermes a lasting memory of you, across your chats and apps. Your plan includes it.';
export const ADD_COMPANION = 'Add Companion';
const COMPANION_NOT_IN_PLAN =
  'Mnemonik Companion was not added. It is included in paid plans only.';
const COMPANION_NEEDS_HERMES =
  'Mnemonik Companion was not added. The installer adds it to Hermes Agent only, which was not chosen.';

export interface CompanionChoice {
  /** The person named it with --components. */
  requested: boolean;
  /** Hermes Agent is one of the coding tools being set up. */
  hermes: boolean;
  /** It is already part of this installation. */
  installed: boolean;
  /** The account's sign-ins, with whether its plan includes Companion. */
  account(): Promise<GrantStatus | undefined>;
  /** Absent when nobody is there to answer, or the run was told what to set up. */
  ask?(question: string, choices: string[]): Promise<string | undefined>;
}

/**
 * Whether this run adds Mnemonik Companion to Hermes. It is a separate product
 * that comes with paid plans, so it is offered only to an account whose plan
 * includes it, and never added unasked. The server refuses it to any other
 * account whatever is installed here.
 */
export async function chooseCompanion(
  choice: CompanionChoice
): Promise<{ add: boolean; notice?: string }> {
  if (!choice.hermes)
    return { add: false, ...(choice.requested ? { notice: COMPANION_NEEDS_HERMES } : {}) };
  if (choice.installed) return { add: true };
  if (!choice.requested && !choice.ask) return { add: false };
  const included = (await choice.account().catch(() => undefined))?.companion;
  if (choice.requested)
    return included === false ? { add: false, notice: COMPANION_NOT_IN_PLAN } : { add: true };
  if (included !== true) return { add: false };
  return {
    add: (await choice.ask?.(COMPANION_QUESTION, [ADD_COMPANION, 'Not now'])) === ADD_COMPANION,
  };
}
