// Pi's tools as Claude Code sees them: the MCP tools a query serves, the
// names they are served under, and the handler that answers each call with
// Pi's result.

import { getCurrentTools, type Context, type Tool } from "@earendil-works/pi-ai";
import { MCP_TOOL_PREFIX } from "./skills.ts";
import type { McpResult } from "./extract-tool-results.ts";
import type { QueryContext } from "./query-state.ts";
import { strandedToolCallResult, type ClaimedToolCall, type ToolUseIdClaim } from "./tool-call-ledger.ts";
import { CLAUDE_CODE_TOOL_USE_ID, type ServedToolHandler } from "./served-tools.ts";
import { debug, diagDump } from "./debug.ts";
import { noteAnomaly } from "./agent-notice.ts";
import { isChildExecutedTool } from "./connectors.ts";
import { appendIntegrityEntry, argKeyCount, argKeys, safeToolCallSummary } from "./bridge-state.ts";
import { mapToolArgs, mcpToolAliases } from "./tool-mapping.ts";
import { finalizeToolUseTurnFromMcpInvocation, scheduleToolUseTurnEnd, withdrawCancelledToolCall } from "./assistant-stream.ts";

export function resolveMcpTools(context: Pick<Context, "messages">, excludeToolName?: string): {
	mcpTools: Tool[];
	customToolNameToSdk: Map<string, string>;
	customToolNameToPi: Map<string, string>;
} {
	const mcpTools: Tool[] = [];
	const piTools = getCurrentTools(context.messages);
	for (const tool of piTools) {
		if (tool.name === excludeToolName) continue;
		// Never re-offer a tool the child owns natively. The claude.ai connector
		// namespace belongs to the child's own MCP servers, so a Pi tool sitting
		// on it would be advertised a SECOND time under our prefix — two names
		// for one capability, and the model picking the wrong one gets a real
		// `Tool... not found` from the dispatcher. It would also
		// be uncallable in any case: a `tool_use` under that namespace is treated
		// as child-executed and never handed to Pi (isChildExecutedTool), so
		// filtering here is what makes the two halves agree end to end.
		if (isChildExecutedTool(tool.name)) {
			debug(`resolveMcpTools: not re-offering child-native tool ${tool.name}`);
			continue;
		}
		mcpTools.push(tool);
	}

	// Served under an alias Claude Code keeps verbatim (see mcpToolAliases);
	// a new ServedToolServer derives the same aliases from the same names.
	const { customToolNameToSdk, customToolNameToPi } = toolNameManifest(mcpToolAliases(mcpTools.map((tool) => tool.name)));
	return { mcpTools, customToolNameToSdk, customToolNameToPi };
}

/** The lookup maps between Pi tool names and the qualified MCP names they are
 *  served under, from Pi name -> alias. */
function toolNameManifest(aliases: Map<string, string>): {
	customToolNameToSdk: Map<string, string>;
	customToolNameToPi: Map<string, string>;
} {
	const customToolNameToSdk = new Map<string, string>();
	const customToolNameToPi = new Map<string, string>();
	for (const [piName, alias] of aliases) {
		const sdkName = `${MCP_TOOL_PREFIX}${alias}`;
		// Case-insensitive aliases mean two tools differing only by case would
		// silently overwrite each other's mapping — surface it if it ever happens.
		const lowerName = piName.toLowerCase();
		const collision = customToolNameToSdk.get(lowerName);
		if (collision !== undefined && collision !== sdkName) {
			debug(`WARNING: resolveMcpTools lowercase alias collision: ${piName} overwrites mapping previously held by ${collision}`);
		}
		customToolNameToSdk.set(piName, sdkName);
		customToolNameToSdk.set(lowerName, sdkName);
		customToolNameToPi.set(sdkName, piName);
		customToolNameToPi.set(sdkName.toLowerCase(), piName);
	}
	return { customToolNameToSdk, customToolNameToPi };
}

// The MCP handler that bridges one pi tool to the SDK. Each handler
// blocks on a Promise until pi delivers the tool result via streamSimple.
// Handlers claim the tool_use id Claude Code tags the MCP call with, or,
// without one, match the call (tool name + arguments) against the recorded
// tool_use blocks; results are then matched by ID. Handlers close over the
// captured `queryCtx`, ensuring they operate on the correct query's state even
// after a quarantine replaced the lane's current context.
export function mcpToolHandler(tool: Tool, queryCtx: QueryContext): ServedToolHandler {
	return async (args, extra) => {
		const mappedArgs = mapToolArgs(tool.name, args);
		const toolUseId = extra?._meta?.[CLAUDE_CODE_TOOL_USE_ID];
		let claim: ClaimedToolCall;
		if (typeof toolUseId === "string") {
			const tagged = queryCtx.calls.claimToolUseId(toolUseId, tool.name, mappedArgs, queryCtx.servedTools?.serves(tool.name) ?? true);
			if (tagged.outcome !== "claimed") return answerUnclaimedToolUse(queryCtx, tool.name, toolUseId, tagged);
			claim = tagged.claim;
		} else {
			claim = queryCtx.calls.claim(tool.name, mappedArgs);
		}
		const toolCallId = claim.toolCallId;
		if (toolCallId) {
			// This invocation may have been the last one a postponed schema change
			// was waiting for (it was validated against the old schema already);
			// the result below then waits for the re-list.
			queryCtx.settleInvocations([toolCallId]);
		}
		if (!toolCallId) {
			if (queryCtx.servedTools && !queryCtx.servedTools.serves(tool.name)) {
				// A new call under a tool Pi has since deactivated (see served-tools.ts).
				debug(`mcp handler: ${tool.name} is no longer active in Pi; rejecting unclaimed call`);
				noteAnomaly("tool_no_longer_active");
				return { content: [{ type: "text", text: `Tool ${tool.name} is no longer active in Pi.` }], isError: true } satisfies McpResult;
			}
			debug(`WARNING: mcp handler ${tool.name} has no toolCallId (available=${claim.available})`);
			diagDump("tool_handler_unmatched", {
				toolName: tool.name,
				argKeyCount: argKeyCount(mappedArgs),
				available: claim.available,
				turnToolCallIds: queryCtx.calls.turnIds,
				turnToolCalls: safeToolCallSummary(queryCtx.calls.turnCalls),
			});
			noteAnomaly("tool_handler_unmatched");
			appendIntegrityEntry("tool_handler_unmatched", {
				toolName: tool.name,
				argKeys: argKeys(mappedArgs),
				available: claim.available,
				turnToolCallIds: queryCtx.calls.turnIds,
			});
			return { content: [{ type: "text", text: `Claude bridge internal error: no matching tool_call id for ${tool.name}` }], isError: true } satisfies McpResult;
		}
		if (claim.argsMismatch) {
			// Claimed anyway (sole same-name candidate) — record the divergence so
			// a schema/validator drift stays visible without stranding the call.
			debug(`mcp handler: ${tool.name} [${toolCallId}] claimed sole same-name call despite args mismatch`);
			diagDump("tool_claim_args_mismatch", {
				toolName: tool.name,
				toolCallId,
				handlerArgKeyCount: argKeyCount(mappedArgs),
				recordedArgKeyCount: argKeyCount(queryCtx.calls.turnCalls.find((call) => call.id === toolCallId)?.arguments),
			});
			noteAnomaly("tool_claim_args_mismatch");
		} else if (claim.recordedAhead) {
			debug(`mcp handler: ${tool.name} [${toolCallId}] claimed by tool_use id before the stream recorded it`);
		} else if ((claim.match !== "tool-args" && claim.match !== "tool-use-id") || claim.ambiguous) {
			debug(`mcp handler: ${tool.name} [${toolCallId}] claimed by ${claim.match}${claim.ambiguous ? " (ambiguous)" : ""}`);
		}
		const earlyResult = toolCallId ? queryCtx.calls.takeResult(toolCallId) : undefined;
		if (earlyResult !== undefined) {
			queryCtx.calls.markResolved(toolCallId);
			queryCtx.timing?.phase("resultReleased");
			debug(`mcp handler: ${tool.name} [${toolCallId}] → resolved from queue/parked (${queryCtx.calls.queued.size} queued, ${queryCtx.calls.parked.size} parked remaining)`);
			const settling = queryCtx.servedToolsSettling;
			if (!settling) return earlyResult;
			return queryCtx.calls.trackAnswer(toolCallId, settling.then(() => earlyResult));
		}
		debug(`mcp handler: ${tool.name} [${toolCallId}] → waiting`);
		// Don't end the pi turn here — message_delta (real output tokens) and
		// message_stop are normally milliseconds behind this invocation. Arm the
		// grace timer instead; it force-finalizes only if they never arrive.
		scheduleToolUseTurnEnd(
			queryCtx,
			() => finalizeToolUseTurnFromMcpInvocation(queryCtx, toolCallId, tool.name, mappedArgs),
			`mcp-invocation:${tool.name}`,
		);
		// Only a tagged call is withdrawn on cancel: an untagged claim may hold
		// another call's id.
		const signal = typeof toolUseId === "string" ? extra?.signal : undefined;
		const onCancel = (): void => { withdrawCancelledToolCall(queryCtx, toolCallId); };
		return queryCtx.calls.trackAnswer(toolCallId, new Promise<McpResult>((resolve) => {
			queryCtx.calls.wait(toolCallId, {
				toolName: tool.name,
				args: mappedArgs,
				resolve: (result) => {
					signal?.removeEventListener("abort", onCancel);
					queryCtx.calls.markResolved(toolCallId);
					resolve(result);
				},
			});
			if (signal?.aborted) onCancel();
			else signal?.addEventListener("abort", onCancel, { once: true });
		}));
	};
}

/** Answers a tagged tools/call whose own id it cannot claim, touching no
 *  other id. */
function answerUnclaimedToolUse(queryCtx: QueryContext, toolName: string, toolUseId: string, tagged: Exclude<ToolUseIdClaim, { outcome: "claimed" }>): McpResult | Promise<McpResult> {
	switch (tagged.outcome) {
		case "waiting":
			debug(`mcp handler: ${toolName} [${toolUseId}] invoked again while its first invocation waits; both get Pi's result`);
			return queryCtx.calls.answering.get(toolUseId)!;
		case "dead":
			// A dead id was never forwarded to Pi and never will be.
			debug(`mcp handler: ${toolName} [${toolUseId}] is dead (never forwarded to Pi); answering as stranded`);
			noteAnomaly("tool_call_dead");
			return strandedToolCallResult();
		case "answered":
			debug(`WARNING: mcp handler: ${toolName} [${toolUseId}] invoked again after it was answered`);
			diagDump("tool_call_already_answered", { toolName, toolCallId: toolUseId });
			noteAnomaly("tool_call_already_answered");
			return { content: [{ type: "text", text: `Claude bridge: tool call ${toolUseId} (${toolName}) was already answered and its result already returned. This repeated invocation did not run the tool.` }], isError: true };
		case "withdrawn":
			// A new call under a tool Pi has since deactivated (see served-tools.ts).
			debug(`mcp handler: ${toolName} is no longer active in Pi; rejecting new call [${toolUseId}]`);
			noteAnomaly("tool_no_longer_active");
			return { content: [{ type: "text", text: `Tool ${toolName} is no longer active in Pi.` }], isError: true };
		case "other-tool":
			debug(`WARNING: mcp handler: ${toolName} [${toolUseId}] names a call recorded for ${tagged.recordedName}`);
			diagDump("tool_call_id_other_tool", { toolName, toolCallId: toolUseId, recordedName: tagged.recordedName });
			noteAnomaly("tool_call_id_other_tool");
			return { content: [{ type: "text", text: `Claude bridge internal error: tool call ${toolUseId} was issued for ${tagged.recordedName}, not ${toolName}` }], isError: true };
	}
}

/** Brings the query's served tools in line with Pi's current ones (an
 *  extension may have changed them from inside the tool call being answered).
 *  On a change, sets `servedToolsSettling` until Claude Code has re-listed. */
export function syncServedTools(queryCtx: QueryContext, context: Pick<Context, "messages">): void {
	const served = queryCtx.servedTools;
	if (!served) return;
	const { mcpTools } = resolveMcpTools(context);
	const before = served.names;
	const update = served.update(mcpTools);
	if (!update) return;
	const after = served.names;
	// Rebuilt in place (consumeQuery holds this map): a call under a name that is
	// no longer served must stop routing to Pi. Built from the registrations the
	// server kept, whose aliases can differ from a fresh query's (served-tools.ts).
	const nameMap = queryCtx.servedToolNameToPi;
	if (nameMap) {
		nameMap.clear();
		for (const [sdkName, piName] of toolNameManifest(served.aliases).customToolNameToPi) nameMap.set(sdkName, piName);
	}
	const added = after.filter((name) => !before.includes(name));
	const removed = before.filter((name) => !after.includes(name));
	debug(`served tools: added=[${added.join(",")}] removed=[${removed.join(",")}] now=${after.length}; holding tool results for Claude Code's re-list`);
	queryCtx.holdResultsForRelist(update);
}
