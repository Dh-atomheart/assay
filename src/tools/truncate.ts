/**
 * Output truncation at the tool boundary.
 *
 * A tool never decides to hand the model a megabyte "because it fits": the
 * result is cut to a line and character budget, the cut is stated explicitly,
 * and the full text is spilled to a file the model can Read deliberately.
 */

import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sliceHead } from "./text.ts";

export const DEFAULT_MAX_LINES = 2000;
export const DEFAULT_MAX_CHARS = 50_000;

export interface TruncateOptions {
	/** Maximum lines kept in the returned text. Default: 2000. */
	maxLines?: number;
	/** Maximum characters kept in the returned text. Default: 50000. */
	maxChars?: number;
	/** When set, the full text is written under this directory when truncation occurs. */
	spillDir?: string;
	/** Prefix for the spill file name, e.g. "bash" or "grep". */
	label?: string;
}

export interface TruncateResult {
	text: string;
	truncated: boolean;
	spillPath?: string;
}

function sanitizeLabel(label: string): string {
	const cleaned = label.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
	return cleaned.length > 0 ? cleaned.slice(0, 40) : "output";
}

/**
 * Keep the head of `text` within the line and character budgets.
 *
 * The marker appended to a truncated result always says how many lines were
 * shown and, when spilling succeeded, where the complete text lives.
 */
export function truncateOutput(text: string, options: TruncateOptions = {}): TruncateResult {
	const maxLines = Math.max(0, options.maxLines ?? DEFAULT_MAX_LINES);
	const maxChars = Math.max(0, options.maxChars ?? DEFAULT_MAX_CHARS);
	if (text.length === 0) return { text, truncated: false };

	const lines = text.split("\n");
	const endsWithNewline = text.endsWith("\n");
	const totalLines = endsWithNewline ? lines.length - 1 : lines.length;

	let truncated = totalLines > maxLines;
	let body = lines.slice(0, maxLines).join("\n");
	if (body.length > maxChars) {
		truncated = true;
		// Prefer cutting on a line boundary when that keeps most of the budget.
		const newline = body.lastIndexOf("\n", maxChars);
		const cut = newline > maxChars * 0.5 ? newline : maxChars;
		body = sliceHead(body, cut);
	}

	if (!truncated) return { text, truncated: false };

	let spillPath: string | undefined;
	if (options.spillDir) {
		try {
			mkdirSync(options.spillDir, { recursive: true });
			const name = `${sanitizeLabel(options.label ?? "output")}-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}.txt`;
			spillPath = join(options.spillDir, name);
			writeFileSync(spillPath, text, "utf8");
		} catch {
			spillPath = undefined;
		}
	}

	const shownLines = body.length === 0 ? 0 : body.split("\n").length;
	const marker = [
		`[Output truncated: showing ${shownLines} of ${totalLines} lines`,
		spillPath ? `full output: ${spillPath}` : "narrow the request or use offset/limit to see more",
	].join("; ");
	return { text: `${body}\n\n${marker}]`, truncated: true, spillPath };
}
