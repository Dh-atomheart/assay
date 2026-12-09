/**
 * Text and argument helpers shared by the built-in tools.
 *
 * Everything here is deliberately small and dependency-free: line splitting,
 * byte formatting, binary/image sniffing, and strict readers for tool
 * arguments (the trust boundary between model output and our code).
 */

import type { JsonObject } from "../core/types.ts";

/** Longest line Read will print before cutting it with a marker. */
export const MAX_LINE_LENGTH = 2000;

/** `Read` returns this many lines when the caller passes no limit. */
export const DEFAULT_READ_LINES = 2000;

/**
 * Split text into lines, accepting LF, CRLF, and lone CR. A trailing line
 * terminator does not create an extra empty line.
 */
export function splitLines(text: string): string[] {
	if (text.length === 0) return [];
	const lines = text.split(/\r\n|\n|\r/);
	if (lines.length > 0 && lines[lines.length - 1] === "" && /(?:\r\n|\n|\r)$/.test(text)) {
		lines.pop();
	}
	return lines;
}

/** Count lines the same way editors do; an empty file has zero lines. */
export function countLines(text: string): number {
	return splitLines(text).length;
}

/** Strip a UTF-8 byte-order mark, reporting whether one was present. */
export function stripBom(text: string): { bom: boolean; text: string } {
	if (text.charCodeAt(0) === 0xfeff) return { bom: true, text: text.slice(1) };
	return { bom: false, text };
}

/** Cut a line of display text, remembering what an ellipsis replaced. */
export function truncateLine(line: string, maxChars: number = MAX_LINE_LENGTH): string {
	if (line.length <= maxChars) return line;
	return `${sliceHead(line, maxChars)}… [truncated, ${line.length} chars]`;
}

/** First `maxUnits` UTF-16 units, without splitting a surrogate pair. */
export function sliceHead(text: string, maxUnits: number): string {
	const end = Math.max(0, maxUnits);
	if (end >= text.length) return text;
	const last = text.charCodeAt(end - 1);
	const next = text.charCodeAt(end);
	const splitsPair = last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
	return text.slice(0, splitsPair ? end - 1 : end);
}

/** Last `maxUnits` UTF-16 units, without splitting a surrogate pair. */
export function sliceTail(text: string, maxUnits: number): string {
	if (maxUnits <= 0) return "";
	const start = Math.max(0, text.length - maxUnits);
	if (start === 0) return text;
	const first = text.charCodeAt(start);
	const previous = text.charCodeAt(start - 1);
	const splitsPair = previous >= 0xd800 && previous <= 0xdbff && first >= 0xdc00 && first <= 0xdfff;
	return text.slice(splitsPair ? start + 1 : start);
}

/** Human-readable byte count for listings and truncation notices. */
export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
	const units = ["B", "KB", "MB", "GB", "TB"];
	let value = bytes;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit += 1;
	}
	const rendered = unit === 0 ? String(Math.round(value)) : value >= 100 ? value.toFixed(0) : value.toFixed(1);
	return `${rendered} ${units[unit]}`;
}

/**
 * Binary sniffing: the NUL byte is the one signal that reliably separates
 * source files from executables, archives, and images across platforms.
 */
export function isProbablyBinary(buffer: Uint8Array): boolean {
	const limit = Math.min(buffer.length, 8192);
	for (let index = 0; index < limit; index += 1) {
		if (buffer[index] === 0) return true;
	}
	return false;
}

const IMAGE_EXTENSIONS: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
};

/**
 * Detect a supported image by magic bytes first, then by extension. Magic
 * wins because a .png that is actually text should not become an image block;
 * extension is the fallback for formats whose header varies (JPEG).
 */
export function detectImageMime(buffer: Uint8Array, filePath: string): string | undefined {
	if (buffer.length >= 8) {
		if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return "image/png";
		if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image/jpeg";
		if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) return "image/gif";
		if (
			buffer.length >= 12 &&
			buffer[0] === 0x52 &&
			buffer[1] === 0x49 &&
			buffer[2] === 0x46 &&
			buffer[3] === 0x46 &&
			buffer[8] === 0x57 &&
			buffer[9] === 0x45 &&
			buffer[10] === 0x42 &&
			buffer[11] === 0x50
		) {
			return "image/webp";
		}
	}
	const lower = filePath.toLowerCase();
	const dot = lower.lastIndexOf(".");
	if (dot === -1) return undefined;
	return IMAGE_EXTENSIONS[lower.slice(dot)];
}

// ---------------------------------------------------------------------------
// Argument readers
//
// Tool arguments arrive as untyped JSON. These helpers are the boundary where
// that JSON becomes trusted values, so every failure names the parameter.
// ---------------------------------------------------------------------------

/** Read a required non-empty string argument. */
export function requireStringArg(args: JsonObject, name: string): string {
	const value = args[name];
	if (value === undefined || value === null) throw new Error(`${name} is required.`);
	if (typeof value !== "string") throw new Error(`${name} must be a string.`);
	if (value.trim() === "") throw new Error(`${name} must not be empty.`);
	return value;
}

/** Read an optional string argument; null and undefined mean "absent". */
export function optionalStringArg(args: JsonObject, name: string): string | undefined {
	const value = args[name];
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string") throw new Error(`${name} must be a string.`);
	return value;
}

/** Read an optional integer greater than zero. */
export function optionalPositiveIntArg(args: JsonObject, name: string): number | undefined {
	const value = args[name];
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
		throw new Error(`${name} must be a positive integer.`);
	}
	return value;
}

/** Read an optional integer greater than or equal to zero. */
export function optionalNonNegativeIntArg(args: JsonObject, name: string): number | undefined {
	const value = args[name];
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
		throw new Error(`${name} must be a non-negative integer.`);
	}
	return value;
}

/** Read an optional boolean argument. */
export function optionalBooleanArg(args: JsonObject, name: string): boolean | undefined {
	const value = args[name];
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "boolean") throw new Error(`${name} must be a boolean.`);
	return value;
}

/** Strip very long single-line strings for summaries and log labels. */
export function oneLine(text: string, maxChars = 120): string {
	const flattened = text.replace(/\s+/g, " ").trim();
	return truncateLine(flattened, maxChars);
}
