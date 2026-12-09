/**
 * The LS tool: one directory level, directories first, with sizes and
 * modification times for files.
 */

import { lstat, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { JsonObject, Tool, ToolContext, ToolResult } from "../core/types.ts";
import { displayPath, resolvePath } from "./paths.ts";
import { formatBytes, optionalStringArg } from "./text.ts";

const MAX_ENTRIES = 300;

interface ListedEntry {
	name: string;
	isDirectory: boolean;
	isSymlink: boolean;
	size: number;
	mtimeMs: number;
	hidden: boolean;
}

function pad(value: number): string {
	return String(value).padStart(2, "0");
}

function formatTimestamp(milliseconds: number): string {
	const date = new Date(milliseconds);
	return (
		`${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
		`${pad(date.getHours())}:${pad(date.getMinutes())}`
	);
}

function summarizeLs(args: JsonObject): string {
	const path = typeof args.path === "string" && args.path.trim() !== "" ? args.path : ".";
	return `LS(${path})`;
}

export const lsTool: Tool = {
	name: "LS",
	label: "LS",
	description:
		"List one directory level. Directories come first and end with \"/\"; files show size and modification time.\n\n" +
		"- path defaults to the working directory.\n" +
		"- Hidden entries are included and counted in a note.\n" +
		"- Capped at 300 entries; the number omitted is reported.\n" +
		"- Does not recurse: use Glob or Grep for a deeper search.",
	parameters: {
		type: "object",
		properties: {
			path: { type: "string", description: "Directory to list. Default: working directory." },
		},
		additionalProperties: false,
	},
	readOnly: true,
	concurrency: "parallel",
	snippet: "List one directory level",
	guidelines: ["Use LS to understand a project's layout before reading files."],
	render: "none",
	validate(args) {
		const path = optionalStringArg(args, "path");
		const normalized: JsonObject = {};
		if (path !== undefined && path.trim() !== "") normalized.path = path;
		return normalized;
	},
	summarize(args) {
		return summarizeLs(args);
	},
	async execute(args: JsonObject, ctx: ToolContext): Promise<ToolResult> {
		const requestedPath = optionalStringArg(args, "path");
		const root = resolvePath(ctx.cwd, requestedPath && requestedPath.trim() !== "" ? requestedPath : ".");
		const display = displayPath(ctx.cwd, root);

		if (ctx.signal.aborted) throw new Error("LS aborted.");

		let info;
		try {
			info = await stat(root);
		} catch {
			throw new Error(`Cannot list "${display}": path not found.`);
		}
		if (!info.isDirectory()) {
			throw new Error(`Cannot list "${display}": it is a file. Use Read to read it.`);
		}

		let dirents;
		try {
			dirents = await readdir(root, { withFileTypes: true });
		} catch (error) {
			throw new Error(`Cannot list "${display}": ${error instanceof Error ? error.message : String(error)}`);
		}

		const entries: ListedEntry[] = [];
		for (const dirent of dirents) {
			const isDirectory = dirent.isDirectory();
			let size = 0;
			let mtimeMs = 0;
			try {
				const fileInfo = await lstat(join(root, dirent.name));
				size = fileInfo.size;
				mtimeMs = fileInfo.mtimeMs;
			} catch {
				// Entry vanished while listing; still show its name.
			}
			entries.push({
				name: dirent.name,
				isDirectory,
				isSymlink: dirent.isSymbolicLink(),
				size,
				mtimeMs,
				hidden: dirent.name.startsWith("."),
			});
		}

		entries.sort((left, right) => {
			if (left.isDirectory !== right.isDirectory) return left.isDirectory ? -1 : 1;
			return left.name.toLowerCase().localeCompare(right.name.toLowerCase());
		});

		const hidden = entries.filter((entry) => entry.hidden).length;
		const shown = entries.slice(0, MAX_ENTRIES);
		const omitted = entries.length - shown.length;

		if (entries.length === 0) {
			return {
				content: [{ type: "text", text: `${display} is empty.` }],
				details: { path: display, entries: 0, omitted: 0, hidden: 0 },
			};
		}

		const nameWidth = Math.max(20, ...shown.map((entry) => entry.name.length + (entry.isSymlink ? 1 : 0)));
		const lines = shown.map((entry) => {
			const suffix = entry.isSymlink ? "@" : "";
			const name = `${entry.name}${suffix}`;
			if (entry.isDirectory) return `  ${name}/`;
			return `  ${name.padEnd(nameWidth)}  ${formatBytes(entry.size).padStart(9)}  ${formatTimestamp(entry.mtimeMs)}`;
		});

		let text = `${display}:`;
		if (hidden > 0) text += `  [${hidden} hidden ${hidden === 1 ? "entry" : "entries"}]`;
		text += `\n${lines.join("\n")}`;
		if (omitted > 0) text += `\n\n[${omitted} more entries omitted.]`;

		return {
			content: [{ type: "text", text }],
			details: { path: display, entries: shown.length, omitted, hidden },
		};
	},
};
