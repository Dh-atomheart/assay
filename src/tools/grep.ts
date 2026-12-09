/**
 * The Grep tool: a bounded in-process content search.
 *
 * This deliberately does not shell out to ripgrep: the walk, the binary
 * checks, and the result caps are ours, so behaviour is identical on every
 * machine and no external binary is required.
 */

import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import type { JsonObject, Tool, ToolContext, ToolResult } from "../core/types.ts";
import { walkFiles, type WalkStats } from "./files.ts";
import { displayPath, matchesGlob, resolvePath } from "./paths.ts";
import {
	isProbablyBinary,
	optionalBooleanArg,
	optionalNonNegativeIntArg,
	optionalPositiveIntArg,
	optionalStringArg,
	requireStringArg,
	splitLines,
	stripBom,
	truncateLine,
} from "./text.ts";

const DEFAULT_HEAD_LIMIT = 250;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_WALK_ENTRIES = 20_000;
const MAX_MATCH_LINE_LENGTH = 500;

type OutputMode = "content" | "files_with_matches" | "count";

const TYPE_EXTENSIONS: Record<string, string[]> = {
	ts: [".ts", ".tsx", ".mts", ".cts"],
	tsx: [".tsx"],
	js: [".js", ".jsx", ".mjs", ".cjs"],
	jsx: [".jsx"],
	json: [".json"],
	md: [".md", ".mdx"],
	css: [".css", ".scss", ".sass", ".less"],
	html: [".html", ".htm"],
	py: [".py"],
	rs: [".rs"],
	go: [".go"],
	java: [".java"],
	kt: [".kt", ".kts"],
	c: [".c", ".h"],
	cpp: [".cpp", ".cc", ".cxx", ".hpp", ".hh"],
	cs: [".cs"],
	rb: [".rb"],
	php: [".php"],
	sh: [".sh", ".bash"],
	yaml: [".yaml", ".yml"],
	toml: [".toml"],
	sql: [".sql"],
	vue: [".vue"],
	svelte: [".svelte"],
};

function outputModeArg(args: JsonObject): OutputMode {
	const value = args.output_mode;
	if (value === undefined || value === null) return "content";
	if (value === "content" || value === "files_with_matches" || value === "count") return value;
	throw new Error('output_mode must be "content", "files_with_matches", or "count".');
}

function typeArg(args: JsonObject): string | undefined {
	const raw = optionalStringArg(args, "type");
	if (raw === undefined) return undefined;
	const value = raw.trim().toLowerCase().replace(/^\./, "");
	if (value === "") return undefined;
	if (!TYPE_EXTENSIONS[value]) {
		throw new Error(`Unknown type "${raw}". Supported types: ${Object.keys(TYPE_EXTENSIONS).join(", ")}.`);
	}
	return value;
}

function compilePattern(pattern: string, caseInsensitive: boolean): RegExp {
	try {
		return new RegExp(pattern, caseInsensitive ? "i" : "");
	} catch (error) {
		throw new Error(`pattern is not a valid regular expression: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function matchesType(filePath: string, type: string | undefined): boolean {
	if (!type) return true;
	const extensions = TYPE_EXTENSIONS[type];
	if (!extensions) return true;
	const lower = filePath.toLowerCase();
	return extensions.some((extension) => lower.endsWith(extension));
}

function summarizeGrep(args: JsonObject): string {
	const pattern = typeof args.pattern === "string" ? args.pattern : "?";
	const path = typeof args.path === "string" && args.path !== "" ? `, ${args.path}` : "";
	return `Grep(${truncateLine(pattern, 60)}${path})`;
}

export const grepTool: Tool = {
	name: "Grep",
	label: "Grep",
	description:
		"Search file contents with a JavaScript regular expression. Skips node_modules, .git, dist, build, binary files, and symlinks.\n\n" +
		"- path defaults to the working directory and may be a file or a directory.\n" +
		"- glob filters paths (\"*.ts\", \"src/**/*.{ts,tsx}\"); type filters by language (ts, tsx, js, py, rs, go, ...).\n" +
		"- output_mode: \"content\" (path:line:text), \"files_with_matches\" (paths only), or \"count\" (path:count).\n" +
		"- -A, -B, and -C add context lines after, before, or both; -C sets both.\n" +
		"- head_limit caps results (default 250). The number of omitted results is always reported.",
	parameters: {
		type: "object",
		properties: {
			pattern: { type: "string", description: "Regular expression to search for." },
			path: { type: "string", description: "File or directory to search. Default: working directory." },
			glob: { type: "string", description: "Only search paths matching this glob, e.g. \"*.ts\"." },
			type: { type: "string", description: "Only search files of this language type, e.g. ts or py." },
			case_insensitive: { type: "boolean", description: "Match case-insensitively. Default: false." },
			output_mode: {
				type: "string",
				enum: ["content", "files_with_matches", "count"],
				description: "Result shape. Default: content.",
			},
			"-A": { type: "number", description: "Lines of context after each match." },
			"-B": { type: "number", description: "Lines of context before each match." },
			"-C": { type: "number", description: "Lines of context before and after each match." },
			head_limit: { type: "number", description: "Maximum results to return. Default: 250." },
		},
		required: ["pattern"],
		additionalProperties: false,
	},
	readOnly: true,
	concurrency: "parallel",
	snippet: "Search file contents with a regular expression",
	guidelines: [
		"Use Grep instead of shelling out to grep or rg.",
		"Narrow with glob or type when a repository is large; raise head_limit only when needed.",
	],
	render: "search",
	validate(args) {
		const pattern = requireStringArg(args, "pattern");
		const caseInsensitive = optionalBooleanArg(args, "case_insensitive") ?? false;
		compilePattern(pattern, caseInsensitive);
		const path = optionalStringArg(args, "path");
		const glob = optionalStringArg(args, "glob");
		const type = typeArg(args);
		const mode = outputModeArg(args);
		const headLimit = optionalPositiveIntArg(args, "head_limit") ?? DEFAULT_HEAD_LIMIT;
		const after = optionalNonNegativeIntArg(args, "-A");
		const before = optionalNonNegativeIntArg(args, "-B");
		const around = optionalNonNegativeIntArg(args, "-C");

		const normalized: JsonObject = { pattern, output_mode: mode, head_limit: headLimit };
		if (path !== undefined && path.trim() !== "") normalized.path = path;
		if (glob !== undefined && glob.trim() !== "") normalized.glob = glob;
		if (type !== undefined) normalized.type = type;
		if (caseInsensitive) normalized.case_insensitive = true;
		if (after !== undefined) normalized["-A"] = after;
		if (before !== undefined) normalized["-B"] = before;
		if (around !== undefined) normalized["-C"] = around;
		return normalized;
	},
	summarize(args) {
		return summarizeGrep(args);
	},
	async execute(args: JsonObject, ctx: ToolContext): Promise<ToolResult> {
		const pattern = requireStringArg(args, "pattern");
		const caseInsensitive = optionalBooleanArg(args, "case_insensitive") ?? false;
		const regex = compilePattern(pattern, caseInsensitive);
		const mode = outputModeArg(args);
		const headLimit = optionalPositiveIntArg(args, "head_limit") ?? DEFAULT_HEAD_LIMIT;
		const glob = optionalStringArg(args, "glob");
		const type = typeArg(args);
		const around = optionalNonNegativeIntArg(args, "-C");
		const after = optionalNonNegativeIntArg(args, "-A") ?? around ?? 0;
		const before = optionalNonNegativeIntArg(args, "-B") ?? around ?? 0;
		const requestedPath = optionalStringArg(args, "path");
		const root = resolvePath(ctx.cwd, requestedPath && requestedPath.trim() !== "" ? requestedPath : ".");

		if (ctx.signal.aborted) throw new Error("Grep aborted.");

		let rootInfo;
		try {
			rootInfo = await stat(root);
		} catch {
			throw new Error(`Cannot search "${requestedPath ?? "."}": path not found.`);
		}

		const walkStats: WalkStats = { visited: 0, limited: false };
		const candidates: Array<{ path: string; rel: string }> = [];
		if (rootInfo.isFile()) {
			candidates.push({ path: root, rel: basename(root) });
		} else if (rootInfo.isDirectory()) {
			for await (const entry of walkFiles(root, { signal: ctx.signal, maxEntries: MAX_WALK_ENTRIES, stats: walkStats })) {
				candidates.push(entry);
			}
		} else {
			throw new Error(`Cannot search "${requestedPath ?? "."}": not a regular file or directory.`);
		}

		const explicitFile = rootInfo.isFile();
		const output: string[] = [];
		let totalMatches = 0;
		let filesWithMatches = 0;
		let shown = 0;
		let omitted = 0;

		for (const candidate of candidates) {
			if (ctx.signal.aborted) break;
			if (!explicitFile) {
				if (glob && !matchesGlob(candidate.rel, glob)) continue;
				if (!matchesType(candidate.path, type)) continue;
			}

			let size: number;
			try {
				size = (await stat(candidate.path)).size;
			} catch {
				continue;
			}
			if (size > MAX_FILE_BYTES) continue;

			let buffer: Buffer;
			try {
				buffer = await readFile(candidate.path);
			} catch {
				continue;
			}
			if (isProbablyBinary(buffer)) continue;

			const text = stripBom(buffer.toString("utf8")).text;
			const lines = splitLines(text);
			const matches: number[] = [];
			for (let index = 0; index < lines.length; index += 1) {
				if (regex.test(lines[index]!)) matches.push(index);
			}
			if (matches.length === 0) continue;

			totalMatches += matches.length;
			filesWithMatches += 1;
			const display = displayPath(ctx.cwd, candidate.path);

			if (mode === "files_with_matches") {
				if (shown < headLimit) {
					output.push(display);
					shown += 1;
				} else {
					omitted += 1;
				}
				continue;
			}

			if (mode === "count") {
				if (shown < headLimit) {
					output.push(`${display}:${matches.length}`);
					shown += 1;
				} else {
					omitted += 1;
				}
				continue;
			}

			const matchSet = new Set(matches);
			const ranges: Array<{ start: number; end: number }> = [];
			for (const match of matches) {
				const start = Math.max(0, match - before);
				const end = Math.min(lines.length - 1, match + after);
				const last = ranges[ranges.length - 1];
				if (last && start <= last.end + 1) last.end = Math.max(last.end, end);
				else ranges.push({ start, end });
			}

			let fileMatchesShown = 0;
			let budgetHit = false;
			for (const range of ranges) {
				for (let lineIndex = range.start; lineIndex <= range.end; lineIndex += 1) {
					const isMatch = matchSet.has(lineIndex);
					if (isMatch && shown >= headLimit) {
						budgetHit = true;
						break;
					}
					const separator = isMatch ? ":" : "-";
					output.push(
						`${display}${separator}${lineIndex + 1}${separator}${truncateLine(lines[lineIndex]!, MAX_MATCH_LINE_LENGTH)}`,
					);
					if (isMatch) {
						shown += 1;
						fileMatchesShown += 1;
					}
				}
				if (budgetHit) break;
			}
			// Context lines do not count against head_limit, matches do.
			if (!budgetHit && shown >= headLimit && fileMatchesShown < matches.length) budgetHit = true;
			omitted += matches.length - fileMatchesShown;
		}

		let text = output.length > 0 ? output.join("\n") : `No matches found for "${pattern}".`;
		if (omitted > 0) {
			const unit = mode === "content" ? "matches" : "files";
			text += `\n\n[${omitted} more ${unit} omitted; raise head_limit to see them.]`;
		}
		if (walkStats.limited) {
			text += `\n\n[Search stopped after visiting ${MAX_WALK_ENTRIES} entries; narrow path or glob for complete results.]`;
		}

		return {
			content: [{ type: "text", text }],
			details: {
				pattern,
				mode,
				matches: totalMatches,
				files: filesWithMatches,
				omitted,
				scanned: walkStats.visited,
				limitReached: walkStats.limited,
			},
		};
	},
};
