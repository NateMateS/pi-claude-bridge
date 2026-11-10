// What kind of failure ended a Claude Code attempt. A usage limit
// ("rate-limit") is what a resend after a login change keys on
// (claude-login.ts); the other kinds label the debug log.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { classifyClaudeFailure } from "../src/claude-failure.ts";
import { rateLimitResetMs, rateLimitTypeFromInfo } from "../src/rate-limit.ts";

describe("classifyClaudeFailure", () => {
	// Copy → classification table. Keep every observed error shape here so a
	// regex change shows its blast radius.
	const TABLE = [
		["rate_limit", "rate-limit"],
		["You've hit your session limit · resets 7:10pm", "rate-limit"],
		["You've hit your weekly limit · resets Thursday 4am", "rate-limit"],
		["Too many requests", "rate-limit"],
		["Extra usage is disabled for this account", "rate-limit"],
		["overage not provisioned", "rate-limit"],
		// Anthropic's third-party-app rejection follows the system prompt, not
		// the account, and is no usage limit.
		["API Error: 400 Third-party apps now draw from your extra usage, not your plan limits. Add more at claude.ai/settings/usage and keep going.", undefined],
		["You have exceeded your usage quota", "rate-limit"],
		["API quota exceeded for requests", "rate-limit"],
		["status 429 Too Many Requests", "rate-limit"],
		["authentication_failed", "auth"],
		["401 authentication_error", "auth"],
		["OAuth token has expired; please run /login", "auth"],
		["Unauthorized", "auth"],
		// 403/permission_error: this credential cannot serve the request, as 401.
		["permission_error", "auth"],
		["HTTP 403 permission_error", "auth"],
		["OAuth org not allowed: oauth_org_not_allowed", "auth"],
		// Bare "permission denied" is just as likely a filesystem EACCES.
		["EACCES: permission denied, open '/etc/hosts'", undefined],
		["Credit balance is too low", "billing"],
		["billing error: payment required", "billing"],
		["API overloaded", "overloaded"],
		["API Error: 529 overloaded_error", "overloaded"],
		["internal server error", "server"],
		["HTTP 500", "server"],
		["status 503 service unavailable capacity", "overloaded"],
		["socket timeout", "network"],
		["fetch failed", "network"],
		["ECONNRESET while streaming", "network"],
		// Tightened cases (S5): bare numbers and non-usage quota must not match.
		["disk quota exceeded", undefined],
		["the request took 500ms", undefined],
		["processed 429 rows", undefined],
		["line 502 of the file", undefined],
		["invalid request", undefined],
	];

	it("classifies error copy per the table", () => {
		for (const [copy, expected] of TABLE) {
			assert.equal(classifyClaudeFailure(copy), expected, `copy: ${copy}`);
		}
	});

	it("classifies structured status fields before prose", () => {
		assert.equal(classifyClaudeFailure({ status: 429, message: "request rejected" }), "rate-limit");
		assert.equal(classifyClaudeFailure({ statusCode: 401, message: "nope" }), "auth");
		assert.equal(classifyClaudeFailure({ status: 529 }), "overloaded");
		assert.equal(classifyClaudeFailure({ status: 500, message: "boom" }), "server");
		assert.equal(classifyClaudeFailure({ status: 402 }), "billing");
		// Anthropic maps 403 to permission_error (org restrictions,
		// oauth_org_not_allowed); message text alone must also classify.
		assert.equal(classifyClaudeFailure({ status: 403, type: "permission_error", message: "Permission denied" }), "auth");
		assert.equal(classifyClaudeFailure({ type: "permission_error", message: "Your organization does not allow this model" }), "auth");
	});
});

describe("rate-limit payload fields", () => {
	it("normalizes camel/snake rate-limit payload variants", () => {
		const resetSeconds = Math.floor((Date.now() + 60_000) / 1000);
		assert.equal(rateLimitTypeFromInfo({ rate_limit_type: "seven_day_fable" }), "seven_day_fable");
		assert.equal(rateLimitResetMs({ resets_at: resetSeconds }), resetSeconds * 1000);
		assert.equal(rateLimitResetMs({ resetsAt: "2030-01-01T00:00:00Z" }), Date.parse("2030-01-01T00:00:00Z"));
	});
});
