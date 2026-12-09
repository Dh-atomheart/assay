/**
 * Replay a saved conversation into the terminal.
 *
 * Resuming used to show a six-line recap, which is useless for a session with
 * a hundred turns. This renders the transcript the same way the live view does:
 * a gutter for user messages, markdown for assistant text, one line per tool
 * call, and tool results only when they failed (or when explicitly requested).
 */

import type { AssistantBlock, Message, ToolCallBlock } from "../core/types.ts";
import { renderMarkdown } from "./markdown.ts";
import type { Theme } from "./theme.ts";

export interface TranscriptTarget {
	writeLine(line?: string): void;
}

export interface TranscriptOptions {
	/** Print reasoning blocks (dimmed). Default false. */
	showThinking?: boolean;
	/** Print successful tool results too, not just failures. Default false. */
	showToolResults?: boolean;
	/** Longest tool-call summary, in characters. */
	snippetWidth?: number;
}

export interface TranscriptStats {
	messages: number;
	assistantTurns: number;
	toolCalls: number;
}

export function renderTranscript(
	target: TranscriptTarget,
	messages: readonly Message[],
	theme: Theme,
	options: TranscriptOptions = {},
): TranscriptStats {
	const stats: TranscriptStats = { messages: 0, assistantTurns: 0, toolCalls: 0 };
	let first = true;

	for (const message of messages) {
		if (message.role === "user") {
			if (message.source === "system") continue;
			const text = textOf(message.content).trim();
			if (text.length === 0) continue;
			if (message.source === "goal") {
				const first = text.split("\n")[0] ?? "";
				target.writeLine(theme.dim(`↻ ${first.slice(0, 100)}`));
				stats.messages += 1;
				continue;
			}
			if (!first) target.writeLine("");
			for (const line of text.replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n")) {
				target.writeLine(`${theme.accent("▌")} ${theme.bold(line)}`);
			}
			first = false;
			stats.messages += 1;
			continue;
		}

		if (message.role === "assistant") {
			stats.assistantTurns += 1;
			let wrote = false;
			for (const block of message.content) {
				if (renderAssistantBlock(target, block, theme, options, stats)) wrote = true;
			}
			if (!wrote) continue;
			first = false;
			stats.messages += 1;
			continue;
		}

		if (message.role !== "tool") continue;
		const text = textOf(message.content).trim();
		if (message.isError) {
			target.writeLine(`  ${theme.dim("⎿")} ${theme.red(firstLine(text) || "tool failed")}`);
		} else if (options.showToolResults === true && text.length > 0) {
			target.writeLine(`  ${theme.dim("⎿")} ${theme.dim(firstLine(text))}`);
		}
	}

	return stats;
}

function renderAssistantBlock(
	target: TranscriptTarget,
	block: AssistantBlock,
	theme: Theme,
	options: TranscriptOptions,
	stats: TranscriptStats,
): boolean {
	if (block.type === "thinking") {
		if (options.showThinking !== true) return false;
		const text = block.thinking.replace(/\s+/g, " ").trim();
		if (text.length === 0) return false;
		target.writeLine(theme.dim(`✻ ${truncate(text, 160)}`));
		return true;
	}

	if (block.type === "text") {
		if (block.text.trim().length === 0) return false;
		const rendered = renderMarkdown(block.text, theme);
		target.writeLine("");
		for (const line of rendered.replace(/\n+$/, "").split("\n")) target.writeLine(line);
		return true;
	}

	stats.toolCalls += 1;
	target.writeLine(`  ${theme.accent("⏺")} ${theme.bold(block.name)}${summaryOf(block, options.snippetWidth ?? 72)}`);
	return true;
}

function summaryOf(block: ToolCallBlock, width: number): string {
	const args = block.arguments ?? {};
	for (const key of ["path", "file_path", "command", "pattern", "query", "url", "name"]) {
		const value = args[key];
		if (typeof value === "string" && value.trim().length > 0) return `(${truncate(value.trim(), width)})`;
	}
	const raw = JSON.stringify(args);
	if (raw === undefined || raw === "{}") return "";
	return `(${truncate(raw, width)})`;
}

function textOf(content: readonly unknown[]): string {
	return content
		.map((block) => {
			const typed = block as { type?: string; text?: string };
			return typed.type === "text" ? (typed.text ?? "") : "";
		})
		.join("\n");
}

function firstLine(text: string): string {
	return text.split("\n").find((line) => line.trim().length > 0)?.trim() ?? "";
}

function truncate(text: string, width: number): string {
	return text.length > width ? `${text.slice(0, width - 1)}…` : text;
}
