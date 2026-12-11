export { AMBIENT_ITEM_POINTER_SOURCE } from './ambientPointer.js';
export type ContextBudgetUnits = 'characters' | 'utf8-bytes';
export declare const REFLEX_NOTE_BUDGET_BYTES: {
    readonly claude_code: 6000;
    readonly codex: 6000;
    readonly cursor: 6000;
    readonly grok: 6000;
    readonly vscode: 6000;
    readonly antigravity: 6000;
};
export interface ContextBudgetItem {
    /** Exact text emitted when the item fits in full. */
    text: string;
    /** Stable envelope name used for diagnostics only. Never emitted as a retrieval stub. */
    name: string;
    /** Memory identity when this item is one pointer-terminated memory precis. */
    memoryId?: string;
    /** Memory identities when one rendered envelope represents several memories. */
    memoryIds?: readonly string[];
    /** Exact server-side call that can retrieve this emission after it is shed. */
    retrievalRoute?: string;
}
export type ContextBudgetPiece = string | ContextBudgetItem;
export interface BudgetedContextFit {
    value: string;
    fullyDeliveredItems: number;
    /** Index of the one memory item whose head was delivered, when present. */
    partialItemIndex: number | null;
    /** Units delivered from the partial memory item, excluding its marker. */
    partialUnitsDelivered: number;
}
/** Measure rendered context in the host's native budget unit. */
export declare function measureContext(text: string, units?: ContextBudgetUnits): number;
/**
 * The items as one block reads them: no later-memory marker names a memory
 * another item of the same block carries (ambientPointer.ts
 * withoutMarkersNamingCarried). Items it leaves alone are the same objects.
 */
export declare function withoutCarriedMarkers(items: readonly ContextBudgetItem[], alongside?: readonly ContextBudgetItem[]): ContextBudgetItem[];
/**
 * Compose ordered items within a fixed budget. Full items are emitted exactly;
 * the first item that does not fit and every later item are shed. The first
 * shed memory keeps a bounded head plus its retrieval marker; later shed items
 * share one trailing marker containing only their explicit retrieval routes.
 * Items without a route leave no agent-visible stub.
 *
 * First, a later-memory marker that names a memory another item carries is
 * dropped ({@link withoutCarriedMarkers}): the block is where that can be seen.
 *
 * Before anything is shed, the later-memory markers go (ambientPointer.ts
 * RECALL_LATER_MARKER), the last item's first: a marker never costs a memory
 * its place or any of its text.
 */
export declare function fitContextItems(givenItems: readonly ContextBudgetItem[], opts: {
    budget: number;
    units?: ContextBudgetUnits;
    reservedSuffix?: readonly ContextBudgetItem[];
}): BudgetedContextFit;
/**
 * Turn one rendered envelope into budget items. Pointer-terminated memories
 * retain their IDs; an unrecognised shape remains one named envelope. Callers
 * may provide response metadata IDs for envelopes (such as JIT) whose visible
 * wire format does not carry trailing memory pointers.
 */
export declare function contextItemsFromText(text: string, envelopeName: string, memoryIds?: readonly string[]): ContextBudgetItem[];
/**
 * True when `text` is the bootstrap digest payload itself: a <system-reminder>
 * opening, one header line, then the canonical `PROJECT_CONTEXT schemaVersion=`
 * body (wrapBootstrapReminder's shape). Matched at the start and by structure,
 * never by a phrase anywhere in the text: recalled memories quote both the
 * header and the body marker, and a substring test once treated such memories
 * as the digest while missing the digest itself after its header was renamed
 * (2026-10-10).
 */
export declare function isBootstrapDigestPayload(text: string): boolean;
/**
 * The explicit call that re-fetches a bootstrap digest, for the item that
 * carries one. A shed emission without a route leaves no stub, so a digest
 * shed for budget once vanished without a trace (2026-10-10); with this route
 * the not-reached marker names the call that brings it back. The call carries
 * no scope: the hook adds the project.
 */
export declare function projectContextRetrievalRoute(text: string): string | undefined;
/** Fit one rendered envelope while preserving its exact under-budget bytes. */
export declare function fitContextText(text: string, envelopeName: string, opts: {
    budget: number;
    units?: ContextBudgetUnits;
    memoryIds?: readonly string[];
}): string;
/** Split an ambient body into whole pointer-terminated items. */
export declare function splitAmbientItems(body: string): string[];
//# sourceMappingURL=contextBudget.d.ts.map