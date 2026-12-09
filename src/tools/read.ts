/**
 * The Read tool: text files with line numbers, images as attachments, and a
 * tracker record that later makes Edit/Write refuse stale content.
 */

import { readFile, stat } from "node:fs/promises";
import type { JsonObject, Tool, ToolContext, ToolResult } from "../core/types.ts";
import { isErrnoException, sha256 } from "./files.ts";
import { displayPath, resolvePath } from "./paths.ts";
import {
	DEFAULT_READ_LINES,
	detectImageMime,
	isProbablyBinary,
	optionalPositiveIntArg,
	requireStringArg,
	splitLines,
	stripBom,
	truncateLine,
} from "./text.ts";

/** Read stops adding lines once the numbered output would exceed this. */
const READ_MAX_CHARS = 200_000;

function readPathArg(args: JsonObject): string {
	return requireStringArg(args, "path");
}

function summarizePath(args: JsonObject, cwd: string): string {
	const raw = args.path;
	if (typeof raw !== "string" || raw.trim() === "") return "Read(?)";
	try {
		return `Read(${displayPath(cwd, resolvePath(cwd, raw))})`;
	} catch {
		return `Read(${raw})`;
	}
}

export const readTool: Tool = {
	name: "Read",
	label: "Read",
	description:
		"Read a file from the local filesystem. Output is line-numbered as \"<line>→<content>\"; never include that prefix when quoting text for Edit.\n\n" +
		"- Text files: reads up to 2000 lines by default. Use offset (1-based start line) and limit for long files. Lines longer than 2000 characters are cut with a marker.\n" +
		"- Images (png, jpg, jpeg, gif, webp): returns the image itself instead of text.\n" +
		"- Binary files and directories are rejected. Use LS for a directory listing.\n\n" +
		"Always Read a file before editing it: Edit refuses files this session has not read.",
	parameters: {
		type: "object",
		properties: {
			path: { type: "string", description: "File to read, relative to the working directory or absolute." },
			offset: { type: "number", description: "1-based line number to start at. Default: 1." },
			limit: { type: "number", description: "Maximum number of lines to return. Default: 2000." },
		},
		required: ["path"],
		additionalProperties: false,
	},
	readOnly: true,
	concurrency: "parallel",
	snippet: "Read a file (text or image) from disk",
	guidelines: [
		"Read a file before editing it; the Edit tool requires a fresh read.",
		"Use offset and limit for large files instead of reading everything.",
		"Use Read instead of cat, head, or sed.",
	],
	render: "read",
	validate(args) {
		const path = readPathArg(args);
		const offset = optionalPositiveIntArg(args, "offset");
		const limit = optionalPositiveIntArg(args, "limit");
		const normalized: JsonObject = { path };
		if (offset !== undefined) normalized.offset = offset;
		if (limit !== undefined) normalized.limit = limit;
		return normalized;
	},
	summarize(args, ctx) {
		return summarizePath(args, ctx.cwd);
	},
	async execute(args: JsonObject, ctx: ToolContext): Promise<ToolResult> {
		const rawPath = readPathArg(args);
		const offset = optionalPositiveIntArg(args, "offset") ?? 1;
		const limit = optionalPositiveIntArg(args, "limit") ?? DEFAULT_READ_LINES;
		const absolute = resolvePath(ctx.cwd, rawPath);
		const display = displayPath(ctx.cwd, absolute);

		let info;
		try {
			info = await stat(absolute);
		} catch (error) {
			if (isErrnoException(error, "ENOENT")) {
				throw new Error(`Cannot read "${display}": file not found.`);
			}
			throw new Error(`Cannot read "${display}": ${error instanceof Error ? error.message : String(error)}`);
		}
		if (info.isDirectory()) {
			throw new Error(`Cannot read "${display}": it is a directory. Use LS to list it or Glob to find files.`);
		}
		if (!info.isFile()) {
			throw new Error(`Cannot read "${display}": it is not a regular file.`);
		}

		if (ctx.signal.aborted) throw new Error("Read aborted.");

		let buffer: Buffer;
		try {
			buffer = await readFile(absolute);
		} catch (error) {
			throw new Error(`Cannot read "${display}": ${error instanceof Error ? error.message : String(error)}`);
		}

		const imageMime = detectImageMime(buffer, absolute);
		if (imageMime) {
			ctx.files.markRead(absolute, { mtimeMs: info.mtimeMs, size: info.size, hash: sha256(buffer) });
			// The image itself is the result; the path and type live in details
			// for renderers, and the model already knows the path it asked for.
			return {
				content: [{ type: "image", data: buffer.toString("base64"), mimeType: imageMime }],
				details: { path: display, mimeType: imageMime, bytes: info.size, image: true },
			};
		}

		if (isProbablyBinary(buffer)) {
			throw new Error(
				`Cannot read "${display}": binary file (contains NUL bytes in the first 8 KB). Use Bash (for example, xxd or od) if you need its bytes.`,
			);
		}

		const stripped = stripBom(buffer.toString("utf8"));
		const lines = splitLines(stripped.text);

		// Validate the window before recording anything: a Read that returns an
		// error has not shown the model a usable version of the file, so it must
		// not unlock a later Edit/Write.
		const startIndex = offset - 1;
		if (lines.length === 0) {
			ctx.files.markRead(absolute, { mtimeMs: info.mtimeMs, size: info.size, hash: sha256(buffer) });
			return {
				content: [{ type: "text", text: `[${display} is empty (0 bytes)]` }],
				details: { path: display, totalLines: 0, startLine: 0, endLine: 0, truncated: false, bytes: info.size },
			};
		}
		if (startIndex >= lines.length) {
			throw new Error(`Offset ${offset} is beyond the end of "${display}" (${lines.length} lines total).`);
		}

		// Only a successful read records the version the model saw.
		ctx.files.markRead(absolute, { mtimeMs: info.mtimeMs, size: info.size, hash: sha256(buffer) });

		const endIndex = Math.min(lines.length, startIndex + limit);
		const output: string[] = [];
		let characters = 0;
		let emitted = 0;
		for (let index = startIndex; index < endIndex; index += 1) {
			const line = truncateLine(lines[index]!);
			const numbered = `${String(index + 1).padStart(6, " ")}→${line}`;
			if (emitted > 0 && characters + numbered.length > READ_MAX_CHARS) break;
			output.push(numbered);
			characters += numbered.length + 1;
			emitted += 1;
		}

		const lastLine = startIndex + emitted;
		const truncated = lastLine < lines.length;
		let text = output.join("\n");
		if (truncated) {
			text += `\n\n[Showing lines ${startIndex + 1}-${lastLine} of ${lines.length}. Use offset=${lastLine + 1} to continue.]`;
		}

		return {
			content: [{ type: "text", text }],
			details: {
				path: display,
				totalLines: lines.length,
				startLine: startIndex + 1,
				endLine: lastLine,
				truncated,
				bytes: info.size,
			},
		};
	},
};
