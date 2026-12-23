import type { Readable } from 'node:stream';
import type { Output } from '../output.js';
import type { JournalData } from '../install/journal.js';
import type { LaunchHost } from '../install/adapters.js';
export interface JourneyValues {
    scannerFailureMessage?: string;
    total?: number | null;
    completed?: number | null;
    skipped?: string;
    remaining?: number;
    reason?: string;
    action?: string;
    hosts?: readonly LaunchHost[];
    /** False when no coding tool could be set up. */
    installed?: boolean;
}
export interface SetupItem {
    value: string;
    label: string;
    checked: boolean;
}
export declare const completedStep: (step: number, text: string) => string;
export declare const completedLine: (text: string) => string;
export declare const INSTALLATION_STOPPED = "Installation stopped.";
export declare const SCANNER_FAILURE_MESSAGE = "Background indexing could not be started.";
export declare const SCANNER_RETRY_MESSAGE = "Run mnemonik install to try again.";
export declare const ADD_ANOTHER_FOLDER = "To connect a folder somewhere else, run mnemonik add <folder>.";
/** Step 4's spinner while the browser approval of the project folders is pending. */
export declare const APPROVAL_WAITING = "Waiting for approval";
export declare const stepProgress: (output: Output, interactive: boolean, text: string) => {
    complete(result: string): void;
    stop(): void;
};
export declare function renderSetup(items: SetupItem[], output: Output, cursor?: number): number;
export declare function renderNoSupportedEditors(output: Output): void;
export declare function editorAuthorizationRows(hosts?: JourneyValues['hosts']): string[];
/** Browser-owned account, CLI and scanner choices are announced, never duplicated here. */
export declare function renderJourney(screen: string, output: Output, v?: JourneyValues): number;
/** The step an unfinished joined install had reached, read from its journal. */
export declare function interruptedStep(data: Pick<JournalData, 'hostRequest' | 'hostRuns' | 'phase' | 'components'>): number;
export declare function renderInterrupted(output: Output, data?: Parameters<typeof interruptedStep>[0]): void;
export declare function renderRollbackResult(removed: boolean, output: Output): void;
interface SignalSource {
    on(event: 'SIGINT' | 'SIGHUP', listener: () => void): unknown;
    off(event: 'SIGINT' | 'SIGHUP', listener: () => void): unknown;
    emit?(event: 'SIGINT' | 'SIGHUP'): boolean;
}
export declare function journeyAnswers(input: Readable, output?: Pick<Output, 'line' | 'write' | 'inputPrefix'>, options?: {
    interrupt?: (signal: 'SIGINT' | 'SIGHUP') => void;
    signals?: SignalSource;
}): {
    choose(choices: string[], fallback?: number): Promise<string>;
    checklist(items: SetupItem[]): Promise<"Back" | "Cancel" | {
        selected: string[];
    }>;
    text(): Promise<string | undefined>;
    close(): void;
};
export {};
//# sourceMappingURL=journey.d.ts.map