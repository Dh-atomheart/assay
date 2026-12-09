/**
 * The Glob tool: find files by pattern, newest first.
 */

import { stat } from "node:fs/promises";
import type { JsonObject, Tool, ToolContext, ToolResult } from "../core/types.ts";
import { walkFiles, type WalkStats } from "./files.ts";
import { displayPath, matchesGlob, resolvePath } from "./paths.ts";
import { optionalStringArg, requireStringArg } from "./text.ts";

const MAX_RESULTS = 500;
const MAX_COLLECTED_MATCHES = 5000;
const MAX_WALK_ENTRIES = 50_000;

interface FoundFile {
	path: string;
	rel: string;
	mtimeMs: number;
	size: number;
}

function summarizeGlob(args: JsonObject): string {
	const pattern = typeof args.pattern === "string" ? args.pattern : "?";
	return `Glob(${pattern})`;
}

export const globTool: Tool = {
	name: "Glob",
	label: "Glob",
	description:
		"Find files by glob pattern, newest first.\n\n" +
		"- Supports *, ?, **, and {a,b}: \"**/*.ts\", \"src/**/*.{css,scss}\", \"**/test_?.py\".\n" +
		"- path is the directory to search (default: working directory). node_modules, .git, dist, build, and symlinks are skipped.\n" +
		"- Returns up to 500 paths relative to the working directory, sorted by modification time. Omitted counts are reported.\n" +
		"- Use Grep to search contents and LS for a single directory listing.",
	parameters: {
		type: "object",
		properties: {
			pattern: { type: "string", description: "Glob pattern, e.g. \"**/*.ts\"." },
			path: { type: "string", description: "Directory to search. Default: working directory." },
		},
		required: ["pattern"],
		additionalProperties: false,
	},
	readOnly: true,
	concurrency: "parallel",
	snippet: "Find files by glob pattern",
	guidelines: ["Patterns without a slash match at any depth, so \"*.ts\" finds nested files."],
	render: "search",
	validate(args) {
		const pattern = requireStringArg(args, "pattern");
		const path = optionalStringArg(args, "path");
		const normalized: JsonObject = { pattern };
		if (path !== undefined && path.trim() !== "") normalized.path = path;
		return normalized;
	},
	summarize(args) {
		return summarizeGlob(args);
	},
	async execute(args: JsonObject, ctx: ToolContext): Promise<ToolResult> {
		const pattern = requireStringArg(args, "pattern");
		const requestedPath = optionalStringArg(args, "path");
		const root = resolvePath(ctx.cwd, requestedPath && requestedPath.trim() !== "" ? requestedPath : ".");

		if (ctx.signal.aborted) throw new Error("Glob aborted.");

		let info;
		try {
			info = await stat(root);
		} catch {
			throw new Error(`Cannot search "${requestedPath ?? "."}": path not found.`);
		}
		if (!info.isDirectory()) {
			throw new Error(`Cannot search "${requestedPath ?? "."}": path must be a directory. Use Read for a file.`);
		}

		const walkStats: WalkStats = { visited: 0, limited: false };
		const found: FoundFile[] = [];
		let matchLimitReached = false;

		for await (const entry of walkFiles(root, {
			signal: ctx.signal,
			maxEntries: MAX_WALK_ENTRIES,
			stats: walkStats,
		})) {
			if (!matchesGlob(entry.rel, pattern)) continue;
			if (found.length >= MAX_COLLECTED_MATCHES) {
				matchLimitReached = true;
				break;
			}
			try {
				const fileInfo = await stat(entry.path);
				found.push({ path: entry.path, rel: entry.rel, mtimeMs: fileInfo.mtimeMs, size: fileInfo.size });
			} catch {
				// The file vanished between the walk and the stat; ignore it.
			}
		}

		found.sort((left, right) => right.mtimeMs - left.mtimeMs || left.rel.localeCompare(right.rel));
		const shown = found.slice(0, MAX_RESULTS);

		let text: string;
		if (shown.length === 0) {
			text = `No files matched "${pattern}".`;
		} else {
			text = shown.map((file) => displayPath(ctx.cwd, file.path)).join("\n");
			const omitted = found.length - shown.length;
			if (omitted > 0) text += `\n\n[${omitted} more files omitted; narrow the pattern to see them.]`;
			else if (matchLimitReached) {
				text += `\n\n[Search stopped after ${MAX_COLLECTED_MATCHES} matches; narrow the pattern for complete results.]`;
			}
		}
		if (walkStats.limited) {
			text += `\n\n[Search stopped after visiting ${MAX_WALK_ENTRIES} entries; narrow path or pattern for complete results.]`;
		}

		return {
			content: [{ type: "text", text }],
			details: {
				pattern,
				count: shown.length,
				omitted: Math.max(0, found.length - shown.length),
				scanned: walkStats.visited,
				limitReached: walkStats.limited || matchLimitReached,
			},
		};
	},
};
