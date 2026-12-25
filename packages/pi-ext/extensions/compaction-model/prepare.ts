/**
 * Chooses the cut and collects the messages to summarise, before Pi asks for it.
 *
 * Copy of Pi 1.10's prepareCompaction() (MIT), which Pi does not export.
 * tests/compaction-model/prepare.test.ts compares the two, so a Pi change that
 * moves the cut fails there. Replace this file if Pi ever exports the original.
 */
import {
  buildSessionProjection,
  estimateTokens,
  sessionEntryToContextMessages,
  type SessionBeforeCompactEvent,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";

export type Preparation = SessionBeforeCompactEvent["preparation"];
export type FileOps = Preparation["fileOps"];
type Message = Preparation["messagesToSummarize"][number];
type Projected = ReturnType<typeof buildSessionProjection>["entries"][number];

const TURN_STARTS = new Set(["user", "bashExecution", "custom", "branchSummary", "compactionSummary"]);
const startsTurn = (message: Message) => TURN_STARTS.has(message.role);
const isCutPoint = (message: Message) => message.role === "assistant" || startsTurn(message);

export function createFileOps(): FileOps {
  return { read: new Set(), written: new Set(), edited: new Set() };
}

function addFileOp(name: unknown, args: unknown, ops: FileOps): void {
  const path = (args as { path?: unknown } | undefined)?.path;
  if (typeof path !== "string" || !path) return;
  if (name === "read") ops.read.add(path);
  else if (name === "write") ops.written.add(path);
  else if (name === "edit") ops.edited.add(path);
}

function collectFileOps(message: Message, ops: FileOps): void {
  if (message.role === "toolResult") {
    // Calls made from codemode scripts are recorded on the script's result.
    const nested = (message as { nestedCalls?: { calls?: { name: string; arguments: unknown }[] } }).nestedCalls;
    for (const call of nested?.calls ?? []) addFileOp(call.name, call.arguments, ops);
    return;
  }
  if (message.role !== "assistant" || !Array.isArray(message.content)) return;
  for (const block of message.content) {
    if (block?.type === "toolCall") addFileOp(block.name, block.arguments, ops);
  }
}

function findCut(entries: Projected[], start: number, keepRecentTokens: number) {
  const end = entries.length;
  const cutPoints: number[] = [];
  for (let i = start; i < end; i++) {
    if (entries[i].sourceEntry.type !== "compaction" && entries[i].messages.some(isCutPoint)) cutPoints.push(i);
  }
  if (cutPoints.length === 0) return { firstKept: start, turnStart: -1 };

  let accumulated = 0;
  let exceeded = false;
  let cut = cutPoints[0];
  for (let i = end - 1; i >= start; i--) {
    const tokens = entries[i].messages.reduce((sum, message) => sum + estimateTokens(message), 0);
    if (tokens === 0) continue;
    accumulated += tokens;
    if (accumulated >= keepRecentTokens) {
      exceeded = true;
      cut = cutPoints.find((candidate) => candidate >= i) ?? cutPoints[cutPoints.length - 1];
      break;
    }
  }

  // A failed attempt that recovery removed from the context must not hold the cut back.
  const suffix = entries.slice(cut + 1, end);
  const visible = (entry: Projected) => entry.sourceEntry.type !== "context_edit" && sessionEntryToContextMessages(entry.sourceEntry).length > 0;
  const omitted = (entry: Projected) => visible(entry) && entry.messages.length === 0;
  const omittedIds = new Set(suffix.filter(omitted).map((entry) => entry.sourceEntry.id));
  const replacesOther = suffix.some(({ sourceEntry }) =>
    sourceEntry.type === "context_edit" && sourceEntry.replacement !== null && !omittedIds.has(sourceEntry.targetId));
  const recoverySuffix = exceeded && !replacesOther &&
    suffix.some((entry) => entry.sourceEntry.type === "message" && entry.sourceEntry.message.role === "assistant" && omitted(entry)) &&
    suffix.every((entry) => entry.sourceEntry.type !== "compaction" && (!visible(entry) || omitted(entry)));
  if (recoverySuffix) cut++;

  while (cut > start) {
    const previous = entries[cut - 1];
    if (previous.sourceEntry.type === "compaction" || previous.messages.length > 0) break;
    cut--;
  }

  const isTurnStart = (entry: Projected) => entry.sourceEntry.type !== "compaction" && entry.messages.some(startsTurn);
  if (isTurnStart(entries[cut])) return { firstKept: cut, turnStart: -1 };
  let turnStart = cut;
  while (turnStart >= start && !isTurnStart(entries[turnStart])) turnStart--;
  return { firstKept: cut, turnStart: turnStart >= start ? turnStart : -1 };
}

/** The same preparation Pi would build for this branch, or undefined when there is nothing to summarise. */
export function prepareBranch(branch: SessionEntry[], settings: Preparation["settings"], tokensBefore: number): Preparation | undefined {
  if (branch.at(-1)?.type === "compaction") return undefined;
  const entries = buildSessionProjection(branch).entries;
  // The newest compaction is projected first; older ones contribute no messages.
  const previousIndex = entries.findIndex((entry) => entry.sourceEntry.type === "compaction" && entry.messages.length > 0);
  const previous = previousIndex >= 0 ? entries[previousIndex].sourceEntry : undefined;
  const start = previousIndex + 1;
  const { firstKept, turnStart } = findCut(entries, start, settings.keepRecentTokens);
  const firstKeptEntryId = entries[firstKept]?.sourceEntry.id;
  if (!firstKeptEntryId) return undefined;

  const isSplitTurn = turnStart !== -1;
  const collect = (from: number, to: number) => entries.slice(from, to).flatMap((entry) =>
    entry.sourceEntry.type === "compaction" ? [] : entry.messages.filter((message) => message.role !== "system"));
  const messagesToSummarize = collect(start, isSplitTurn ? turnStart : firstKept);
  const turnPrefixMessages = isSplitTurn ? collect(turnStart, firstKept) : [];
  if (messagesToSummarize.length === 0 && turnPrefixMessages.length === 0) return undefined;

  const fileOps = createFileOps();
  // Pi trusts only its own details here. Ours are added when the summary is applied.
  if (previous?.type === "compaction" && !previous.fromHook) addDetails(previous.details, fileOps);
  for (const message of [...messagesToSummarize, ...turnPrefixMessages]) collectFileOps(message, fileOps);

  return {
    firstKeptEntryId,
    messagesToSummarize,
    turnPrefixMessages,
    isSplitTurn,
    tokensBefore,
    previousSummary: previous?.type === "compaction" ? previous.summary : undefined,
    fileOps,
    settings,
  };
}

/** Add the file lists stored with an earlier compaction. */
export function addDetails(details: unknown, ops: FileOps): void {
  if (typeof details !== "object" || details === null) return;
  const { readFiles, modifiedFiles } = details as { readFiles?: unknown; modifiedFiles?: unknown };
  if (Array.isArray(readFiles)) for (const path of readFiles) if (typeof path === "string") ops.read.add(path);
  if (Array.isArray(modifiedFiles)) for (const path of modifiedFiles) if (typeof path === "string") ops.edited.add(path);
}

/** One sorted read list and one modified list from several sources. A modified file is never listed as read. */
export function fileLists(sources: readonly FileOps[]): { readFiles: string[]; modifiedFiles: string[] } {
  const modified = new Set(sources.flatMap((ops) => [...ops.edited, ...ops.written]));
  const read = new Set(sources.flatMap((ops) => [...ops.read]).filter((path) => !modified.has(path)));
  return { readFiles: [...read].sort(), modifiedFiles: [...modified].sort() };
}

/** The same blocks Pi appends to its own summaries. */
export function formatFileLists({ readFiles, modifiedFiles }: { readFiles: string[]; modifiedFiles: string[] }): string {
  const blocks = [
    ...(readFiles.length ? [`<read-files>\n${readFiles.join("\n")}\n</read-files>`] : []),
    ...(modifiedFiles.length ? [`<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`] : []),
  ];
  return blocks.length ? `\n\n${blocks.join("\n\n")}` : "";
}
