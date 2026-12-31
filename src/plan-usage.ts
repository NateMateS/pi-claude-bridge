// What Claude reports about the plan's usage windows, passed on to other
// extensions on Pi's event bus, so a host can show how much of a plan is used
// and which requests a limit left unanswered.

import { type Model } from "@earendil-works/pi-ai";
import { getExtensionApi } from "./bridge-state.ts";
import { debug } from "./debug.ts";
import { normalizeRateLimitUtilization, rateLimitResetMs, rateLimitTypeFromInfo, resetTimestampMs } from "./rate-limit.ts";

export const PLAN_USAGE_EVENT = "pi-claude:usage";

export interface PlanWindow {
	/** Claude's name for it: `five_hour`, `seven_day`, `seven_day_opus`... */
	type: string;
	/** The share used, 0 to 1. */
	used: number;
	/** When it starts over, in epoch milliseconds. */
	resetsAt?: number;
}

export interface PlanUsage {
	provider: string;
	/** The model of the request that brought the report. */
	model: string;
	/** Every window Claude listed with a reply. */
	windows?: PlanWindow[];
	/** A request ended without its answer because a limit refused it: the
	 *  window that did, and when it starts over, as far as Claude named them. */
	limitReached?: { type?: string; resetsAt?: number };
}

/** A used-up plan is reported as refused also when usage credits (extra usage)
 *  cover the request, which Claude then answers and charges to them: no
 *  refusal, whatever its status says. */
export function coveredByUsageCredits(info: Record<string, unknown> | undefined): boolean {
	return info?.status === "rejected" && info.isUsingOverage === true
		&& typeof info.overageStatus === "string" && info.overageStatus !== "rejected";
}

function emit(usage: PlanUsage): void {
	try {
		getExtensionApi()?.events?.emit?.(PLAN_USAGE_EVENT, usage);
	} catch (error) {
		// Other extensions' listeners are theirs; the request goes on.
		debug("plan usage: passing on the report failed:", error);
	}
}

/** The windows a `rate_limit_event` lists. The field is not in the SDK's
 *  types, so whatever does not look like a window is left out. */
export function planWindows(info: Record<string, unknown> | undefined): PlanWindow[] {
	const listed = info?.unifiedWindows;
	if (!listed || typeof listed !== "object") return [];
	return Object.entries(listed as Record<string, unknown>).flatMap(([type, window]) => {
		const { utilization, resetsAt } = (window ?? {}) as { utilization?: unknown; resetsAt?: unknown };
		// A share here is always a fraction; the shared reader gives percent.
		const percent = typeof utilization === "number" && utilization > 1 ? 100 : normalizeRateLimitUtilization(utilization);
		if (percent === undefined) return [];
		const ends = resetTimestampMs(resetsAt);
		return [{ type, used: percent / 100, ...(ends === undefined ? {} : { resetsAt: ends }) }];
	});
}

/** Why a report says that usage credits are charged. `used-up`: a window of the
 *  plan is full, until `resetsAt`. `room`: every listed window has room, which
 *  fast mode does, and a request Anthropic takes for a third-party app's.
 *  Undefined: nothing was charged to them, or they are how the seat is billed
 *  (an Enterprise seat billed by usage has no windows). */
export function usageCreditsCharge(info: Record<string, unknown> | undefined): { why: "used-up" | "room"; resetsAt?: number } | undefined {
	const covered = coveredByUsageCredits(info);
	if (!covered && (info?.status === "rejected" || info?.overageInUse !== true)) return undefined;
	const windows = planWindows(info);
	const full = windows.filter(({ used }) => Math.round(used * 100) >= 100);
	if (full.length > 0) {
		// The plan answers again once every full window has started over.
		const ends = full.map(({ resetsAt }) => resetsAt);
		return { why: "used-up", ...(ends.every((end) => end !== undefined) ? { resetsAt: Math.max(...ends as number[]) } : {}) };
	}
	if (windows.length > 0) return rateLimitTypeFromInfo(info) === "overage" ? undefined : { why: "room" };
	if (!covered) return undefined;
	const resetsAt = rateLimitResetMs(info);
	return { why: "used-up", ...(resetsAt === undefined ? {} : { resetsAt }) };
}

export function reportPlanWindows(info: Record<string, unknown> | undefined, model: Model<any>): void {
	const windows = planWindows(info);
	if (windows.length > 0) emit({ provider: model.provider, model: model.id, windows });
}

export function reportLimitReached(info: Record<string, unknown> | undefined, model: Model<any>): void {
	const type = rateLimitTypeFromInfo(info);
	const resetsAt = rateLimitResetMs(info);
	emit({
		provider: model.provider,
		model: model.id,
		limitReached: {
			...(typeof type === "string" && type.trim() ? { type: type.trim() } : {}),
			...(resetsAt === undefined ? {} : { resetsAt }),
		},
	});
}
