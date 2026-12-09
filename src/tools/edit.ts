/**
 * The Edit tool: exact-string replacement with read-before-edit, staleness
 * checks, uniqueness, indentation preservation, and an atomic write.
 */

import { readFile, stat } from "node:fs/promises";
import type { JsonObject, Tool, ToolContext, ToolResult } from "../core/types.ts";
import { unifiedDiff } from "./diff.ts";
import { isErrnoException, sha256, writeFileAtomic } from "./files.ts";
import { displayPath, resolvePath } from "./paths.ts";
import { optionalBooleanArg, requireStringArg, stripBom } from "./text.ts";

interface Match {
	/** The exact text found in the file (its line endings may differ from the argument). */
	text: string;
	index: number;
	count: number;
}

function newStringArg(args: JsonObject): string {
	const value = args.new_string;
	if (value === undefined || value === null) throw new Error("new_string is required.");
	if (typeof value !== "string") throw new Error("new_string must be a string.");
	return value;
}

function countOccurrences(haystack: string, needle: string): number {
	let count = 0;
	let index = haystack.indexOf(needle);
	while (index !== -1) {
		count += 1;
		index = haystack.indexOf(needle, index + needle.length);
	}
	return count;
}

function findMatch(content: string, oldString: string): Match | undefined {
	const candidates = [oldString];
	if (content.includes("\r\n") && !oldString.includes("\r\n")) {
		candidates.push(oldString.replace(/\r?\n/g, "\r\n"));
	}
	if (!content.includes("\r\n") && oldString.includes("\r\n")) {
		candidates.push(oldString.replace(/\r\n/g, "\n"));
	}
	for (const candidate of candidates) {
		const index = content.indexOf(candidate);
		if (index !== -1) return { text: candidate, index, count: countOccurrences(content, candidate) };
	}
	return undefined;
}

/**
 * Re-indent replacement text when the match starts after leading whitespace.
 * The first line lands at the match position (already after the prefix);
 * later lines receive the same prefix so a multi-line replacement keeps the
 * indentation of the code it replaces.
 */
function shiftIndent(text: string, prefix: string): string {
	if (prefix === "") return text;
	return text
		.split("\n")
		.map((line, index) => (index === 0 || line === "" ? line : `${prefix}${line}`))
		.join("\n");
}

function convertLineEndings(text: string, eol: string): string {
	return text.split("\n").join(eol);
}

function diffStats(diff: string): { added: number; removed: number } {
	let added = 0;
	let removed = 0;
	for (const line of diff.split("\n")) {
		if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
		else if (line.startsWith("-") && !line.startsWith("---")) removed += 1;
	}
	return { added, removed };
}

function summarizeEdit(args: JsonObject, cwd: string): string {
	const raw = args.path;
	if (typeof raw !== "string" || raw.trim() === "") return "Edit(?)";
	try {
		return `Edit(${displayPath(cwd, resolvePath(cwd, raw))})`;
	} catch {
		return `Edit(${raw})`;
	}
}

export const editTool: Tool = {
	name: "Edit",
	label: "Edit",
	description:
		"Replace an exact string in a file. Read the file first: the tool refuses files not read this session.\n\n" +
		"- old_string must match exactly and appear exactly once. Include enough surrounding text to be unique, or set replace_all: true to change every occurrence.\n" +
		"- new_string may be empty to delete the matched text. Indentation at the match site is preserved for added lines.\n" +
		"- Refuses when the file changed on disk since the last Read; read it again and retry.\n" +
		"- Line endings and a UTF-8 BOM are preserved. Returns a unified diff.",
	parameters: {
		type: "object",
		properties: {
			path: { type: "string", description: "File to edit, relative or absolute." },
			old_string: { type: "string", description: "Exact text to replace. Must appear exactly once unless replace_all is true." },
			new_string: { type: "string", description: "Replacement text. Use an empty string to delete." },
			replace_all: { type: "boolean", description: "Replace every occurrence instead of requiring uniqueness. Default: false." },
		},
		required: ["path", "old_string", "new_string"],
		additionalProperties: false,
	},
	readOnly: false,
	concurrency: "exclusive",
	snippet: "Replace exact text in a file",
	guidelines: [
		"Read the file before editing it; Edit rejects stale or unseen files.",
		"Keep old_string short but unique, and copy it exactly from the Read output without line-number prefixes.",
	],
	render: "edit",
	validate(args) {
		const path = requireStringArg(args, "path");
		const oldString = requireStringArg(args, "old_string");
		const newString = newStringArg(args);
		const replaceAll = optionalBooleanArg(args, "replace_all");
		const normalized: JsonObject = { path, old_string: oldString, new_string: newString };
		if (replaceAll !== undefined) normalized.replace_all = replaceAll;
		return normalized;
	},
	summarize(args, ctx) {
		return summarizeEdit(args, ctx.cwd);
	},
	async execute(args: JsonObject, ctx: ToolContext): Promise<ToolResult> {
		const rawPath = requireStringArg(args, "path");
		const oldString = requireStringArg(args, "old_string");
		const newString = newStringArg(args);
		const replaceAll = optionalBooleanArg(args, "replace_all") ?? false;
		const absolute = resolvePath(ctx.cwd, rawPath);
		const display = displayPath(ctx.cwd, absolute);

		let info;
		try {
			info = await stat(absolute);
		} catch (error) {
			if (isErrnoException(error, "ENOENT")) {
				throw new Error(`Cannot edit "${display}": file not found.`);
			}
			throw new Error(`Cannot edit "${display}": ${error instanceof Error ? error.message : String(error)}`);
		}
		if (info.isDirectory()) {
			throw new Error(`Cannot edit "${display}": it is a directory.`);
		}

		if (!ctx.files.get(absolute)) {
			throw new Error(`File "${display}" has not been read in this session. Read it first, then retry the edit.`);
		}
		if (await ctx.files.isStale(absolute)) {
			throw new Error(`File "${display}" changed on disk since last read. Read it again before editing.`);
		}

		if (ctx.signal.aborted) throw new Error("Edit aborted.");

		const buffer = await readFile(absolute);
		const stripped = stripBom(buffer.toString("utf8"));
		const content = stripped.text;
		const match = findMatch(content, oldString);

		if (!match) {
			throw new Error(
				`old_string was not found in "${display}". Read the file again and copy the exact text, ` +
					"including indentation, punctuation, and line breaks.",
			);
		}
		if (match.count > 1 && !replaceAll) {
			throw new Error(
				`old_string appears ${match.count} times in "${display}". ` +
					"Add more surrounding text to make it unique, or pass replace_all: true to replace every occurrence.",
			);
		}

		const lineStart = content.lastIndexOf("\n", match.index - 1) + 1;
		const prefix = content.slice(lineStart, match.index);
		const normalizedNew = newString.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
		const indented = /^[ \t]*$/.test(prefix) && prefix.length > 0 ? shiftIndent(normalizedNew, prefix) : normalizedNew;

		const crlfCount = content.split("\r\n").length - 1;
		const lfCount = content.replace(/\r\n/g, "").split("\n").length - 1;
		const replacement = convertLineEndings(indented, crlfCount > lfCount ? "\r\n" : "\n");

		const replacements = replaceAll ? match.count : 1;
		const newContent = replaceAll
			? content.split(match.text).join(replacement)
			: content.slice(0, match.index) + replacement + content.slice(match.index + match.text.length);

		const diff = unifiedDiff(content, newContent, display, 3);
		const stats = diffStats(diff);
		const finalContent = `${stripped.bom ? "\uFEFF" : ""}${newContent}`;

		await writeFileAtomic(absolute, finalContent);

		const written = Buffer.from(finalContent, "utf8");
		const after = await stat(absolute);
		ctx.files.markRead(absolute, { mtimeMs: after.mtimeMs, size: after.size, hash: sha256(written) });

		const noun = replacements === 1 ? "replacement" : "replacements";
		return {
			content: [{ type: "text", text: `Edited ${display} (${replacements} ${noun}, +${stats.added} -${stats.removed}).` }],
			details: {
				path: display,
				diff,
				replacements,
				added: stats.added,
				removed: stats.removed,
			},
		};
	},
};
