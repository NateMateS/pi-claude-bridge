// The prompt a fresh query sends Claude Code for Pi's trailing user
// messages. Claude Code records exactly this as the prompt's user record, so
// a rebuild that keeps Claude Code's own records (native-fork.ts) compares
// Pi's user messages through the same functions.

import type { Base64ImageSource, ContentBlockParam } from "@anthropic-ai/sdk/resources";
import type { Context } from "@earendil-works/pi-ai";
import { isSkippedAssistant, lastConversationIndex, messageContentToText } from "./convert.ts";
import { debug } from "./debug.ts";
import { safeNotify } from "./bridge-state.ts";
import type { SystemNotes } from "./system-notes.ts";

/** Claude Code's own record of an Esc that cut off a reply. */
export const INTERRUPTED_MARKER = "[Request interrupted by user]";

/** The prompt of a query restarted on history Pi rewrote under it
 *  (tool-result-callback.ts restartContext). Pi never holds it. */
export const HISTORY_REPLACED_PROMPT = "The conversation above was rewritten by Pi (compaction or history navigation). It is the complete current history, including the results of every tool call that has already run. Continue the turn from there, and do not repeat a tool call whose result is already above.";

/** The prompt of a query that continues a turn after Pi's auto-retry of a
 *  failed tool-result callback (QueryContext.failedCallback). Pi never holds
 *  it. */
export const FAILED_REPLY_RETRY_PROMPT = "[Claude bridge: your previous reply failed before it finished, and Pi is retrying it. The tool results above are complete. Continue from them, and do not repeat a tool call whose result is already above.]";

/** Where the prompt of a query that sends Pi's whole context starts: the
 *  trailing user messages, with any reply among them that failed or was cut
 *  off by Esc. The import drops such a reply (convert.ts isSkippedAssistant),
 *  so as history the unanswered message before it would end Claude Code's
 *  transcript, and Claude Code resumes a transcript that ends on a user
 *  message with a synthetic "No response requested." reply, which Claude
 *  reads as its own. In the prompt, a cut-off reply reads as Claude Code's
 *  own record of the Esc. System messages among or after them belong to the
 *  run and add their note, if any (system-notes.ts). */
export function promptRunStart(messages: Context["messages"]): number {
	let start = lastConversationIndex(messages);
	if (messages[start]?.role !== "user") return start;
	while (start > 0 && (messages[start - 1].role === "user" || messages[start - 1].role === "system" || isSkippedAssistant(messages[start - 1]))) start--;
	return start;
}

/** The content each message of a prompt run contributes, in order: a user
 *  message's own, INTERRUPTED_MARKER for a reply cut off by Esc, nothing for
 *  a failed one, and a system message its note in `notes`. Null when the run
 *  holds no user message or anything that belongs in history. */
function promptParts(run: Context["messages"], notes?: SystemNotes): Array<string | Extract<Context["messages"][number], { role: "user" }>["content"]> | null {
	const messages = run.filter((message) => message.role !== "system");
	if (!messages.some((message) => message.role === "user")) return null;
	if (messages.some((message) => message.role !== "user" && !isSkippedAssistant(message))) return null;
	return run.flatMap((message) => {
		if (message.role === "system") {
			const note = notes?.get(message);
			return note ? [note] : [];
		}
		return message.role === "user" ? [message.content] : message.role === "assistant" && message.stopReason === "aborted" ? [INTERRUPTED_MARKER] : [];
	});
}

/** Whether Claude Code would read `content` as one of its own slash commands:
 *  a fresh prompt then runs the command and never reaches Claude, and a
 *  message queued mid-turn is held until the turn ends. Pi has already run
 *  its own commands, so whatever reaches the bridge is meant for Claude; the
 *  bridge sends such a message with `client_composed: true`, which delivers
 *  it as written. That also skips Claude Code's per-turn reminders on that
 *  turn, so only messages with a text block that starts with "/" get it. */
export function slashLed(content: string | ContentBlockParam[]): boolean {
	const texts = typeof content === "string" ? [content] : content.flatMap((block) => block.type === "text" ? [block.text] : []);
	return texts.some((text) => text.trimStart().startsWith("/"));
}

/** Combine a prompt run (promptRunStart) into a single SDK prompt.
 *
 *  Representation divergence, accepted on purpose: this MERGES N pi user
 *  messages into ONE Claude user record ("\n\n"-joined), while a REBUILD
 *  (convertPiMessages in convert.ts) imports the same pi history as N separate
 *  user records. Streaming N SDKUserMessages instead would collapse N pi turns
 *  into one Pi reply with double-counted usage, so the join stays. The merged
 *  form is only ever a query's live prompt — it is never re-imported. A
 *  rebuild that forks Claude Code's own transcript (native-fork.ts) keeps
 *  the merged record when it equals this join of Pi's whole run of user
 *  messages, and imports Pi's messages after it as separate records. */
export function extractUserPrompt(messages: Context["messages"], notes?: SystemNotes): string | null {
	const parts = promptParts(messages, notes);
	if (!parts) return null;
	return parts.map((content) => typeof content === "string" ? content : messageContentToText(content) || "").join("\n\n");
}

/** Combine consecutive user messages as ContentBlockParam[] while preserving images.
 *  Returns null if no images — caller should fall back to the string prompt.
 *  Same N-into-1 merge as extractUserPrompt (see its comment for why). */
/** A Pi text block's own cache mark: `cacheControl`, as Anthropic's API spells
 *  a block's `cache_control`. An extension sets it on a block that opens
 *  several requests alike (runs started side by side on the same material),
 *  so the first request writes that opening to the prompt cache and the
 *  others read it: Claude Code marks only the end of the system prompt
 *  and of the last message, and a cache entry exists only at a mark. */
export function blockCacheMark(block: unknown): { type: "ephemeral"; ttl?: "1h" } | undefined {
	const mark = (block as { cacheControl?: { type?: unknown; ttl?: unknown } } | null)?.cacheControl;
	if (!mark || mark.type !== "ephemeral") return undefined;
	return mark.ttl === "1h" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };
}

/** Whether a prompt from these messages must go as blocks: an image, or a
 *  text block carrying its own cache mark. */
export function promptNeedsBlocks(messages: Context["messages"]): boolean {
	return messages.some((message) => Array.isArray(message.content)
		&& (message.content as unknown[]).some((block) => (block as { type?: unknown } | null)?.type === "image" || ((block as { type?: unknown } | null)?.type === "text" && blockCacheMark(block) !== undefined)));
}

export function extractUserPromptBlocks(messages: Context["messages"], notes?: SystemNotes): ContentBlockParam[] | null {
	const parts = promptParts(messages, notes);
	if (!parts) return null;

	let hasImage = false;
	let hasMark = false;
	const blocks: ContentBlockParam[] = [];
	for (let partIndex = 0; partIndex < parts.length; partIndex++) {
		const content = parts[partIndex];
		if (partIndex > 0) blocks.push({ type: "text", text: "\n\n" });
		if (typeof content === "string") {
			if (content) blocks.push({ type: "text", text: content });
			continue;
		}
		if (!Array.isArray(content)) {
			debug(`extractUserPromptBlocks: content is ${typeof content}`);
			continue;
		}
		debug(`extractUserPromptBlocks: ${content.length} blocks, types=${content.map((b: any) => b.type).join(",")}`);
		for (const block of content) {
			if (block.type === "text" && block.text) {
				const mark = blockCacheMark(block);
				if (mark) hasMark = true;
				blocks.push(mark ? { type: "text", text: block.text, cache_control: mark } : { type: "text", text: block.text });
			} else if (block.type === "image") {
				debug(`image block: mimeType=${(block as any).mimeType}, data length=${((block as any).data ?? "").length}, keys=${Object.keys(block).join(",")}`);
				if (!(block as any).data || !(block as any).mimeType) {
					debug(`image block missing data or mimeType, skipping`);
					continue;
				}
				hasImage = true;
				blocks.push({
					type: "image",
					source: { type: "base64", media_type: block.mimeType as Base64ImageSource["media_type"], data: block.data },
				});
			}
		}
	}
	// Anthropic refuses a request with more than four cache marks, and Claude Code
	// places three of its own (measured on 2.1.319), so a prompt keeps one of its
	// own: the last, which covers the longest shared opening. The others are
	// dropped, and said so: in the debug log each time, and once to the person.
	if (hasMark) {
		let last = -1;
		let marks = 0;
		blocks.forEach((block, index) => { if ("cache_control" in block) { last = index; marks++; } });
		if (marks > 1) {
			blocks.forEach((block, index) => {
				if (index !== last && "cache_control" in block) delete (block as { cache_control?: unknown }).cache_control;
			});
			noteDroppedCacheMarks(marks);
		}
	}
	return hasImage || hasMark ? blocks : null;
}

let droppedMarksTold = false;

/** Reset the once-a-process warning (tests). */
export function __testResetDroppedCacheMarks(): void {
	droppedMarksTold = false;
}

function noteDroppedCacheMarks(marks: number): void {
	debug(`extractUserPromptBlocks: the prompt carried ${marks} cache marks of its own; sent only the last, dropped ${marks - 1}`);
	if (droppedMarksTold) return;
	droppedMarksTold = true;
	safeNotify(`Claude bridge: a prompt carried ${marks} cache marks of its own (cacheControl on its text blocks). Only the last was sent: Anthropic refuses a request with more than four, and Claude Code places three. Mark one block per prompt, the end of the opening it shares. (Said once; each prompt is in the debug log.)`, "warning");
}
