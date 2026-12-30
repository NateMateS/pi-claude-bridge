// Shared mutable SDK query factory + its test seam: tests swap it once and
// every spawn path honors it.

import { query } from "@anthropic-ai/claude-agent-sdk";
import { chosenAccount, startKeptToAccount } from "./chosen-account.ts";

export type SdkQueryFactory = typeof query;

let sdkQueryFactory: SdkQueryFactory = query;

/** Starts a query through the current factory, so a swapped test factory
 *  reaches every spawn path. Every child that is given a prompt starts here:
 *  one whose environment names an account gets its prompt only once Claude
 *  Code says it uses that account (chosen-account.ts). */
export function sdkQuery(params: Parameters<SdkQueryFactory>[0]): ReturnType<SdkQueryFactory> {
	const account = chosenAccount(params.options?.env);
	return account ? startKeptToAccount(sdkQueryFactory, params, account) : sdkQueryFactory(params);
}

/** Starts a child that never gets a prompt, to ask it something. */
export function sdkChildWithoutPrompt(options: NonNullable<Parameters<SdkQueryFactory>[0]["options"]>): ReturnType<SdkQueryFactory> {
	const { signal } = options.abortController ?? new AbortController();
	async function* nothing(): AsyncGenerator<never> {
		await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
	}
	return sdkQueryFactory({ prompt: nothing(), options });
}

/** Test seam for exercising the real bridge retry/session orchestration without
 *  spending Claude usage. Production never calls this. */
export function __testSetSdkQueryFactory(factory?: SdkQueryFactory): void {
	sdkQueryFactory = factory ?? query;
}
