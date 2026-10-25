// Claude 5 models can write to the user between tool calls in a way the API
// does not return verbatim: it sends a signed thinking block holding the
// server's summary of that prose (Claude Code's schema calls these "server
// summaries of the prose between tool calls"). Code blocks and exact wording
// in that prose are lost. No display Claude Code 2.1.284 requests returns the
// original: --thinking-display summarized gets a summary, and omitted makes
// Claude Code ask the API for display "updates", which also gets one (empty
// only with CLAUDE_CODE_THINKING_DISPLAY_UPDATES=0). Nothing in a block's text
// tells such a summary from reasoning. The block's kind is in its signature: a
// base64 protobuf message whose field 2 holds a message, whose field 1 holds a
// message, whose field 8 names the kind ("narration" for a note, "thinking"
// for reasoning). Claude Code reads the same field and labels the block
// "summarized"; no SDK field exposes it.
//
// The bridge shows a narration block to Pi as a text block that keeps the
// signature in `textSignature`, and turns it back into the signed thinking
// block Claude Code recorded wherever Pi's history becomes Claude's again
// (convert.ts, native-fork.ts).

/** The kind the bridge shows as text. */
const NARRATION_KIND = "narration";

/** The Pi tool server's MCP instructions. Nothing can recover a narrated code
 *  block, so the model is told up front where text a tool reads must go. Fixed
 *  text, so what Claude Code sends stays the same across a session. */
export const NARRATION_TOOL_NOTE = "Text you write to the user after a tool call in the same turn may reach the session only as a short summary, without code blocks. Put anything a tool must read, such as a script, in that tool call's arguments.";

/** How long a streamed thinking block may grow while the bridge waits for its
 *  signature, in characters of thinking text. A longer block is released as
 *  thinking and streams live from then on. The longest of about 2,000 progress
 *  notes recorded from Claude 5 models was 506 characters. */
export const NARRATION_HOLD_CHARS = 1000;

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** Reads a varint at `at`. Throws past the end or past 64 bits. */
function readVarint(bytes: Uint8Array, at: number): [value: number, next: number] {
	let value = 0;
	for (let shift = 0; shift < 64; shift += 7) {
		if (at >= bytes.length) throw new Error("truncated varint");
		const byte = bytes[at++];
		value += (byte & 0x7f) * 2 ** shift;
		if ((byte & 0x80) === 0) return [value, at];
	}
	throw new Error("varint too long");
}

/** The bytes of the first length-delimited field `field` of the protobuf
 *  message `bytes`. Throws on a malformed message. */
function lengthDelimitedField(bytes: Uint8Array, field: number): Uint8Array | undefined {
	let at = 0;
	let found: Uint8Array | undefined;
	while (at < bytes.length) {
		const [key, afterKey] = readVarint(bytes, at);
		at = afterKey;
		const wireType = key % 8;
		const number = Math.floor(key / 8);
		if (wireType === 0) {
			at = readVarint(bytes, at)[1];
		} else if (wireType === 1) {
			at += 8;
		} else if (wireType === 5) {
			at += 4;
		} else if (wireType === 2) {
			const [length, afterLength] = readVarint(bytes, at);
			at = afterLength + length;
			if (at > bytes.length) throw new Error("truncated field");
			if (number === field && !found) found = bytes.subarray(afterLength, at);
		} else {
			throw new Error(`unsupported wire type ${wireType}`);
		}
		if (at > bytes.length) throw new Error("truncated field");
	}
	return found;
}

/** The block kind a Claude thinking signature names, or undefined when the
 *  signature is absent, not base64 protobuf, or names none. */
export function signatureBlockKind(signature: unknown): string | undefined {
	if (typeof signature !== "string" || signature.length === 0 || !BASE64.test(signature)) return undefined;
	try {
		const envelope = lengthDelimitedField(Buffer.from(signature, "base64"), 2);
		const block = envelope && lengthDelimitedField(envelope, 1);
		const kind = block && lengthDelimitedField(block, 8);
		return kind ? Buffer.from(kind).toString("utf8") : undefined;
	} catch {
		return undefined;
	}
}

/** Whether a thinking block with this signature is a progress note for the
 *  user rather than reasoning. */
export function isNarrationSignature(signature: unknown): signature is string {
	return signatureBlockKind(signature) === NARRATION_KIND;
}
