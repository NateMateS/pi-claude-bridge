import assert from "node:assert/strict";
import { statSync } from "node:fs";

// Windows keeps no POSIX permission bits: chmod only toggles read-only, and
// stat reports 0o666 for a writable file or directory whatever mode it was
// given. A mode is checkable only where the platform stores one.
export function assertMode(path, mode) {
	if (process.platform === "win32") return;
	assert.equal(statSync(path).mode & 0o777, mode);
}
