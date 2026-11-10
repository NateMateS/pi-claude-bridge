// What kind of failure ended a Claude Code attempt, read from its error copy
// or status. The bridge acts on "rate-limit" (a usage limit: claude-login.ts
// sends the request again once if the login moved to another account); the
// other kinds only label the debug log.

import { isThirdPartyAppRejection } from "./third-party-rejection.ts";

export type ClaudeFailureKind = "auth" | "billing" | "rate-limit" | "overloaded" | "server" | "network";

// An HTTP status code counts only in an http-ish context ("status 429",
// "HTTP 500", "API Error: 529", "code: 401") — a bare 3-digit number in prose
// ("took 500ms", "line 502") must not classify (S5).
function httpStatusInText(normalized: string): number | undefined {
	const match = /\b(?:http|https|status(?: code)?|error|code)\b[^a-z0-9]{0,4}([45]\d\d)\b/.exec(normalized);
	return match ? Number(match[1]) : undefined;
}

function classifyStatusCode(status: number): ClaudeFailureKind | undefined {
	if (status === 401) return "auth";
	// Anthropic maps 403 to permission_error (org restrictions,
	// oauth_org_not_allowed): this credential cannot serve the request.
	if (status === 403) return "auth";
	if (status === 402) return "billing";
	if (status === 429) return "rate-limit";
	if (status === 529) return "overloaded";
	if (status >= 500 && status <= 599) return "server";
	return undefined;
}

export function classifyClaudeFailure(value: unknown): ClaudeFailureKind | undefined {
	const details: unknown[] = [value];
	let numericStatus: number | undefined;
	if (value && typeof value === "object") {
		const record = value as Record<string, unknown>;
		details.push(record.name, record.type, record.message, record.code, record.status, record.statusCode, record.body, record.error);
		for (const field of [record.status, record.statusCode]) {
			if (typeof field === "number" && Number.isInteger(field)) { numericStatus = field; break; }
		}
	}
	const text = details.map((detail) => {
		if (typeof detail === "string" || typeof detail === "number") return String(detail);
		try { return JSON.stringify(detail ?? ""); } catch { return String(detail); }
	}).join(" ");
	// Anthropic's third-party-app rejection depends on the system prompt, not
	// the account, and is not a usage limit.
	if (isThirdPartyAppRejection(text)) return undefined;
	const normalized = text.toLowerCase().replace(/[_-]+/g, " ");
	// Structured status fields are unambiguous — classify them before prose.
	const statusKind = numericStatus !== undefined ? classifyStatusCode(numericStatus) : undefined;
	if (statusKind) return statusKind;
	// `permission error` covers the API's permission_error type (403); the bare
	// words "permission denied" alone stay unclassified — they are just as likely
	// a filesystem EACCES.
	if (/authentication (?:failed|error)|permission error|oauth org not allowed|oauth token.*expired|token.*expired|unauthorized|invalid token|login required|please run .*login|not logged in/.test(normalized)
		|| httpStatusInText(normalized) === 401 || httpStatusInText(normalized) === 403) return "auth";
	// Extra Usage is controlled by Claude account settings. A request asking for
	// it means the current model allowance was rejected, not that Pi should make
	// a billing-policy decision.
	if (/extra usage|overage/.test(normalized)) return "rate-limit";
	if (/billing error|payment|required.*billing|credit balance.*(?:low|insufficient|empty)|insufficient credits/.test(normalized)) return "billing";
	// `quota` alone is ambiguous ("disk quota exceeded") — require rate/usage
	// context words alongside it.
	const quotaInUsageContext = /\bquota\b/.test(normalized) && /\b(?:rate|usage|limits?|requests?|tokens?|messages?|api)\b/.test(normalized);
	if (/\brate limit|usage limit|session limit|weekly limit|monthly limit|limit reached|you(?:'|’)ve hit your .* limit|too many requests|resets? (?:at )?\d/.test(normalized)
		|| quotaInUsageContext
		|| httpStatusInText(normalized) === 429) return "rate-limit";
	if (/overloaded|capacity/.test(normalized) || httpStatusInText(normalized) === 529) return "overloaded";
	const statusInText = httpStatusInText(normalized);
	if (/server error|internal server/.test(normalized) || (statusInText !== undefined && statusInText >= 500)) return "server";
	if (/network|timeout|timed out|socket|econn|connection closed|fetch failed|unexpected end|\beof\b/.test(normalized)) return "network";
	return undefined;
}
