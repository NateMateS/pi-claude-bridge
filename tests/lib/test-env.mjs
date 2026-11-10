// Preloaded by `npm run test:unit` (and inherited by each test file's process).
// Every bridge default path hangs off piUserDir(), so pointing
// PI_CODING_AGENT_DIR at a scratch dir keeps unit tests off the real
// ~/.pi/agent: its claude-bridge.json cannot change results, and a log
// written after a test deleted its own path override (a query teardown that
// outlives afterEach) lands here instead of the user's diag log.
//
// The home directory is a scratch one too, so a test that leaves
// CLAUDE_CONFIG_DIR unset never reads the developer's Claude Code config:
// the default folder's ~/.claude.json (the account a query starts on,
// claude-login.ts), ~/.claude/settings.json, or the transcripts under
// ~/.claude/projects. Every default path is still derived from os.homedir(),
// so code and tests that build one agree on the scratch home.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function scratchDir(envKey, prefix) {
	if (process.env[envKey]) return process.env[envKey];
	const dir = mkdtempSync(join(tmpdir(), prefix));
	process.env[envKey] = dir;
	process.on("exit", () => {
		try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
	});
	return dir;
}

scratchDir("PI_CODING_AGENT_DIR", "bridge-unit-agent-");
// The runner's own process makes it; each test file's process inherits it.
const home = scratchDir("CLAUDE_BRIDGE_UNIT_HOME", "bridge-unit-home-");
process.env.HOME = home;
process.env.USERPROFILE = home;
