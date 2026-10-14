// The source rules `npm run check:exports` and `check:imports` enforce
// (DEVELOPMENT.md, Runtime), in Node so they run under whatever shell npm
// uses: on Windows that is cmd.exe, which has no `!` and no single quotes.
// Prints each offending line as grep -rn would and exits 1 if there is one.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const RULES = {
	// Pi's loader does not keep a reassigned `export let` in sync for importers.
	exports: /^export (let|var) /,
	// Pi's loader fails a relative `.js` specifier several ways before it finds the `.ts` file.
	imports: /["']\.\.?\/[^"']*\.js["']/,
};

const rule = RULES[process.argv[2]];
if (!rule) {
	console.error(`usage: node tests/lib/check-src.mjs <${Object.keys(RULES).join("|")}>`);
	process.exit(2);
}

const src = fileURLToPath(new URL("../../src", import.meta.url));
let found = 0;
for (const entry of readdirSync(src, { recursive: true, withFileTypes: true })) {
	if (!entry.isFile()) continue;
	const path = join(entry.parentPath, entry.name);
	readFileSync(path, "utf8").split("\n").forEach((line, index) => {
		if (!rule.test(line)) return;
		console.log(`${relative(process.cwd(), path)}:${index + 1}:${line}`);
		found++;
	});
}
process.exit(found > 0 ? 1 : 0);
