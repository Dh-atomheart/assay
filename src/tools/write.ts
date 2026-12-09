/**
 * The Write tool: whole-file creation and replacement with an explicit
 * overwrite contract.
 */

import { mkdir, readFile, stat } from "node:fs/promises";
import { dirname } from "node:path";
import type { JsonObject, Tool, ToolContext, ToolResult } from "../core/types.ts";
import { isErrnoException, sha256, writeFileAtomic } from "./files.ts";
import { diffStat } from "./diff.ts";
import { displayPath, resolvePath } from "./paths.ts";
import { countLines, optionalBooleanArg, requireStringArg } from "./text.ts";

function contentArg(args: JsonObject): string {
	const value = args.content;
	if (value === undefined || value === null) throw new Error("content is required.");
	if (typeof value !== "string") throw new Error("content must be a string.");
	return value;
}

function summarizeWrite(args: JsonObject, cwd: string): string {
	const raw = args.path;
	if (typeof raw !== "string" || raw.trim() === "") return "Write(?)";
	try {
		return `Write(${displayPath(cwd, resolvePath(cwd, raw))})`;
	} catch {
		return `Write(${raw})`;
	}
}

export const writeTool: Tool = {
	name: "Write",
	label: "Write",
	description:
		"Create a new file or replace an existing one. Missing parent directories are created.\n\n" +
		"- New files: returns \"Created <path> (N lines)\".\n" +
		"- Existing files: refused unless the file was read this session and is unchanged on disk. Pass overwrite: true to force a replacement you know is safe.\n" +
		"- Prefer Edit for a small change to an existing file: Write replaces the whole content and any line you omit is lost.\n\n" +
		"The write is atomic (temp file plus rename), so an interrupted write leaves the old file intact.",
	parameters: {
		type: "object",
		properties: {
			path: { type: "string", description: "File to create or replace, relative or absolute." },
			content: { type: "string", description: "Complete new contents of the file." },
			overwrite: {
				type: "boolean",
				description: "Replace an existing file that has not been read or has changed. Default: false.",
			},
		},
		required: ["path", "content"],
		additionalProperties: false,
	},
	readOnly: false,
	concurrency: "exclusive",
	snippet: "Create or replace a file",
	guidelines: [
		"Read an existing file before overwriting it, or pass overwrite: true deliberately.",
		"Use Edit for targeted changes; Write replaces the entire file.",
	],
	render: "write",
	validate(args) {
		const path = requireStringArg(args, "path");
		const content = contentArg(args);
		const overwrite = optionalBooleanArg(args, "overwrite");
		const normalized: JsonObject = { path, content };
		if (overwrite !== undefined) normalized.overwrite = overwrite;
		return normalized;
	},
	summarize(args, ctx) {
		return summarizeWrite(args, ctx.cwd);
	},
	async execute(args: JsonObject, ctx: ToolContext): Promise<ToolResult> {
		const rawPath = requireStringArg(args, "path");
		const content = contentArg(args);
		const overwrite = optionalBooleanArg(args, "overwrite") ?? false;
		const absolute = resolvePath(ctx.cwd, rawPath);
		const display = displayPath(ctx.cwd, absolute);

		if (ctx.signal.aborted) throw new Error("Write aborted.");

		let exists = false;
		let oldContent: string | undefined;
		try {
			const info = await stat(absolute);
			if (info.isDirectory()) {
				throw new Error(`Cannot write "${display}": it is a directory.`);
			}
			exists = true;
			oldContent = await readFile(absolute, "utf8");
		} catch (error) {
			if (isErrnoException(error, "ENOENT")) {
				exists = false;
			} else if (error instanceof Error && error.message.startsWith("Cannot write")) {
				throw error;
			} else {
				throw new Error(`Cannot write "${display}": ${error instanceof Error ? error.message : String(error)}`);
			}
		}

		if (exists && !overwrite) {
			if (!ctx.files.get(absolute)) {
				throw new Error(
					`File "${display}" already exists but has not been read in this session. ` +
						"Read it first, or pass overwrite: true to replace it.",
				);
			}
			if (await ctx.files.isStale(absolute)) {
				throw new Error(
					`File "${display}" changed on disk since it was read. ` +
						"Read it again, or pass overwrite: true to replace it anyway.",
				);
			}
		}

		await mkdir(dirname(absolute), { recursive: true });
		try {
			await writeFileAtomic(absolute, content);
		} catch (error) {
			throw new Error(`Cannot write "${display}": ${error instanceof Error ? error.message : String(error)}`);
		}

		const written = Buffer.from(content, "utf8");
		const newLines = countLines(content);
		// A new file is all additions; an overwrite is measured against what was
		// on disk. Reporting "0 added" for a brand-new file was a rendering bug.
		const stats =
			exists && oldContent !== undefined
				? diffStat(oldContent, content)
				: { added: newLines, removed: 0 };

		const info = await stat(absolute);
		ctx.files.markRead(absolute, { mtimeMs: info.mtimeMs, size: info.size, hash: sha256(written) });

		const noun = `${newLines} line${newLines === 1 ? "" : "s"}`;
		const summary = !exists
			? `Created ${display} (${noun})`
			: stats.removed > 0
				? `Overwrote ${display} (${noun}, ${stats.removed} removed)`
				: `Overwrote ${display} (${noun})`;

		return {
			content: [{ type: "text", text: summary }],
			details: {
				path: display,
				created: !exists,
				lines: newLines,
				added: stats.added,
				removed: stats.removed,
				bytes: written.length,
			},
		};
	},
};
