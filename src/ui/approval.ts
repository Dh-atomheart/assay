/**
 * Print the detail of a permission request above the prompt frame.
 *
 * The frame title is one line and must stay one line, so a multi-line Bash
 * command cannot live there. The full text is written into the transcript
 * instead: it stays readable, scrollable and auditable, and the frame only asks
 * "Allow Bash?".
 */

import type { PermissionRequest } from "../core/types.ts";
import type { Theme } from "./theme.ts";
import { visibleWidth } from "./width.ts";

export interface ApprovalTarget {
	writeLine(line?: string): void;
	/** Preferred: emit the whole block at once so the prompt is redrawn once. */
	write?(text: string): void;
}

export interface ApprovalOptions {
	/** Width available for a command line, including the gutter. */
	width: number;
	/** Give up after this many command lines and say how many were hidden. */
	maxLines?: number;
	/** For Write: show a short content preview. Default false. */
	showContent?: boolean;
}

const DEFAULT_MAX_LINES = 60;

export function renderApprovalDetail(
	target: ApprovalTarget,
	request: PermissionRequest,
	theme: Theme,
	options: ApprovalOptions,
): void {
	const width = Math.max(20, options.width);
	const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
	const rows: string[] = [""];

	if (request.tool === "Bash") {
		const command = stringArg(request.args, "command") ?? stringArg(request.args, "cmd") ?? "";
		const lines = command.replace(/\r\n?/g, "\n").split("\n");
		rows.push(`  ${theme.dim("command")}`);
		let printed = 0;
		for (const raw of lines) {
			for (const line of wrapPlain(raw, width - 4)) {
				if (printed >= maxLines) break;
				rows.push(`  ${theme.dim("│")} ${line}`);
				printed += 1;
			}
			if (printed >= maxLines) break;
		}
		if (printed < lines.length) rows.push(`  ${theme.dim(`… ${lines.length - printed} more lines not shown`)}`);
		rows.push("");
		flush(target, rows);
		return;
	}

	rows.push(`  ${theme.dim(request.summary)}`);
	if (options.showContent === true && request.tool === "Write") {
		const content = stringArg(request.args, "content");
		if (content !== undefined) {
			for (const line of content.replace(/\r\n?/g, "\n").split("\n").slice(0, 12)) {
				for (const wrapped of wrapPlain(line, width - 4)) rows.push(`  ${theme.dim("│")} ${wrapped}`);
			}
		}
	}
	rows.push("");
	flush(target, rows);
}

/** One erase + redraw per approval block instead of one per line. */
function flush(target: ApprovalTarget, rows: readonly string[]): void {
	if (target.write !== undefined) {
		target.write(`${rows.join("\n")}\n`);
		return;
	}
	for (const row of rows) target.writeLine(row);
}

/** Wrap plain text to `width` display columns. No ANSI handling: command text. */
export function wrapPlain(text: string, width: number): string[] {
	if (text.length === 0) return [""];
	const limit = Math.max(1, width);
	const rows: string[] = [];
	let current = "";
	for (const char of text) {
		if (visibleWidth(current + char) > limit) {
			rows.push(current);
			current = char;
		} else {
			current += char;
		}
	}
	rows.push(current);
	return rows;
}

function stringArg(args: Record<string, unknown>, key: string): string | undefined {
	const value = args[key];
	return typeof value === "string" ? value : undefined;
}
