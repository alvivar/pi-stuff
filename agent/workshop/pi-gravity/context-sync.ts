/**
 * Dual-context synchronization between Pi's stateless TranscriptContext and agy's stateful ACP session.
 *
 * Pi is the source of truth for conversation branches (/tree, /fork, /compact, model switches).
 * Each branch stores a watermark identifying the session, synced messages, and optional system prompt append,
 * plus a write-ahead `pending` marker before mutating an existing ACP session:
 *  - Consecutive agy turns: branch watermark valid & prefix matches -> send only the incoming turn.
 *    index.ts prepends Pi's `codemode` and `mcp_servers` listings only on session open, reconnect, or change.
 *  - Handoff from another model -> agy: branch watermark valid & prefix matches -> send delta + incoming turn.
 *  - Branch rollback (/tree), /fork, interrupted turn, compaction, or a change to the cwd or system prompt append
 *    -> start a fresh agy session.
 */
import { createHash } from "node:crypto";
import type { AssistantMessage, ImageContent, Message, TextContent } from "@earendil-works/pi-ai";

export type AcpContentBlock =
	| { type: "text"; text: string }
	| { type: "image"; mimeType: string; data: string };

export interface AgySyncState {
	sessionId: string;
	cwd: string;
	syncedCount: number;
	prefixHash: string;
	systemPromptAppendHash?: string;
	piSessionId: string;
}

export interface AgyPendingMarker {
	sessionId: string;
	pending: true;
}

export type AgySyncEntryData = AgySyncState | AgyPendingMarker;

export interface SessionEntryLike {
	id: string;
	type: string;
	customType?: string;
	data?: unknown;
}

export interface AgyToolRecord {
	id: string;
	title?: string;
	name?: string;
	kind?: string;
	status?: string;
	target?: string;
	filePath?: string;
	exitCode?: number;
	outputPreview?: string;
	durationMs?: number;
}

export function isAgyToolFinished(t: AgyToolRecord): boolean {
	return t.status === "completed" || t.status === "failed";
}

export function isAgyToolFailed(t: AgyToolRecord): boolean {
	return t.status === "failed" || (t.exitCode !== undefined && t.exitCode !== 0);
}

export function countAgyToolOutcomes(tools: AgyToolRecord[]) {
	let completedCount = 0;
	let failedCount = 0;
	for (const tool of tools) {
		if (isAgyToolFailed(tool)) failedCount++;
		else if (isAgyToolFinished(tool)) completedCount++;
	}
	return { completedCount, failedCount };
}

export interface AgyActionsEntryData {
	assistantTimestamp: number;
	tools: AgyToolRecord[];
	// Successful paths not already represented by a stored card of the same operation kind.
	extraFileOps?: Partial<Record<keyof CompactionFileOpsLike, string[]>>;
	totalCount?: number;
	// Both counts are stored when the card omits actions.
	completedCount?: number;
	failedCount?: number;
	durationMs?: number;
}

export interface PromptPlan {
	mode: "continue" | "fresh";
	prompt: AcpContentBlock[];
}

const MAX_TOOL_RESULT_CHARS = 800;
const MAX_HISTORY_CHARS = 80_000;
const MAX_TOOL_SUMMARY_ITEMS = 20;

const SUMMARY_PREFIXES = [
	"The conversation history before this point was compacted into the following summary:",
	"The following is a summary of a branch that this conversation came back from:",
];

function nonSystemMessages(messages: Message[]): Message[] {
	return messages.filter((m) => m.role !== "system");
}

function normalizeMessageForHash(msg: Message): string {
	const content = typeof msg.content === "string" ? [{ type: "text" as const, text: msg.content }] : msg.content;
	const blocks = [];
	// Thinking and provider signatures can disappear across model switches or reloads.
	for (const block of content) {
		if (block.type === "text") blocks.push(["text", block.text]);
		else if (block.type === "image") blocks.push(["image", block.mimeType, block.data]);
		else if (block.type === "toolCall") blocks.push(["toolCall", block.name, block.id, block.arguments]);
	}
	const fields = msg.role === "toolResult"
		? [msg.role, msg.toolName, msg.toolCallId, msg.isError, blocks]
		: [msg.role, blocks];
	return JSON.stringify(fields);
}

function hashMessages(messages: Message[]): string {
	const h = createHash("sha256");
	for (const m of messages) h.update(normalizeMessageForHash(m)).update("\n");
	return h.digest("hex");
}

function extractText(content: string | (TextContent | ImageContent)[]): string {
	if (typeof content === "string") return content;
	return content
		.filter((b): b is TextContent => b.type === "text")
		.map((b) => b.text)
		.join("\n");
}

function formatMessageForHandoff(msg: Message): string {
	if (msg.role === "user") {
		const text = extractText(msg.content).trim();
		const images = Array.isArray(msg.content) ? msg.content.filter((b) => b.type === "image").length : 0;
		const imgNote = images > 0 ? ` [${images} image${images > 1 ? "s" : ""} attached]` : "";
		return `User: ${text}${imgNote}`.trim();
	}
	if (msg.role === "assistant") {
		const lines: string[] = [];
		const modelTag = msg.model ? ` (${msg.provider}/${msg.model})` : "";
		const text = msg.content
			.filter((b): b is TextContent => b.type === "text" && b.text.trim().length > 0)
			.map((b) => b.text.trim())
			.join("\n\n");
		const toolCalls = msg.content.filter((b) => b.type === "toolCall");
		if (text) lines.push(`Assistant${modelTag}: ${text}`);
		if (toolCalls.length > 0) {
			const summary = toolCalls
				.map((tc) => {
					const argHint = tc.arguments?.path ?? tc.arguments?.command ?? tc.arguments?.file_path ?? "";
					return argHint ? `${tc.name}(${String(argHint).slice(0, 80)})` : tc.name;
				})
				.join(", ");
			lines.push(`Assistant${modelTag} called Pi tools: ${summary}`);
		}
		return lines.join("\n");
	}
	if (msg.role === "toolResult") {
		const raw = extractText(msg.content).trim();
		const clipped =
			raw.length > MAX_TOOL_RESULT_CHARS
				? `${raw.slice(0, MAX_TOOL_RESULT_CHARS)}… [truncated, ${raw.length} chars]`
				: raw;
		const status = msg.isError ? "ERROR" : "ok";
		return `Pi tool result (${msg.toolName}, ${status}): ${clipped || "(empty)"}`;
	}
	return "";
}

function isPinnedSummary(msg: Message): boolean {
	if (msg.role !== "user") return false;
	const text = extractText(msg.content).trimStart();
	return SUMMARY_PREFIXES.some((prefix) => text.startsWith(prefix));
}

function formatContextBlock(messages: Message[], kind: "history" | "delta"): string {
	const entries = messages
		.map((m) => ({ text: formatMessageForHandoff(m), pinned: isPinnedSummary(m) }))
		.filter((e) => e.text.length > 0);
	if (entries.length === 0) return "";

	// Preserve a leading compaction/branch summary so trimming old turns never discards it.
	const pinnedHead = entries[0]!.pinned ? entries.shift()! : null;
	const budget = Math.max(MAX_HISTORY_CHARS - (pinnedHead ? pinnedHead.text.length + 2 : 0), 4_000);

	// Keep the most recent context within budget if a Pi session is very long.
	const kept: string[] = [];
	let total = 0;
	for (let i = entries.length - 1; i >= 0; i--) {
		const chunk = entries[i]!.text;
		if (total + chunk.length > budget && kept.length > 0) {
			kept.unshift(`[… ${i + 1} earlier messages omitted for brevity]`);
			break;
		}
		kept.unshift(chunk);
		total += chunk.length + 2;
	}
	if (pinnedHead) kept.unshift(pinnedHead.text);

	const header =
		kind === "history"
			? "Context from earlier in this Pi conversation (may include turns from other models/tools before switching to you):"
			: "Conversation turns that happened in Pi since your last reply (from the user or other models):";
	return `<pi_conversation_${kind}>\n${header}\n\n${kept.join("\n\n")}\n</pi_conversation_${kind}>`;
}

function userMessageToBlocks(msg: Message): AcpContentBlock[] {
	if (msg.role !== "user") {
		const formatted = formatMessageForHandoff(msg);
		return formatted ? [{ type: "text", text: formatted }] : [];
	}
	if (typeof msg.content === "string") {
		return msg.content ? [{ type: "text", text: msg.content }] : [];
	}
	const blocks: AcpContentBlock[] = [];
	for (const part of msg.content) {
		if (part.type === "text" && part.text) {
			blocks.push({ type: "text", text: part.text });
		} else if (part.type === "image") {
			blocks.push({ type: "image", mimeType: part.mimeType, data: part.data });
		}
	}
	return blocks;
}

export function buildPromptPlan(messages: Message[], state: AgySyncState | undefined, cwd: string): PromptPlan {
	const nonSys = nonSystemMessages(messages);
	if (nonSys.length === 0) {
		throw new Error("No messages to send to agy");
	}

	// Strict `>` ensures at least one new message exists past the watermark; `<=` means a rollback or retry.
	const canContinue =
		!!state &&
		state.cwd === cwd &&
		state.syncedCount > 0 &&
		nonSys.length > state.syncedCount &&
		hashMessages(nonSys.slice(0, state.syncedCount)) === state.prefixHash;

	const mode: "continue" | "fresh" = canContinue ? "continue" : "fresh";
	const unsynced = canContinue ? nonSys.slice(state!.syncedCount) : nonSys;

	// Pi appends custom context as user messages. Keep the whole incoming turn multimodal.
	let turnStart = unsynced.length;
	while (turnStart > 0) {
		const msg = unsynced[turnStart - 1]!;
		if (msg.role !== "user" || isPinnedSummary(msg)) break;
		turnStart--;
	}
	// A continuation ending in a tool result still needs that result as its prompt.
	if (unsynced.at(-1)!.role !== "user") turnStart--;
	const prior = unsynced.slice(0, turnStart);
	const blocks: AcpContentBlock[] = [];

	if (prior.length > 0) {
		const contextText = formatContextBlock(prior, mode === "continue" ? "delta" : "history");
		if (contextText) blocks.push({ type: "text", text: contextText });
	}

	for (const msg of unsynced.slice(turnStart)) blocks.push(...userMessageToBlocks(msg));
	if (blocks.length === 0) {
		blocks.push({ type: "text", text: "(empty message)" });
	}

	return { mode, prompt: blocks };
}

/**
 * Resolve the active branch's watermark, invalidating it if the underlying mutable ACP session
 * was left mid-turn (`pending`), was also used outside the current branch (e.g. `/tree` rollback),
 * or does not belong to the active Pi session (e.g. `/fork`).
 */
export function resolveBranchSyncState(
	branchEntries: readonly SessionEntryLike[],
	allEntries: readonly SessionEntryLike[],
	syncEntryType: string,
	piSessionId: string,
): AgySyncState | undefined {
	const branchIds = new Set<string>();
	let lastEntry: AgySyncEntryData | undefined;

	for (const entry of branchEntries) {
		branchIds.add(entry.id);
		const data = entry.data as AgySyncEntryData | undefined;
		if (entry.type === "custom" && entry.customType === syncEntryType && data?.sessionId) {
			lastEntry = data;
		}
	}
	if (!lastEntry || "pending" in lastEntry) return undefined;
	if (!piSessionId || lastEntry.piSessionId !== piSessionId) return undefined;

	for (const entry of allEntries) {
		const data = entry.data as AgySyncEntryData | undefined;
		if (entry.type !== "custom" || entry.customType !== syncEntryType || data?.sessionId !== lastEntry.sessionId) {
			continue;
		}
		if (!branchIds.has(entry.id)) return undefined;
	}
	return lastEntry;
}

// Include assistantMessage because Pi appends it to context.messages before the next turn.
export function buildNextSyncState(
	messages: Message[],
	assistantMessage: AssistantMessage,
	sessionId: string,
	cwd: string,
	piSessionId: string,
	systemPromptAppendHash?: string,
): AgySyncState {
	const synced = [...nonSystemMessages(messages), assistantMessage];
	return {
		sessionId,
		cwd,
		syncedCount: synced.length,
		prefixHash: hashMessages(synced),
		...(systemPromptAppendHash ? { systemPromptAppendHash } : {}),
		piSessionId,
	};
}

function formatToolSummaryForTranscript(tools: AgyToolRecord[], totalCount?: number): string {
	if (tools.length === 0) return "";
	const total = Math.max(totalCount ?? tools.length, tools.length);
	const shown = tools.slice(0, MAX_TOOL_SUMMARY_ITEMS);
	const lines = shown.map((t) => {
		const icon = isAgyToolFailed(t) ? "✗" : isAgyToolFinished(t) ? "✓" : "…";
		const kind = t.kind ? `${t.kind}: ` : "";
		const exitNote = t.exitCode !== undefined && t.exitCode !== 0 ? ` (exit ${t.exitCode})` : "";
		return `- ${icon} ${kind}${t.target || t.title || t.name || "tool"}${exitNote}`;
	});
	if (total > shown.length) {
		lines.push(`- … (${total - shown.length} more internal actions)`);
	}
	return `\n\n---\n_Actions executed internally by agy (via agy's own tools, not Pi's tools):_\n${lines.join("\n")}`;
}

export function collectBranchAgyActions(
	branchEntries: readonly SessionEntryLike[],
	actionsEntryType: string,
): Map<number, AgyActionsEntryData> {
	const map = new Map<number, AgyActionsEntryData>();
	for (const entry of branchEntries) {
		if (entry.type !== "custom" || entry.customType !== actionsEntryType) continue;
		const data = entry.data as AgyActionsEntryData | undefined;
		if (typeof data?.assistantTimestamp === "number" && Array.isArray(data.tools) && data.tools.length > 0) {
			const previous = map.get(data.assistantTimestamp);
			if (!previous) {
				map.set(data.assistantTimestamp, data);
				continue;
			}
			// Cancelling a paused MCP turn can add a second card to the same handoff message.
			map.set(data.assistantTimestamp, {
				assistantTimestamp: data.assistantTimestamp,
				tools: [...previous.tools, ...data.tools],
				totalCount: (previous.totalCount ?? previous.tools.length) + (data.totalCount ?? data.tools.length),
			});
		}
	}
	return map;
}

function isAgyAssistant(msg: Message | { role: string }, providerName: string): msg is AssistantMessage {
	return msg.role === "assistant" && "provider" in msg && msg.provider === providerName;
}

/**
 * Non-destructively append compact agy tool summaries to matching agy assistant messages
 * for handoff to non-agy models (via `pi.on("context")`), returning undefined when unchanged.
 */
export function injectAgyActionsForHandoff<T extends Message | { role: string }>(
	messages: readonly T[],
	actionsByTimestamp: ReadonlyMap<number, AgyActionsEntryData>,
	providerName: string,
): T[] | undefined {
	if (actionsByTimestamp.size === 0) return undefined;
	let changed = false;
	const next = messages.map((m) => {
		if (!isAgyAssistant(m, providerName)) return m;
		const entry = actionsByTimestamp.get(m.timestamp);
		if (!entry) return m;
		const summary = formatToolSummaryForTranscript(entry.tools, entry.totalCount);
		if (!summary) return m;
		changed = true;
		return { ...m, content: [...m.content, { type: "text" as const, text: summary }] } as T;
	});
	return changed ? next : undefined;
}

export interface CompactionFileOpsLike {
	read: Set<string>;
	written: Set<string>;
	edited: Set<string>;
}

/**
 * Classify a completed, successful agy tool record into Pi's compaction file operation kind,
 * or `undefined` if failed, unfinished, or not a file read/write/edit tool.
 */
export function getAgyFileOpKind(tool: AgyToolRecord): keyof CompactionFileOpsLike | undefined {
	if (!isAgyToolFinished(tool) || isAgyToolFailed(tool)) return undefined;
	if (tool.name === "write_file") return "written";
	if (tool.kind === "edit" || tool.name === "edit_file") return "edited";
	if (tool.kind === "read" || tool.name === "read_file") return "read";
	return undefined;
}

export function collectExtraFileOps(tools: readonly AgyToolRecord[], storedCount: number): AgyActionsEntryData["extraFileOps"] {
	if (tools.length <= storedCount) return undefined;
	const seen: CompactionFileOpsLike = { read: new Set(), written: new Set(), edited: new Set() };
	let extra: AgyActionsEntryData["extraFileOps"];
	for (const [i, tool] of tools.entries()) {
		const op = getAgyFileOpKind(tool);
		const path = tool.filePath;
		if (!op || !path || seen[op].has(path)) continue;
		seen[op].add(path);
		if (i >= storedCount) {
			extra ??= {};
			(extra[op] ??= []).push(path);
		}
	}
	return extra;
}

/**
 * Populate Pi's compaction `fileOps` sets from `pi-gravity-actions` entries matching the
 * agy assistant messages selected by Pi for summarization (`messagesToSummarize` and
 * `turnPrefixMessages`), so multi-compaction kept tails are preserved accurately.
 */
export function collectCompactionAgyFileOps(
	branchEntries: readonly SessionEntryLike[],
	summarizedMessages: readonly (Message | { role: string })[],
	actionsEntryType: string,
	providerName: string,
	fileOps: CompactionFileOpsLike,
): void {
	const timestamps = new Set<number>();
	for (const msg of summarizedMessages) {
		if (isAgyAssistant(msg, providerName)) timestamps.add(msg.timestamp);
	}
	if (timestamps.size === 0) return;

	for (const entry of branchEntries) {
		if (entry.type !== "custom" || entry.customType !== actionsEntryType) continue;
		const data = entry.data as AgyActionsEntryData | undefined;
		if (typeof data?.assistantTimestamp !== "number" || !timestamps.has(data.assistantTimestamp)) continue;
		if (!Array.isArray(data.tools)) continue;
		for (const tool of data.tools) {
			const op = getAgyFileOpKind(tool);
			if (!op || typeof tool.filePath !== "string" || !tool.filePath) continue;
			fileOps[op].add(tool.filePath);
		}
		for (const op of ["read", "written", "edited"] as const) {
			for (const path of data.extraFileOps?.[op] ?? []) fileOps[op].add(path);
		}
	}
}
