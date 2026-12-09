import { randomBytes } from "node:crypto";

const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

/**
 * Short, sortable-ish id: timestamp prefix + random suffix.
 * Collision odds are irrelevant at session scale; readability is not.
 */
export function createId(prefix = ""): string {
	const time = Date.now().toString(36);
	const random = Array.from(randomBytes(6), (byte) => ALPHABET[byte % ALPHABET.length]).join("");
	return prefix ? `${prefix}_${time}${random}` : `${time}${random}`;
}
