import type { GrantStatus } from '../auth/status.js';
export declare const COMPANION_QUESTION = "Add Mnemonik Companion to Hermes Agent? It gives Hermes a lasting memory of you, across your chats and apps. Your plan includes it.";
export declare const ADD_COMPANION = "Add Companion";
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
export declare function chooseCompanion(choice: CompanionChoice): Promise<{
    add: boolean;
    notice?: string;
}>;
//# sourceMappingURL=companion.d.ts.map