// Synthetic Claude thinking signatures in the envelope Claude Code reads a
// block's kind from: base64 protobuf, field 2 holding a message whose field 1
// holds a message whose field 8 is the kind. Fields of every wire type the
// decoder must skip surround the path. The values are made up.

function varint(value) {
	const bytes = [];
	do {
		let byte = value % 128;
		value = Math.floor(value / 128);
		if (value > 0) byte |= 0x80;
		bytes.push(byte);
	} while (value > 0);
	return Buffer.from(bytes);
}

const key = (field, wireType) => varint(field * 8 + wireType);
const bytesField = (field, bytes) => Buffer.concat([key(field, 2), varint(bytes.length), bytes]);
const varintField = (field, value) => Buffer.concat([key(field, 0), varint(value)]);
const fixed64Field = (field) => Buffer.concat([key(field, 1), Buffer.alloc(8, 7)]);
const fixed32Field = (field) => Buffer.concat([key(field, 5), Buffer.alloc(4, 3)]);

/** A signature whose block kind is `kind`, made distinct by `salt`. With no
 *  kind the inner message lacks field 8. */
export function blockSignature(kind, salt = "") {
	const block = Buffer.concat([
		varintField(2, 300),
		bytesField(5, Buffer.from(`block-${salt}`)),
		...(kind === undefined ? [] : [bytesField(8, Buffer.from(kind))]),
		fixed32Field(9),
	]);
	const envelope = Buffer.concat([varintField(3, 1), bytesField(1, block), fixed64Field(4)]);
	return Buffer.concat([
		bytesField(1, Buffer.from("fixture-model")),
		bytesField(2, envelope),
		bytesField(3, Buffer.alloc(48, 0xab)),
	]).toString("base64");
}

export const narrationSignature = (salt) => blockSignature("narration", salt);
export const reasoningSignature = (salt) => blockSignature("thinking", salt);
