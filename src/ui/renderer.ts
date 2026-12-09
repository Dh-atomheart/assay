/**
 * AgentEvent → terminal.
 *
 * Three promises define the feel:
 *   1. Assistant text streams as markdown, one completed line at a time.
 *      A code fence is opened once and stays open while its body streams.
 *   2. A tool call is one line while it runs and one result line after.
 *      On a TTY that line is rewritten in place; on a pipe both lines print.
 *   3. Nothing is ever left mid-line and a non-TTY sees zero ANSI.
 *
 * The renderer owns no terminal state beyond one possible in-place tool
 * line. Call `flush()` when the run ends; it is idempotent.
 */

import type { AgentEvent, ImageBlock, JsonObject, JsonValue, Message, TextBlock, ToolResult, Usage } from "../core/types.ts";
import { EMPTY_USAGE } from "../core/types.ts";
import { createTheme, type Theme } from "./theme.ts";
import {
	fenceClose,
	fenceContent,
	fenceOpen,
	fenceStartInfo,
	isTableRow,
	renderMarkdownLine,
	renderTable,
} from "./markdown.ts";

export interface RendererOptions {
	stream?: NodeJS.WriteStream;
	/** Route output through a Screen so a bottom prompt stays pinned. */
	sink?: { write(text: string): void };
	theme?: Theme;
	width?: number;
	showThinking?: boolean;
	showToolArgs?: boolean;
	showCost?: boolean;
	/**
	 * How tool activity reaches the transcript:
	 * - `full`: one line per call plus a result line (default);
	 * - `summary`: one line per call, printed when it finishes;
	 * - `turn`: nothing during the turn, one summary line at `turn_end`.
	 */
	toolDisplay?: ToolDisplay;
}

export type ToolDisplay = "full" | "summary" | "turn";

export interface Renderer {
	handle(event: AgentEvent): void;
	/** print a user prompt echo */
	userMessage(text: string): void;
	/** system/info line */
	info(text: string): void;
	/** warning */
	warn(text: string): void;
	/** error */
	error(text: string): void;
	flush(): void;
	/** Switch how much tool detail is printed, without rebuilding the renderer. */
	setToolDisplay(mode: ToolDisplay): void;
}

// ---------------------------------------------------------------------------
// Public formatters
// ---------------------------------------------------------------------------

/** `⏺ Read(src/app.ts)` — the tool name is bold, the summary quiet. */
export function formatToolLine(name: string, summary: string, theme: Theme): string {
	const head = `${theme.green("⏺")} ${theme.bold(name)}`;
	if (summary.length === 0) return head;
	// Tool summaries already carry the call shape (`Read(src/app.ts)`); only
	// bare argument summaries need the name wrapped around them.
	if (summary === name || summary.startsWith(`${name}(`)) return `${theme.green("⏺")} ${theme.bold(summary)}`;
	return `${head}${theme.dim(`(${summary})`)}`;
}

export function formatDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "0ms";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	if (ms < 3_600_000) {
		const totalSeconds = Math.round(ms / 1000);
		const minutes = Math.floor(totalSeconds / 60);
		const seconds = totalSeconds % 60;
		return seconds === 0 ? `${minutes}m` : `${minutes}m ${String(seconds).padStart(2, "0")}s`;
	}
	const totalMinutes = Math.round(ms / 60_000);
	const hours = Math.floor(totalMinutes / 60);
	const minutes = totalMinutes % 60;
	return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
}

function trimZero(value: number): string {
	const fixed = value.toFixed(1);
	return fixed.endsWith(".0") ? fixed.slice(0, -2) : fixed;
}

/** Elapsed run time for the status line: `42s`, `12m 05s`, `1h 03m`. */
export function formatElapsed(seconds: number): string {
	if (!Number.isFinite(seconds) || seconds <= 0) return "0s";
	const total = Math.floor(seconds);
	if (total < 60) return `${total}s`;
	const minutes = Math.floor(total / 60);
	const rest = total % 60;
	if (minutes < 60) return `${minutes}m ${String(rest).padStart(2, "0")}s`;
	const hours = Math.floor(minutes / 60);
	return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** Streaming speed for the status line; undefined until it means something. */
export function formatRate(chars: number, seconds: number): string | undefined {
	if (!Number.isFinite(chars) || !Number.isFinite(seconds) || seconds < 2 || chars <= 0) return undefined;
	const rate = chars / 3.8 / seconds;
	if (rate < 1) return undefined;
	if (rate >= 1000) return `${(rate / 1000).toFixed(1)}k tok/s`;
	return `${Math.round(rate)} tok/s`;
}

export function formatTokens(n: number): string {
	if (!Number.isFinite(n) || n <= 0) return "0";
	if (n < 1000) return `${Math.round(n)}`;
	if (n < 1_000_000) return `${trimZero(n / 1000)}k`;
	if (n < 1_000_000_000) return `${trimZero(n / 1_000_000)}M`;
	return `${trimZero(n / 1_000_000_000)}B`;
}

export function formatCost(usd: number | undefined): string {
	if (usd === undefined || !Number.isFinite(usd) || usd <= 0) return "$0.000";
	// A cached turn can cost a few hundredths of a cent; four decimals would
	// round it to $0.0000 and look broken.
	if (usd < 0.0001) return `$${usd.toFixed(5)}`;
	if (usd < 0.001) return `$${usd.toFixed(4)}`;
	if (usd < 1) return `$${usd.toFixed(3)}`;
	return `$${usd.toFixed(2)}`;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const ANSI_RE = /\x1b\[[0-9;]*m/g;

function visibleLength(text: string): number {
	return text.replace(ANSI_RE, "").length;
}

function truncate(text: string, max: number): string {
	if (max <= 0 || text.length <= max) return text;
	if (max <= 1) return "…";
	return `${text.slice(0, max - 1)}…`;
}

function isJsonObject(value: JsonValue | undefined): value is { [key: string]: JsonValue } {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numberOf(value: JsonValue | undefined): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function textOf(content: (TextBlock | ImageBlock)[]): string {
	const parts: string[] = [];
	for (const block of content) {
		if (block.type === "text") parts.push(block.text);
	}
	return parts.join("\n");
}

function safeStringify(value: JsonObject): string {
	try {
		return JSON.stringify(value);
	} catch {
		return "";
	}
}

function summarizeArguments(args: JsonObject): string {
	const keys = ["file_path", "path", "file", "pattern", "query", "url", "command"];
	for (const key of keys) {
		const value = args[key];
		if (typeof value === "string" && value.length > 0) {
			return truncate(value.replace(/\s+/g, " ").trim(), 72);
		}
	}
	return truncate(safeStringify(args), 72);
}

function addUsage(total: Usage, add: Usage): Usage {
	const result: Usage = {
		input: total.input + add.input,
		output: total.output + add.output,
		cacheRead: total.cacheRead + add.cacheRead,
		cacheWrite: total.cacheWrite + add.cacheWrite,
	};
	const cost = total.cost === undefined && add.cost === undefined ? undefined : (total.cost ?? 0) + (add.cost ?? 0);
	if (cost !== undefined) result.cost = cost;
	return result;
}

type LastKind = "none" | "blank" | "user" | "text" | "thinking" | "tool" | "info" | "warn" | "error" | "footer";

interface ToolState {
	name: string;
	summary: string;
	base: string;
	lastUpdate: number;
}

// ---------------------------------------------------------------------------
// Renderer
// ---------------------------------------------------------------------------

class TerminalRenderer implements Renderer {
	private stream: NodeJS.WriteStream;
	private sink?: { write(text: string): void };
	private theme: Theme;
	private width: number;
	private isTTY: boolean;
	/** In-place line rewriting is only safe without a pinned prompt. */
	private liveMode: boolean;
	private showThinking: boolean;
	private showToolArgs: boolean;
	private showCost: boolean;
	private toolDisplay: ToolDisplay;
	private sawAssistantText = false;
	private sawToolThisRun = false;
	private turnTools: Array<{ name: string; summary: string; label: string; durationMs: number }> = [];

	private textBuf = "";
	private partialShown = false;
	private partialLen = 0;
	private inFence = false;
	private fenceLang = "";
	private tableBuf: string[] = [];
	private thinkingBuf = "";
	private textBlockStarted = false;
	private timer: NodeJS.Timeout | null = null;

	private live = false;
	private liveToolId: string | null = null;
	private tools = new Map<string, ToolState>();

	private lastKind: LastKind = "none";
	private totalUsage: Usage = { ...EMPTY_USAGE };

	constructor(opts: RendererOptions) {
		this.stream = opts.stream ?? process.stdout;
		this.sink = opts.sink;
		this.isTTY = Boolean(this.stream.isTTY);
		this.liveMode = this.isTTY && !opts.sink;
		const columns = (this.stream as NodeJS.WriteStream & { columns?: number }).columns;
		const requested = opts.width ?? columns ?? 80;
		this.width = Number.isFinite(requested) && requested >= 20 ? Math.floor(requested) : 80;
		// A pipe is a promise: plain text, always. Even an explicitly colored
		// theme (say, from settings) is stripped when the stream is not a TTY.
		this.theme = this.isTTY ? (opts.theme ?? createTheme("auto")) : createTheme("none");
		this.showThinking = opts.showThinking ?? false;
		this.showToolArgs = opts.showToolArgs ?? true;
		this.showCost = opts.showCost ?? true;
		this.toolDisplay = opts.toolDisplay ?? "full";
	}

	// -- low-level output ---------------------------------------------------

	private write(chunk: string): void {
		if (chunk.length === 0 || this.stream.destroyed) return;
		if (this.sink) this.sink.write(chunk);
		else this.stream.write(chunk);
	}

	private writeLine(chunk: string): void {
		this.write(`${chunk}\n`);
	}

	private gap(): void {
		if (this.lastKind === "none" || this.lastKind === "blank") return;
		this.write("\n");
		this.lastKind = "blank";
	}

	private needsGapBeforeTool(): boolean {
		return this.lastKind !== "none" && this.lastKind !== "blank" && this.lastKind !== "tool";
	}

	/** System lines stack tightly; only content blocks earn a blank before them. */
	private gapBeforeSystem(): void {
		if (
			this.lastKind === "none" ||
			this.lastKind === "blank" ||
			this.lastKind === "info" ||
			this.lastKind === "warn" ||
			this.lastKind === "error"
		) {
			return;
		}
		this.gap();
	}

	/** End the in-place tool line: clear it, or keep it and move on. */
	private finishLive(clear: boolean): void {
		if (!this.live) return;
		this.live = false;
		this.liveToolId = null;
		if (this.liveMode) this.write(clear ? "\r\x1b[2K" : "\n");
	}

	private clearTimer(): void {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
	}

	// -- markdown streaming -------------------------------------------------

	private beginText(): void {
		if (this.textBlockStarted) return;
		this.textBlockStarted = true;
		this.finishLive(true);
		this.gap();
	}

	private schedulePartial(): void {
		if (!this.liveMode || this.timer) return;
		if (isTableRow(this.textBuf)) return;
		this.timer = setTimeout(() => {
			this.timer = null;
			if (this.textBuf.length === 0 || this.partialShown) return;
			// Only a TTY gets partial-line streaming; a pipe waits for the
			// newline so its output stays line-oriented and parseable.
			if (this.inFence) {
				this.write(`  ${this.theme.dim("│")} ${this.textBuf}`);
			} else {
				this.write(this.textBuf);
			}
			this.partialShown = true;
			this.partialLen = this.textBuf.length;
		}, 60);
		this.timer.unref?.();
	}

	private emitMarkdownLine(line: string): void {
		if (this.inFence) {
			if (fenceStartInfo(line) !== null) {
				this.writeLine(fenceClose(this.theme, this.width));
				this.inFence = false;
				this.fenceLang = "";
			} else {
				this.writeLine(fenceContent(line, this.theme, this.fenceLang));
			}
			this.lastKind = "text";
			return;
		}

		const info = fenceStartInfo(line);
		if (info !== null) {
			this.flushTable();
			this.writeLine(fenceOpen(info, this.theme, this.width));
			this.inFence = true;
			this.fenceLang = info;
			this.lastKind = "text";
			return;
		}

		if (isTableRow(line)) {
			this.tableBuf.push(line);
			return;
		}
		this.flushTable();

		if (line.trim() === "") {
			if (this.lastKind !== "blank") {
				this.writeLine("");
				this.lastKind = "blank";
			}
			return;
		}

		this.writeLine(renderMarkdownLine(line, this.theme, { width: this.width }));
		this.lastKind = "text";
	}

	/** A line that was already shown raw at the 60ms mark just completed. */
	private afterPartialLine(line: string): void {
		if (this.inFence) {
			if (fenceStartInfo(line) !== null) {
				this.writeLine(fenceClose(this.theme, this.width));
				this.inFence = false;
			}
		} else {
			const info = fenceStartInfo(line);
			if (info !== null) {
				this.writeLine(fenceOpen(info, this.theme, this.width));
				this.inFence = true;
				this.fenceLang = info;
			}
		}
		this.lastKind = "text";
	}

	private handleTextDelta(text: string): void {
		if (text.trim() !== "") this.sawAssistantText = true;
		this.flushThinking();
		this.beginText();

		this.textBuf += text.replace(/\r\n?/g, "\n");

		for (;;) {
			const newline = this.textBuf.indexOf("\n");
			if (newline < 0) break;
			const line = this.textBuf.slice(0, newline);
			this.textBuf = this.textBuf.slice(newline + 1);
			if (this.partialShown) {
				// Part of this line is already on screen; only the tail and
				// the newline remain. Styling is lost, correctness is not.
				const tail = line.slice(this.partialLen);
				if (tail.length > 0) this.write(tail);
				this.write("\n");
				this.partialShown = false;
				this.partialLen = 0;
				this.afterPartialLine(line);
			} else {
				this.emitMarkdownLine(line);
			}
		}

		if (this.textBuf.length > 0) {
			if (this.partialShown) {
				const tail = this.textBuf.slice(this.partialLen);
				if (tail.length > 0) this.write(tail);
				this.partialLen = this.textBuf.length;
			} else {
				this.schedulePartial();
			}
		} else {
			this.partialShown = false;
			this.partialLen = 0;
		}
	}

	private settleText(): void {
		this.clearTimer();


		if (this.textBuf.length > 0) {
			const line = this.textBuf;
			this.textBuf = "";
			if (this.partialShown) {
				this.write("\n");
				this.afterPartialLine(line);
			} else {
				this.emitMarkdownLine(line);
			}
		}

		this.partialShown = false;
		this.partialLen = 0;

		this.flushTable();
		if (this.inFence) {
			this.writeLine(fenceClose(this.theme, this.width));
			this.inFence = false;
		}
	}

	private flushTable(): void {
		if (this.tableBuf.length === 0) return;
		const rows = this.tableBuf;
		this.tableBuf = [];
		this.finishLive(false);
		for (const line of renderTable(rows, this.theme, this.width)) this.writeLine(line);
		this.lastKind = "text";
	}

	private flushThinking(): void {
		const thinking = this.thinkingBuf;
		this.thinkingBuf = "";
		if (!this.showThinking) return;

		const trimmed = thinking.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
		if (trimmed.trim().length === 0) return;

		this.finishLive(true);
		this.gap();

		const lines = trimmed.split("\n");
		const first = lines.shift() ?? "";
		this.writeLine(this.theme.dim(`∴ ${first}`));
		for (const line of lines) this.writeLine(this.theme.dim(`  ${line}`));
		this.lastKind = "thinking";
	}

	// -- tools --------------------------------------------------------------

	private flushTurnTools(): void {
		if (this.toolDisplay !== "turn" || this.turnTools.length === 0) return;
		const count = this.turnTools.length;
		const names: string[] = [];
		const seen = new Map<string, number>();
		for (const tool of this.turnTools) seen.set(tool.name, (seen.get(tool.name) ?? 0) + 1);
		for (const [name, times] of seen) names.push(times > 1 ? `${name} ×${times}` : name);
		const shown = names.slice(0, 5).join(", ") + (names.length > 5 ? `, …` : "");
		const totalMs = this.turnTools.reduce((sum, tool) => sum + tool.durationMs, 0);
		this.gap();
		this.writeLine(
			`${this.theme.accent("⏺")} ${this.theme.dim(`${count} tool${count === 1 ? "" : "s"}`)} ${this.theme.dim("·")} ${this.theme.dim(shown)} ${this.theme.dim(`· ${formatDuration(totalMs)}`)}`,
		);
		this.turnTools = [];
		this.lastKind = "tool";
	}

	setToolDisplay(mode: ToolDisplay): void {
		this.toolDisplay = mode;
	}

	private handleToolStart(event: Extract<AgentEvent, { type: "tool_start" }>): void {
		this.sawToolThisRun = true;
		this.flushThinking();
		this.settleText();

		const summary =
			event.summary.length > 0
				? event.summary
				: this.showToolArgs
					? summarizeArguments(event.arguments)
					: "";
		const base = formatToolLine(event.name, summary, this.theme);
		this.tools.set(event.toolCallId, { name: event.name, summary, base, lastUpdate: 0 });

		// Collapsed modes report the call when it ends (or at turn end); until
		// then the pinned status line is the only activity indicator.
		if (this.toolDisplay !== "full") return;

		this.finishLive(false);
		if (this.needsGapBeforeTool()) this.gap();

		if (this.liveMode) {
			this.write(`${base} ${this.theme.dim("…")}`);
			this.live = true;
			this.liveToolId = event.toolCallId;
		} else {
			this.writeLine(base);
		}
		this.lastKind = "tool";
	}

	private handleToolUpdate(event: Extract<AgentEvent, { type: "tool_update" }>): void {
		if (!this.liveMode || !this.live || this.liveToolId !== event.toolCallId) return;
		if (event.name.toLowerCase() !== "bash") return;

		const state = this.tools.get(event.toolCallId);
		if (!state) return;
		const now = Date.now();
		if (now - state.lastUpdate < 100) return;

		const text = textOf(event.update.content).trimEnd();
		if (text.length === 0) return;
		const lines = text.split("\n").filter((line) => line.trim().length > 0);
		const last = lines[lines.length - 1];
		if (last === undefined) return;

		state.lastUpdate = now;
		const prefix = `  ${this.theme.dim("⎿")} `;
		const available = Math.max(16, this.width - visibleLength(state.base) - 5);
		const shown = truncate(last.replace(/\s+/g, " ").trim(), available);
		this.write(`\r\x1b[2K${state.base}${prefix}${this.theme.dim(shown)}`);
	}

	private resultLabel(name: string, result: ToolResult): string {
		const boldName = this.theme.bold(name);
		const details = result.details;

		if (isJsonObject(details)) {
			const summary = details["summary"];
			if (typeof summary === "string" && summary.trim().length > 0) {
				const text = summary.trim();
				const firstWord = text.split(/\s+/)[0] ?? "";
				return firstWord.toLowerCase() === name.toLowerCase() ? text : `${boldName} ${text}`;
			}

			const added = numberOf(details["added"]);
			const removed = numberOf(details["removed"]);
			if (added !== undefined || removed !== undefined) {
				const path =
					typeof details["path"] === "string"
						? details["path"]
						: typeof details["file_path"] === "string"
							? details["file_path"]
							: undefined;
				const counts = `${this.theme.green(`+${added ?? 0}`)} ${this.theme.red(`−${removed ?? 0}`)}`;
				return path ? `${counts}  ${this.theme.dim(path)}` : counts;
			}

			const exitCode = numberOf(details["exitCode"]);
			if (exitCode !== undefined && typeof details["command"] === "string") {
				const code = exitCode === 0 ? this.theme.green("exit 0") : this.theme.red(`exit ${exitCode}`);
				return details["timedOut"] === true ? `${code} ${this.theme.red("timed out")}` : code;
			}

			const lineCount = numberOf(details["lines"]);
			if (lineCount !== undefined) {
				return `${lineCount} line${lineCount === 1 ? "" : "s"}`;
			}

			const todos = details["todos"];
			if (Array.isArray(todos)) {
				const done = todos.filter((item) => typeof item === "object" && item !== null && (item as { status?: unknown }).status === "completed").length;
				return `${done}/${todos.length} done`;
			}

			const matches = numberOf(details["matches"]);
			if (matches !== undefined) {
				return `${matches} match${matches === 1 ? "" : "es"}`;
			}
		}

		const text = textOf(result.content).trim();
		if (text.length === 0) return name;
		const lines = text.split("\n");
		if (lines.length === 1) return truncate(lines[0] ?? "", 70);
		return `${lines.length} lines`;
	}

	private printToolError(text: string): void {
		const raw = text.trim().length > 0 ? text : "tool failed";
		const lines = raw.replace(/\r\n?/g, "\n").split("\n");
		while (lines.length > 1 && (lines[lines.length - 1] ?? "").trim() === "") lines.pop();

		const shown = lines.slice(0, 3);
		this.writeLine(this.theme.red(`  ⎿ Error: ${shown[0] ?? ""}`));
		for (const line of shown.slice(1)) this.writeLine(this.theme.red(`    ${line}`));
		const more = lines.length - shown.length;
		if (more > 0) this.writeLine(this.theme.red(`    … ${more} more line${more === 1 ? "" : "s"}`));
	}

	/** A compact checklist, so progress is visible without opening /todos. */
	/** A few changed lines under an Edit result; the rest stays in the session log. */
	private printMiniDiff(diff: string): void {
		const lines = diff
			.replace(/\r\n?/g, "\n")
			.split("\n")
			.filter((line) => line.length > 0 && !/^(?:---|\+\+\+)\s/.test(line));
		const shown = lines.slice(0, 8);
		for (const line of shown) {
			const paint = line.startsWith("+")
				? this.theme.green
				: line.startsWith("-")
					? this.theme.red
					: line.startsWith("@@")
						? this.theme.cyan
						: this.theme.gray;
			this.writeLine(`    ${paint(line)}`);
		}
		if (lines.length > shown.length) {
			this.writeLine(this.theme.dim(`    … ${lines.length - shown.length} more lines`));
		}
	}

	private printTodoChecklist(details: JsonObject): void {
		const todos = details["todos"];
		if (!Array.isArray(todos)) return;
		for (const [index, item] of todos.entries()) {
			if (typeof item !== "object" || item === null) continue;
			const todo = item as { content?: unknown; status?: unknown };
			const content = typeof todo.content === "string" ? todo.content : "";
			const status = todo.status;
			const mark = status === "completed" ? this.theme.green("✔") : status === "in_progress" ? this.theme.accent("→") : this.theme.dim("·");
			const line = `${index + 1}. ${content}`;
			this.writeLine(`  ${mark} ${status === "completed" ? this.theme.dim(line) : line}`);
		}
	}

	private handleToolEnd(event: Extract<AgentEvent, { type: "tool_end" }>): void {
		const state = this.tools.get(event.toolCallId);
		this.tools.delete(event.toolCallId);

		const wasLive = this.live && this.liveToolId === event.toolCallId;
		if (wasLive) this.finishLive(true);

		const base = state?.base ?? formatToolLine(event.name, "", this.theme);

		if (event.isError) {
			if (wasLive) this.writeLine(base);
			this.printToolError(textOf(event.result.content));
			this.lastKind = "error";
			return;
		}

		const label = this.resultLabel(event.name, event.result);

		if (this.toolDisplay === "turn" && event.name !== "TodoWrite") {
			this.turnTools.push({ name: event.name, summary: state?.summary ?? "", label, durationMs: event.durationMs });
			this.lastKind = "tool";
			return;
		}

		if (wasLive) this.writeLine(base);
		else if (event.name === "TodoWrite") this.writeLine(base);
		if (event.name === "TodoWrite" && isJsonObject(event.result.details)) this.printTodoChecklist(event.result.details);
		const duration = this.theme.dim(`· ${formatDuration(event.durationMs)}`);
		if (this.toolDisplay === "summary") {
			this.writeLine(`${base} ${this.theme.success("✔")} ${label} ${duration}`);
		} else {
			this.writeLine(`  ${this.theme.dim("⎿")} ${this.theme.success("✔")} ${label} ${duration}`);
		}
		if (event.name === "Edit" && isJsonObject(event.result.details)) {
			const diff = event.result.details["diff"];
			if (typeof diff === "string" && diff.length > 0) this.printMiniDiff(diff);
		}
		this.lastKind = "tool";
	}

	// -- public surface -----------------------------------------------------

	userMessage(text: string): void {
		this.flushThinking();
		this.settleText();
		this.finishLive(false);
		this.gap();

		const normalized = text.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
		const lines = normalized.split("\n");
		const gutter = this.theme.accent("▌");
		for (const line of lines) {
			this.writeLine(`${gutter} ${this.theme.bold(line)}`);
		}
		this.textBlockStarted = false;
		this.lastKind = "user";
	}

	info(text: string): void {
		this.flushThinking();
		this.settleText();
		this.finishLive(false);
		this.gapBeforeSystem();
		this.writeLine(this.theme.dim(`· ${text}`));
		this.lastKind = "info";
	}

	warn(text: string): void {
		this.flushThinking();
		this.settleText();
		this.finishLive(false);
		this.gapBeforeSystem();
		this.writeLine(this.theme.yellow(`⚠ ${text}`));
		this.lastKind = "warn";
	}

	error(text: string): void {
		this.flushThinking();
		this.settleText();
		this.finishLive(false);
		this.gapBeforeSystem();

		const lines = text.replace(/\r\n?/g, "\n").split("\n");
		while (lines.length > 1 && (lines[lines.length - 1] ?? "").trim() === "") lines.pop();
		const shown = lines.slice(0, 3);
		this.writeLine(this.theme.red(`✖ ${shown[0] ?? ""}`));
		for (const line of shown.slice(1)) this.writeLine(this.theme.red(`  ${line}`));
		const more = lines.length - shown.length;
		if (more > 0) this.writeLine(this.theme.red(`  … ${more} more line${more === 1 ? "" : "s"}`));
		this.lastKind = "error";
	}

	flush(): void {
		this.flushThinking();
		this.settleText();
		this.finishLive(false);
		this.clearTimer();
	}

	usage(): Usage {
		const result: Usage = {
			input: this.totalUsage.input,
			output: this.totalUsage.output,
			cacheRead: this.totalUsage.cacheRead,
			cacheWrite: this.totalUsage.cacheWrite,
		};
		if (this.totalUsage.cost !== undefined) result.cost = this.totalUsage.cost;
		return result;
	}

	handle(event: AgentEvent): void {
		switch (event.type) {
			case "agent_start":
				this.sawAssistantText = false;
				this.sawToolThisRun = false;
				return;

			case "turn_start":
				this.turnTools = [];
				return;

			case "message_start":
				if (event.message.role === "assistant") {
					this.textBlockStarted = false;
					this.thinkingBuf = "";
				}
				return;

			case "message_update": {
				const delta = event.delta;
				if (delta.type === "text_delta") {
					this.handleTextDelta(delta.text);
				} else if (delta.type === "thinking_delta") {
					this.thinkingBuf += delta.text;
				}
				return;
			}

			case "message_end": {
				const message: Message = event.message;
				if (message.role !== "assistant") return;
				this.flushThinking();
				this.settleText();
				this.totalUsage = addUsage(this.totalUsage, message.usage);
				if (message.stopReason === "error") {
					const detail = message.errorMessage ?? "the model request failed";
					this.finishLive(true);
					this.gap();
					const lines = detail.replace(/\r\n?/g, "\n").split("\n").slice(0, 3);
					this.writeLine(this.theme.red(`✖ ${lines[0] ?? ""}`));
					for (const line of lines.slice(1)) this.writeLine(this.theme.red(`  ${line}`));
					this.lastKind = "error";
				}
				this.textBlockStarted = false;
				return;
			}

			case "tool_start":
				this.handleToolStart(event);
				return;

			case "tool_update":
				this.handleToolUpdate(event);
				return;

			case "tool_end":
				this.handleToolEnd(event);
				return;

			case "compaction_start":
				this.info("Compacting conversation…");
				return;

			case "compaction_end":
				this.info(`Compacted: removed ${event.removed} · kept ${event.kept}`);
				return;

			case "turn_end":
				// Usage belongs to the footer; the assistant message already
				// streamed to the screen. A collapsed turn leaves one line.
				this.flushTurnTools();
				return;

			case "agent_end":
				this.handleAgentEnd(event);
				return;
		}
	}

	private handleAgentEnd(event: Extract<AgentEvent, { type: "agent_end" }>): void {
		this.flushThinking();
		this.settleText();
		this.finishLive(false);

		const usage = event.usage;
		const anyTokens = usage.input > 0 || usage.output > 0 || usage.cacheRead > 0 || usage.cacheWrite > 0;
		if (anyTokens) {
			const next: Usage = {
				input: usage.input,
				output: usage.output,
				cacheRead: usage.cacheRead,
				cacheWrite: usage.cacheWrite,
			};
			const cost = usage.cost ?? this.totalUsage.cost;
			if (cost !== undefined) next.cost = cost;
			this.totalUsage = next;
		} else if (usage.cost !== undefined) {
			this.totalUsage.cost = usage.cost;
		}

		if (!this.sawAssistantText && this.sawToolThisRun) {
			this.writeLine(this.theme.dim("no closing message from the model"));
		}

		const turns = event.turns;
		const parts = [
			`${turns} turn${turns === 1 ? "" : "s"}`,
			`${formatTokens(usage.input)} in / ${formatTokens(usage.output)} out`,
		];
		if (usage.cacheRead > 0) parts.push(`${formatTokens(usage.cacheRead)} cached`);
		if (this.showCost) {
			// Unknown pricing is not free; say so instead of printing $0.000.
			if (usage.cost !== undefined) parts.push(formatCost(usage.cost));
			else if (anyTokens) parts.push("cost n/a");
		}

		this.gap();
		this.writeLine(this.theme.dim(`── ${parts.join(" · ")} ──`));
		this.lastKind = "footer";
	}
}

export function createRenderer(opts: RendererOptions = {}): Renderer & { usage(): Usage } {
	return new TerminalRenderer(opts);
}
