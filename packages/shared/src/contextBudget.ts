import {
  AMBIENT_ITEM_POINTER_SOURCE,
  stripRecallLaterMarkers,
  withoutMarkersNamingCarried,
} from './ambientPointer.js';

export { AMBIENT_ITEM_POINTER_SOURCE } from './ambientPointer.js';

export type ContextBudgetUnits = 'characters' | 'utf8-bytes';

export const REFLEX_NOTE_BUDGET_BYTES = {
  claude_code: 6_000,
  codex: 6_000,
  cursor: 6_000,
  grok: 6_000,
  vscode: 6_000,
  antigravity: 6_000,
} as const;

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

const JOINER = '\n\n';
const NOT_REACHED_PREFIX = '... more to recall: ';

function truncatedMemoryMarker(memoryId: string): string {
  return `... [cut short; memory_get ${memoryId} recalls the rest]`;
}

function itemMemoryIds(item: ContextBudgetItem): readonly string[] {
  if (item.memoryIds && item.memoryIds.length > 0) return item.memoryIds;
  return item.memoryId ? [item.memoryId] : [];
}

function retrievalRoutes(item: ContextBudgetItem): readonly string[] {
  const memoryIds = itemMemoryIds(item);
  if (memoryIds.length > 0) return memoryIds.map((id) => `memory_get ${id}`);
  const route = item.retrievalRoute?.replace(/\s+/g, ' ').trim();
  return route ? [route] : [];
}

function notReachedPointer(items: readonly ContextBudgetItem[]): string | null {
  const routes = [...new Set(items.flatMap(retrievalRoutes))];
  if (routes.length === 0) return null;
  return `${NOT_REACHED_PREFIX}${routes.join(', ')}`;
}

function joinSections(sections: readonly (string | null)[]): string {
  return sections
    .filter((section): section is string => section !== null && section.length > 0)
    .join(JOINER);
}

function contextHead(text: string, budget: number, units: ContextBudgetUnits): string {
  if (budget <= 0) return '';
  const characters: string[] = [];
  let used = 0;
  for (const character of text) {
    const size = measureContext(character, units);
    if (used + size > budget) break;
    characters.push(character);
    used += size;
  }
  return characters.join('');
}

/** Measure rendered context in the host's native budget unit. */
export function measureContext(text: string, units: ContextBudgetUnits = 'characters'): number {
  return units === 'utf8-bytes' ? Buffer.byteLength(text, 'utf8') : text.length;
}

/**
 * The items as one block reads them: no later-memory marker names a memory
 * another item of the same block carries (ambientPointer.ts
 * withoutMarkersNamingCarried). Items it leaves alone are the same objects.
 */
export function withoutCarriedMarkers(
  items: readonly ContextBudgetItem[],
  alongside: readonly ContextBudgetItem[] = []
): ContextBudgetItem[] {
  const texts = withoutMarkersNamingCarried(
    items.map((item) => item.text),
    [...items, ...alongside].flatMap((item) => [...itemMemoryIds(item)])
  );
  return items.map((item, index) => {
    const text = texts[index] ?? item.text;
    return text === item.text ? item : { ...item, text };
  });
}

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
export function fitContextItems(
  givenItems: readonly ContextBudgetItem[],
  opts: {
    budget: number;
    units?: ContextBudgetUnits;
    reservedSuffix?: readonly ContextBudgetItem[];
  }
): BudgetedContextFit {
  const units = opts.units ?? 'characters';
  const suffix = opts.reservedSuffix ?? [];
  const valueOf = (entries: readonly ContextBudgetItem[]): string =>
    [...entries, ...suffix].map((item) => item.text).join(JOINER);
  const items = withoutCarriedMarkers(givenItems, suffix);
  for (let index = items.length; ; index -= 1) {
    const value = valueOf(items);
    if (measureContext(value, units) <= opts.budget) {
      return {
        value,
        fullyDeliveredItems: items.length,
        partialItemIndex: null,
        partialUnitsDelivered: 0,
      };
    }
    const item = items[index - 1];
    if (item === undefined) break;
    const text = stripRecallLaterMarkers(item.text);
    if (text !== item.text) items[index - 1] = { ...item, text };
  }

  const accepted: string[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item === undefined) continue;
    const later = items.slice(index + 1);
    const withFullItem = joinSections([
      ...accepted,
      item.text,
      ...suffix.map((entry) => entry.text),
      notReachedPointer(later),
    ]);
    if (measureContext(withFullItem, units) <= opts.budget) {
      accepted.push(item.text);
      continue;
    }

    if (item.memoryId) {
      const marker = truncatedMemoryMarker(item.memoryId);
      const laterPointer = notReachedPointer(later);
      const markerOnly = joinSections([
        ...accepted,
        marker,
        ...suffix.map((entry) => entry.text),
        laterPointer,
      ]);
      if (measureContext(markerOnly, units) <= opts.budget) {
        const headBudget =
          opts.budget - measureContext(markerOnly, units) - measureContext('\n', units);
        const head = contextHead(item.text, headBudget, units);
        return {
          value:
            head.length > 0
              ? joinSections([
                  ...accepted,
                  `${head}\n${marker}`,
                  ...suffix.map((entry) => entry.text),
                  laterPointer,
                ])
              : markerOnly,
          fullyDeliveredItems: index,
          partialItemIndex: index,
          partialUnitsDelivered: measureContext(head, units),
        };
      }

      const fullItemWithoutPointer = joinSections([
        ...accepted,
        item.text,
        ...suffix.map((entry) => entry.text),
      ]);
      if (measureContext(fullItemWithoutPointer, units) <= opts.budget) {
        return {
          value: fullItemWithoutPointer,
          fullyDeliveredItems: index + 1,
          partialItemIndex: null,
          partialUnitsDelivered: 0,
        };
      }
    }

    const withoutPointer = joinSections([...accepted, ...suffix.map((entry) => entry.text)]);
    const withPointer = joinSections([
      ...accepted,
      ...suffix.map((entry) => entry.text),
      notReachedPointer(items.slice(index)),
    ]);
    return {
      value: measureContext(withPointer, units) <= opts.budget ? withPointer : withoutPointer,
      fullyDeliveredItems: index,
      partialItemIndex: null,
      partialUnitsDelivered: 0,
    };
  }

  return {
    value: joinSections([...accepted, ...suffix.map((entry) => entry.text)]),
    fullyDeliveredItems: items.length,
    partialItemIndex: null,
    partialUnitsDelivered: 0,
  };
}

interface ParsedPointerItems {
  memories: ContextBudgetItem[];
  trailer: ContextBudgetItem | null;
}

function parsePointerItems(body: string, envelopeName: string): ParsedPointerItems {
  const regex = new RegExp(AMBIENT_ITEM_POINTER_SOURCE, 'g');
  const memories: ContextBudgetItem[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(body)) !== null) {
    const end = match.index + match[0].length;
    const text = body.slice(cursor, end).trim();
    const memoryId = match[1];
    if (text.length > 0 && memoryId !== undefined) {
      memories.push({ text, name: envelopeName, memoryId });
    }
    cursor = end;
  }
  const trailerText = body.slice(cursor).trim();
  return {
    memories,
    trailer: trailerText ? { text: trailerText, name: `${envelopeName} trailer` } : null,
  };
}

/**
 * Turn one rendered envelope into budget items. Pointer-terminated memories
 * retain their IDs; an unrecognised shape remains one named envelope. Callers
 * may provide response metadata IDs for envelopes (such as JIT) whose visible
 * wire format does not carry trailing memory pointers.
 */
export function contextItemsFromText(
  text: string,
  envelopeName: string,
  memoryIds: readonly string[] = []
): ContextBudgetItem[] {
  const parsed = parsePointerItems(text, envelopeName);
  if (parsed.memories.length === 0) {
    return [{ text, name: envelopeName, ...(memoryIds.length > 0 ? { memoryIds } : {}) }];
  }
  return [...parsed.memories, ...(parsed.trailer ? [parsed.trailer] : [])];
}

/**
 * True when `text` is the bootstrap digest payload itself: a <system-reminder>
 * opening, one header line, then the canonical `PROJECT_CONTEXT schemaVersion=`
 * body (wrapBootstrapReminder's shape). Matched at the start and by structure,
 * never by a phrase anywhere in the text: recalled memories quote both the
 * header and the body marker, and a substring test once treated such memories
 * as the digest while missing the digest itself after its header was renamed
 * (2026-10-10).
 */
export function isBootstrapDigestPayload(text: string): boolean {
  return /^\s*<system-reminder>\n[^\n]*\nPROJECT_CONTEXT schemaVersion=/.test(text);
}

/**
 * The explicit call that re-fetches a bootstrap digest, for the item that
 * carries one. A shed emission without a route leaves no stub, so a digest
 * shed for budget once vanished without a trace (2026-10-10); with this route
 * the not-reached marker names the call that brings it back. The call carries
 * no scope: the hook adds the project.
 */
export function projectContextRetrievalRoute(text: string): string | undefined {
  if (!isBootstrapDigestPayload(text)) return undefined;
  return 'session_bootstrap({})';
}

/** Fit one rendered envelope while preserving its exact under-budget bytes. */
export function fitContextText(
  text: string,
  envelopeName: string,
  opts: { budget: number; units?: ContextBudgetUnits; memoryIds?: readonly string[] }
): string {
  const units = opts.units ?? 'characters';
  if (measureContext(text, units) <= opts.budget) return text;
  return fitContextItems(contextItemsFromText(text, envelopeName, opts.memoryIds), opts).value;
}

/** Split an ambient body into whole pointer-terminated items. */
export function splitAmbientItems(body: string): string[] {
  return parsePointerItems(body, 'ambient recall').memories.map((item) => item.text);
}
