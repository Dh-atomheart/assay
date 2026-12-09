/**

 * The prompt box.

 *

 * A framed editor pinned to the bottom of the screen: working status lives in

 * the top border, hints in the bottom border, completions above it. It stays

 * attached while the agent runs, so typing during a run steers instead of

 * waiting — the entire reason this is a component and not `readline`.

 *

 * It owns the raw-mode input loop. Everything it draws goes through `Screen`,

 * which knows where the block is and how to erase it before new output lands.

 */



import fs from "node:fs";

import os from "node:os";

import path from "node:path";

import process from "node:process";

import type { Theme } from "./theme.ts";

import type { Screen } from "./screen.ts";

import type { BottomFrame } from "./screen.ts";

import { complete, createFileIndex, type CommandHint, type Suggestion } from "./complete.ts";

import { padToWidth, truncateToWidth, visibleWidth, wrapToWidth } from "./width.ts";



/** The slice of a TTY stream the prompt actually uses. */

export interface PromptInput {

	isTTY?: boolean;

	setRawMode?(on: boolean): void;

	setEncoding(encoding: BufferEncoding): unknown;

	resume(): void;

	pause(): void;

	write(chunk: string): unknown;

	on(event: "data", listener: (chunk: string) => void): unknown;

	off(event: "data", listener: (chunk: string) => void): unknown;

}



export interface SelectItem {

	label: string;

	description?: string;

	value: string;

}



interface SelectState {

	title: string;

	items: SelectItem[];

	filtered: SelectItem[];

	index: number;

	filter: string;

	resolve: (value: string | null) => void;

}



export interface PromptStatus {

	/** Spinner character, e.g. "⠹". */

	frame?: string;

	/** "Working", "Compacting", "Retrying". */

	label: string;

	/** "12s · ↑3.2k ↓840". */

	detail?: string;

}



/** `200k`, `1M`, `128k` — compact model window label. */
export function formatContextWindow(window: number): string {
	if (!Number.isFinite(window) || window <= 0) return "?";
	if (window >= 1_000_000) {
		const millions = window / 1_000_000;
		return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`;
	}
	if (window >= 1000) return `${Math.round(window / 1000)}k`;
	return String(window);
}

/** `42%/1M`, coloured yellow at 60% and red at 80%. */
export function formatContextUsage(context: { ratio: number; window: number }, theme: Theme): string {
	const percent = Math.min(999, Math.max(0, Math.round(context.ratio * 100)));
	const paint = percent >= 80 ? theme.red : percent >= 60 ? theme.yellow : theme.muted;
	return `${paint(`${percent}%`)}${theme.dim(`/${formatContextWindow(context.window)}`)}`;
}


export interface PromptChrome {

	mode: string;

	model: string;

	/** Idle label in the top border, usually the project name. */

	label?: string;

	status: PromptStatus | null;

	/** Model context window usage, rendered at the bottom right. */

	context?: { ratio: number; window: number };

	/** Messages typed while busy; rendered above the input box. */

	queued?: Array<{ text: string; priority: "now" | "next" | "later" }>;

}



export interface PromptHandlers {

	submit(text: string): void;

	steer(text: string): void;

	/** Queue for after the current task instead of steering it now. */
	followUp?(text: string): void;

	interrupt(): void;

	cycleMode(): void;

	exit(): void;

}



export interface PromptOptions {

	screen: Screen;

	theme: Theme;

	handlers: PromptHandlers;

	chrome: () => PromptChrome;

	commands?: readonly CommandHint[];

	historyFile?: string;

	cwd?: string;

	/** Injectable for tests; defaults to the process stdin. */

	input?: PromptInput;

}



const MAX_HISTORY = 200;

const MAX_INPUT_ROWS = 10;

/**
 * Braille spinner frames. The tick only advances this index; the frame diff
 * decides that one line changed, so animating costs a single-line repaint.
 */
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];




interface AskState {

	question: string;

	options?: string[];

	resolve: (answer: string | null) => void;

}



export class PromptBox {

	private screen: Screen;

	private theme: Theme;

	private handlers: PromptHandlers;

	private chrome: () => PromptChrome;

	private commands: readonly CommandHint[];

	private historyFile: string;

	private input: PromptInput;

	private fileIndex: ReturnType<typeof createFileIndex>;



	private buffer = "";

	private cursor = 0;

	private history: string[] = [];

	private historyIndex = 0;

	private draft = "";



	private suggestions: Suggestion[] = [];

	private suggestionIndex = 0;

	private suggestionStart = 0;

	private suggestionEnd = 0;



	private askState: AskState | null = null;

	private selectState: SelectState | null = null;

	private pasteBuffer: string | null = null;

	private started = false;

	private lastCtrlC = 0;

	/** Which frame of the status spinner is showing. */

	private spinnerIndex = 0;

	private ticker: ReturnType<typeof setInterval> | null = null;

	/** A resize reflows the terminal; our line count is no longer trustworthy. */

	/** Dragging a window fires many resize events; repaint once they settle. */
	private resizeTimer: ReturnType<typeof setTimeout> | null = null;

	private readonly onResize = () => {
		if (this.resizeTimer !== null) clearTimeout(this.resizeTimer);
		this.resizeTimer = setTimeout(() => {
			this.resizeTimer = null;
			this.screen.resize();
		}, 60);
	};

	private onData?: (chunk: string) => void;



	constructor(options: PromptOptions) {

		this.screen = options.screen;

		this.theme = options.theme;

		this.handlers = options.handlers;

		this.chrome = options.chrome;

		this.commands = options.commands ?? [];

		this.historyFile = options.historyFile ?? path.join(os.homedir(), ".assay", "history");

		this.input = options.input ?? process.stdin;

		this.fileIndex = createFileIndex(options.cwd ?? process.cwd());

		this.history = loadHistory(this.historyFile);

		this.historyIndex = this.history.length;

	}



	// -- lifecycle ----------------------------------------------------------



	start(): void {

		if (this.started) return;

		this.started = true;

		this.screen.attach(() => this.render());



		if (!this.input.isTTY) return;

		this.input.setRawMode?.(true);

		this.input.resume();

		this.input.setEncoding("utf8");

		this.screen.control("\x1b[?2004h"); // bracketed paste

		this.onData = (chunk: string) => this.onInput(chunk);

		this.input.on("data", this.onData);

		this.ticker = setInterval(() => this.tick(), this.screen.synchronized ? 100 : 260);

		this.ticker.unref?.();

		process.stdout.on("resize", this.onResize);

	}



	stop(): void {

		if (!this.started) return;

		this.started = false;

		if (this.ticker) clearInterval(this.ticker);

		if (this.resizeTimer !== null) {

			clearTimeout(this.resizeTimer);

			this.resizeTimer = null;

		}

		this.ticker = null;

		process.stdout.off("resize", this.onResize);

		if (this.input.isTTY) {

			this.screen.control("\x1b[?2004l");

			if (this.onData) this.input.off("data", this.onData);

			this.input.setRawMode?.(false);

			this.input.pause();

		}

		this.screen.attach(null);

	}



	/** Ask a one-off question (permission, plan approval) and wait for an answer. */

	ask(question: string, options?: string[]): Promise<string | null> {

		// The user may have been half-way through a steering message when a

		// permission prompt arrived. Keep the draft and put it back after.

		const saved = { buffer: this.buffer, cursor: this.cursor };

		this.buffer = "";

		this.cursor = 0;

		this.dismissSuggestions();



		return new Promise((resolve) => {

			const settle = (answer: string | null) => {

				this.buffer = saved.buffer;

				this.cursor = Math.min(saved.cursor, saved.buffer.length);

				this.askState = null;

				resolve(answer);

			};

			this.askState = { question, options, resolve: settle };

			this.screen.redraw();

		});

	}



	/**

	 * Pick one item from a list. Arrow keys move, typing filters, Enter

	 * resolves the value, Esc resolves null.

	 */

	select(title: string, items: SelectItem[]): Promise<string | null> {

		const saved = { buffer: this.buffer, cursor: this.cursor };

		this.buffer = "";

		this.cursor = 0;

		this.dismissSuggestions();



		return new Promise((resolve) => {

			const settle = (value: string | null) => {

				this.buffer = saved.buffer;

				this.cursor = Math.min(saved.cursor, saved.buffer.length);

				this.selectState = null;

				resolve(value);

			};

			this.selectState = { title, items, filtered: items, index: 0, filter: "", resolve: settle };

			this.screen.redraw();

		});

	}



	/** Re-render after the working status changed from outside. */

	refresh(): void {

		this.screen.redraw();

	}



	/**

	 * Redraw only when the status text actually changed.

	 *

	 * The elapsed counter moves once a second; a per-tick spinner would repaint

	 * the whole block eight times a second, which reads as flicker on Windows

	 * terminals even with synchronized output.

	 */

	private tick(): void {

		const status = this.chrome().status;

		if (!status) return;

		// Advance the spinner every tick. Only the top border changes, and the
		// screen repaints just that line, so this is cheap enough to animate.

		this.spinnerIndex = (this.spinnerIndex + 1) % SPINNER.length;

		this.screen.redraw();

	}



	// -- input --------------------------------------------------------------



	private onInput(chunk: string): void {

		if (chunk.includes("\x1b[200~")) {

			this.pasteBuffer = "";

			chunk = chunk.slice(chunk.indexOf("\x1b[200~") + 6);

		}

		if (this.pasteBuffer !== null) {

			const end = chunk.indexOf("\x1b[201~");

			if (end === -1) {

				this.pasteBuffer += chunk;

				return;

			}

			this.pasteBuffer += chunk.slice(0, end);

			const pasted = this.pasteBuffer.replace(/\r\n?/g, "\n");

			this.pasteBuffer = null;

			this.insert(pasted);

			this.refreshSuggestions();

			this.screen.redraw();

			return;

		}



		let index = 0;

		while (index < chunk.length) {

			const rest = chunk.slice(index);



			// Escape sequences first: they are the only multi-byte keys.

			const sequence = tokenizeEscape(rest);

			if (sequence) {

				if (sequence.key) this.handleSequence(sequence.key);

				// An unrecognised sequence is consumed, never typed: function keys,

				// modified arrows and OSC replies are not text.

				index += sequence.length;

				continue;

			}



			const char = String.fromCodePoint(chunk.codePointAt(index) ?? 0);

			this.handleChar(char);

			index += char.length;

		}

		this.screen.redraw();

	}



	private handleSequence(key: string): void {

		if (this.selectState) {

			this.handleSelectKey(key);

			return;

		}



		switch (key) {

			case "up":

				this.moveSuggestion(-1) || this.historyMove(-1);

				return;

			case "down":

				this.moveSuggestion(1) || this.historyMove(1);

				return;

			case "left":

				this.cursor = prevIndex(this.buffer, this.cursor);

				return;

			case "right":

				this.cursor = nextIndex(this.buffer, this.cursor);

				return;

			case "home":

				this.cursor = 0;

				return;

			case "end":

				this.cursor = this.buffer.length;

				return;

			case "delete":

				this.deleteAt();

				return;

			case "shift-tab":

				if (!this.askState) this.handlers.cycleMode();

				return;

			case "newline":

				this.insert("\n");

				this.refreshSuggestions();

				return;

			case "escape":

				this.handleEscape();

				return;

			default:

				return;

		}

	}



	private handleChar(char: string): void {

		const code = char.codePointAt(0) ?? 0;



		if (this.selectState) {

			this.handleSelectChar(char);

			return;

		}



		if (char === "\r") {

			this.submitLine();

			return;

		}

		if (char === "\n") {

			this.insert("\n");

			this.refreshSuggestions();

			return;

		}

		if (char === "\t") {

			this.acceptSuggestion();

			return;

		}

		if (char === "\x7f" || char === "\b") {

			this.deleteBackward();

			this.refreshSuggestions();

			return;

		}

		if (char === "\x03") {

			this.handleCtrlC();

			return;

		}

		if (char === "\x04") {

			if (this.buffer.length === 0 && !this.chrome().status) this.handlers.exit();

			return;

		}

		if (char === "\x0c") {

			this.screen.clear();

			return;

		}

		if (char === "\x01") {

			this.cursor = 0;

			return;

		}

		if (char === "\x05") {

			this.cursor = this.buffer.length;

			return;

		}

		if (char === "\x15") {

			this.buffer = this.buffer.slice(this.cursor);

			this.cursor = 0;

			this.refreshSuggestions();

			return;

		}

		if (char === "\x0b") {

			this.buffer = this.buffer.slice(0, this.cursor);

			this.refreshSuggestions();

			return;

		}

		if (char === "\x17") {

			this.deleteWord();

			this.refreshSuggestions();

			return;

		}

		if (code < 0x20) return;



		this.insert(char);

		this.refreshSuggestions();

	}



	private handleSelectKey(key: string): void {

		const state = this.selectState;

		if (!state) return;

		if (key === "up" || key === "down") {

			if (state.filtered.length === 0) return;

			const step = key === "up" ? -1 : 1;

			state.index = (state.index + step + state.filtered.length) % state.filtered.length;

			return;

		}

		if (key === "escape") state.resolve(null);

	}



	private handleSelectChar(char: string): void {

		const state = this.selectState;

		if (!state) return;

		if (char === "\r") {

			const choice = state.filtered[state.index];

			state.resolve(choice ? choice.value : null);

			return;

		}

		if (char === "\x03") {

			state.resolve(null);

			return;

		}

		if (char === "\x7f" || char === "\b") {

			state.filter = state.filter.slice(0, -1);

			this.refilterSelect();

			return;

		}

		const code = char.codePointAt(0) ?? 0;

		if (code >= 0x20) {

			state.filter += char;

			this.refilterSelect();

		}

	}



	private refilterSelect(): void {

		const state = this.selectState;

		if (!state) return;

		const needle = state.filter.trim().toLowerCase();

		state.filtered = needle

			? state.items.filter((item) => `${item.label} ${item.description ?? ""}`.toLowerCase().includes(needle))

			: state.items;

		state.index = Math.min(state.index, Math.max(0, state.filtered.length - 1));

	}



	private handleEscape(): void {

		if (this.suggestions.length > 0) {

			this.dismissSuggestions();

			return;

		}

		if (this.askState) {

			const ask = this.askState;

			this.askState = null;

			this.buffer = "";

			this.cursor = 0;

			ask.resolve(null);

			return;

		}

		if (this.chrome().status) {

			this.handlers.interrupt();

			return;

		}

		if (this.buffer.length > 0) {

			this.buffer = "";

			this.cursor = 0;

		}

	}



	private handleCtrlC(): void {

		if (this.chrome().status) {

			this.handlers.interrupt();

			return;

		}

		if (this.buffer.length > 0) {

			this.buffer = "";

			this.cursor = 0;

			this.dismissSuggestions();

			return;

		}

		const now = Date.now();

		if (now - this.lastCtrlC < 1_200) {

			this.handlers.exit();

			return;

		}

		this.lastCtrlC = now;

		this.screen.writeLine(this.theme.dim("press ctrl+c again to exit"));

	}



	private submitLine(asFollowUp = false): void {

		const text = this.buffer;



		if (this.askState) {

			const ask = this.askState;

			this.askState = null;

			this.buffer = "";

			this.cursor = 0;

			ask.resolve(text.trim() || ask.options?.[0] || "");

			return;

		}



		if (this.suggestions.length > 0 && this.suggestionIndex === 0 && text.trim().length === 0) {

			this.acceptSuggestion();

			return;

		}



		const trimmed = text.trim();

		if (trimmed.length === 0) {

			this.buffer = "";

			this.cursor = 0;

			return;

		}



		this.buffer = "";

		this.cursor = 0;

		this.dismissSuggestions();

		this.pushHistory(trimmed);

		this.screen.redraw();



		if (this.chrome().status) {
			if (asFollowUp && this.handlers.followUp) this.handlers.followUp(trimmed);
			else this.handlers.steer(trimmed);
		} else this.handlers.submit(trimmed);

	}



	// -- editing ------------------------------------------------------------



	private insert(text: string): void {

		this.buffer = this.buffer.slice(0, this.cursor) + text + this.buffer.slice(this.cursor);

		this.cursor += text.length;

	}



	private deleteBackward(): void {

		if (this.cursor === 0) return;

		const prev = prevIndex(this.buffer, this.cursor);

		this.buffer = this.buffer.slice(0, prev) + this.buffer.slice(this.cursor);

		this.cursor = prev;

	}



	private deleteAt(): void {

		if (this.cursor >= this.buffer.length) return;

		const next = nextIndex(this.buffer, this.cursor);

		this.buffer = this.buffer.slice(0, this.cursor) + this.buffer.slice(next);

	}



	private deleteWord(): void {

		if (this.cursor === 0) return;

		let index = this.cursor;

		while (index > 0 && /\s/.test(this.buffer[index - 1] ?? "")) index -= 1;

		while (index > 0 && !/\s/.test(this.buffer[index - 1] ?? "")) index -= 1;

		this.buffer = this.buffer.slice(0, index) + this.buffer.slice(this.cursor);

		this.cursor = index;

	}



	private historyMove(direction: number): void {

		if (this.history.length === 0) return;

		if (this.historyIndex === this.history.length) this.draft = this.buffer;

		const next = Math.max(0, Math.min(this.history.length, this.historyIndex + direction));

		if (next === this.historyIndex) return;

		this.historyIndex = next;

		this.buffer = next === this.history.length ? this.draft : (this.history[next] ?? "");

		this.cursor = this.buffer.length;

		this.dismissSuggestions();

	}



	private pushHistory(text: string): void {

		if (this.history[this.history.length - 1] !== text) this.history.push(text);

		if (this.history.length > MAX_HISTORY) this.history = this.history.slice(-MAX_HISTORY);

		this.historyIndex = this.history.length;

		this.draft = "";

		saveHistory(this.historyFile, this.history);

	}



	// -- completion ---------------------------------------------------------



	private refreshSuggestions(): void {

		const result = complete(this.buffer, this.cursor, this.commands, this.fileIndex.list());

		this.suggestions = result?.suggestions ?? [];

		this.suggestionStart = result?.start ?? 0;

		this.suggestionEnd = result?.end ?? 0;

		this.suggestionIndex = 0;

	}



	private dismissSuggestions(): void {

		this.suggestions = [];

		this.suggestionIndex = 0;

	}



	private moveSuggestion(direction: number): boolean {

		if (this.suggestions.length === 0) return false;

		const next = this.suggestionIndex + direction;

		if (next < 0 || next >= this.suggestions.length) return false;

		this.suggestionIndex = next;

		return true;

	}



	private acceptSuggestion(): void {

		if (this.suggestions.length === 0) return;

		const choice = this.suggestions[this.suggestionIndex];

		if (!choice) return;

		const value = choice.kind === "file" ? `${choice.value} ` : choice.value;

		this.buffer = this.buffer.slice(0, this.suggestionStart) + value + this.buffer.slice(this.suggestionEnd);

		this.cursor = this.suggestionStart + value.length;

		this.dismissSuggestions();

	}



	// -- rendering ----------------------------------------------------------



	private render(): BottomFrame {

		// One column short on purpose: a line that ends exactly at the last

		// column leaves a pending wrap, and the next character would push the

		// block down one row, breaking the erase math.

		const width = Math.max(20, this.screen.width - 1);

		const chrome = this.chrome();

		const lines: string[] = [""];

		lines.push(...this.renderQueued(width, chrome));

		if (this.selectState) lines.push(...this.renderSelect(width));

		else if (this.suggestions.length > 0) lines.push(...this.renderSuggestions(width));



		const topIndex = lines.length;

		const input = this.renderInput(width, chrome);

		lines.push(this.renderTop(width, chrome), ...input.lines, this.renderBottom(width, chrome));



		const frame = lines.map((line) => truncateToWidth(line, width));
		return { lines: frame, cursor: { row: topIndex + 1 + input.cursorRow, col: input.cursorCol } };

	}



	/** Queued messages stay visible above the box; only the first four fit. */
	private renderQueued(width: number, chrome: PromptChrome): string[] {
		const queued = chrome.queued ?? [];
		if (queued.length === 0) return [];
		const theme = this.theme;
		const shown = queued.slice(0, 4);
		const later = queued.filter((item) => item.priority === "later").length;
		const label = later > 0 ? `  ⏳ ${queued.length} queued · ${later} later` : `  ⏳ ${queued.length} queued`;
		const lines = [theme.dim(label)];
		shown.forEach((item, index) => {
			const mark = item.priority === "now" ? theme.red("!") : item.priority === "later" ? theme.dim("·") : theme.accent("›");
			lines.push(truncateToWidth(`  ${mark} ${theme.dim(`${index + 1}.`)} ${oneLine(item.text)}`, width));
		});
		if (queued.length > shown.length) lines.push(theme.dim(`  … ${queued.length - shown.length} more`));
		return lines;
	}

	private renderTop(width: number, chrome: PromptChrome): string {
		const theme = this.theme;
		const status = chrome.status;

		// Any label can arrive with embedded newlines (a Bash summary with a
		// multi-line command). A newline inside a frame line wraps the terminal
		// and desynchronizes the block height, so it is flattened first.
		const leftRaw = this.askState
			? theme.yellow(`? ${oneLine(this.askState.question)}`)
			: this.selectState
				? theme.accent(
						`${oneLine(this.selectState.title)}${this.selectState.filter ? `: ${oneLine(this.selectState.filter)}` : ""}`,
					)
				: status
					? `${theme.accent(SPINNER[this.spinnerIndex % SPINNER.length] ?? "⠋")} ${theme.accent(oneLine(status.label))}${status.detail ? theme.dim(` · ${oneLine(status.detail)}`) : ""}`
					: theme.accent(chrome.label ? oneLine(chrome.label) : "›");

		const modePaint =
			chrome.mode === "acceptEdits"
				? theme.green
				: chrome.mode === "review"
					? theme.yellow
					: chrome.mode === "auto"
						? theme.magenta
						: chrome.mode === "plan"
							? theme.blue
							: chrome.mode === "bypass"
								? theme.red
								: theme.muted;
		const right = this.askState || this.selectState
			? theme.dim("esc cancel")
			: `${modePaint(MODE_LABEL[chrome.mode] ?? chrome.mode)}${theme.dim(" · ")}${theme.dim(shortModel(chrome.model))}`;

		const rightWidth = visibleWidth(right);
		// "╭─ " + left + " " + fill + " " + right + " ─╮" with one column spare.
		const maxLeft = Math.max(8, width - 9 - rightWidth);
		const left = truncateToWidth(leftRaw, maxLeft);
		const fillWidth = Math.max(1, width - 8 - visibleWidth(left) - rightWidth);
		const line = `${theme.border("╭─")} ${left} ${theme.border("─".repeat(fillWidth))} ${right} ${theme.border("─╮")}`;
		return truncateToWidth(line, width);
	}

	private renderInput(
		width: number,
		chrome: PromptChrome,
	): { lines: string[]; cursorRow: number; cursorCol: number } {
		const theme = this.theme;
		const inner = Math.max(4, width - 4);
		const contentWidth = Math.max(1, inner - 2);
		const question = this.askState?.question;
		const source = this.buffer;
		const logical = source.split("\n");

		const wrapped: string[] = [];
		let cursorRow = 0;
		let cursorCol = 0;
		let offset = 0;

		for (let lineIndex = 0; lineIndex < logical.length; lineIndex += 1) {
			const line = logical[lineIndex] ?? "";
			const prefix = lineIndex === 0 ? (question ? "? " : "› ") : "  ";
			const segments = wrapSegments(line, contentWidth);
			const lineIsCursor = this.cursor >= offset && this.cursor <= offset + line.length;
			for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex += 1) {
				const segment = segments[segmentIndex]!;
				const row = wrapped.length;
				if (lineIsCursor && this.cursor - offset >= segment.start && this.cursor - offset <= segment.end) {
					cursorRow = row;
					const within = Math.max(0, Math.min(segment.text.length, this.cursor - offset - segment.start));
					cursorCol = 4 + visibleWidth(segment.text.slice(0, within));
				}
				wrapped.push(`${segmentIndex === 0 ? prefix : "  "}${segment.text}`);
			}
			offset += line.length + 1;
		}

		if (wrapped.length === 0) wrapped.push(question ? "? " : "› ");

		// Scroll a tall paste: keep the cursor line visible.
		let start = 0;
		if (wrapped.length > MAX_INPUT_ROWS) {
			start = Math.max(0, Math.min(wrapped.length - MAX_INPUT_ROWS, cursorRow - MAX_INPUT_ROWS + 1));
		}
		const visible = wrapped.slice(start, start + MAX_INPUT_ROWS);
		const lines = visible.map((text) => {
			const padded = padToWidth(truncateToWidth(text, inner), inner);
			return `${theme.border("│")} ${padded} ${theme.border("│")}`;
		});

		const rows = lines.length;
		const adjustedRow = start > 0 ? Math.max(0, cursorRow - start) : cursorRow;
		return {
			lines,
			cursorRow: Math.min(rows - 1, Math.max(0, adjustedRow)),
			cursorCol: Math.min(width - 2, Math.max(0, cursorCol)),
		};
	}

	private renderBottom(width: number, chrome: PromptChrome): string {
		const theme = this.theme;
		const hint = this.selectState
			? "↑↓ choose · type to filter · ⏎ confirm · esc cancel"
			: this.askState
				? this.askState.options?.length
					? `${this.askState.options.join(" / ")} · ⏎ confirm · esc cancel`
					: "⏎ confirm · esc cancel"
				: chrome.status
					? "esc stop · ⏎ steer · ^T queue"
					: "⏎ send · ⇧⏎ newline · ⇥ complete · ⇧⇥ mode · ^C exit";

		const usage = chrome.context ? formatContextUsage(chrome.context, theme) : "";
		const usageWidth = visibleWidth(usage);
		const label = truncateToWidth(hint, Math.max(8, width - 9 - usageWidth));
		const labelWidth = visibleWidth(label);
		if (usage === "") {
			const fillWidth = Math.max(1, width - 6 - labelWidth);
			return `${theme.border("╰─")} ${theme.dim(label)} ${theme.border("─".repeat(fillWidth))}${theme.border("─╯")}`;
		}
		const fillWidth = Math.max(1, width - 8 - labelWidth - usageWidth);
		return `${theme.border("╰─")} ${theme.dim(label)} ${theme.border("─".repeat(fillWidth))} ${usage} ${theme.border("─╯")}`;
	}


	private renderSelect(width: number): string[] {

		const state = this.selectState;

		if (!state) return [];

		const theme = this.theme;

		if (state.filtered.length === 0) return [theme.dim("  no match")];



		const windowSize = 10;

		const start = Math.max(0, Math.min(state.index - Math.floor(windowSize / 2), state.filtered.length - windowSize));

		const rows: string[] = [];

		for (let offset = 0; offset < Math.min(windowSize, state.filtered.length - start); offset += 1) {

			const item = state.filtered[start + offset]!;

			const selected = start + offset === state.index;

			const marker = selected ? theme.accent("▸ ") : "  ";

			const label = selected ? theme.accent(item.label) : theme.bold(item.label);

			const description = item.description ? theme.dim(`  ${item.description}`) : "";

			rows.push(truncateToWidth(`  ${marker}${label}${description}`, width - 1));

		}

		if (state.filtered.length > windowSize) {

			rows.push(theme.dim(`  … ${state.filtered.length} total`));

		}

		return rows;

	}



	private renderSuggestions(width: number): string[] {

		const theme = this.theme;

		const total = this.suggestions.length;

		const maxVisible = 8;

		const rows: string[] = [];

		let start = 0;

		if (total > maxVisible) {

			start = Math.min(Math.max(0, this.suggestionIndex - Math.floor(maxVisible / 2)), total - maxVisible);

			rows.push(theme.dim(`  ${start + 1}–${start + maxVisible} of ${total} · ↑↓`));

		}

		const end = Math.min(total, start + maxVisible);

		for (let index = start; index < end; index += 1) {

			const suggestion = this.suggestions[index]!;

			const selected = index === this.suggestionIndex;

			const marker = selected ? theme.accent("▸ ") : "  ";

			const label = selected ? theme.accent(suggestion.label) : theme.bold(suggestion.label);

			const description = suggestion.description ? theme.dim(`  ${suggestion.description}`) : "";

			rows.push(truncateToWidth(`  ${marker}${label}${description}`, width - 1));

		}

		return rows;

	}

}



// ---------------------------------------------------------------------------

// Keys

// ---------------------------------------------------------------------------



type KeyName =

	| "up"

	| "down"

	| "left"

	| "right"

	| "home"

	| "end"

	| "delete"

	| "shift-tab"

	| "newline"

	| "escape";



const SEQUENCES: Array<[string, KeyName]> = [

	["\x1b[A", "up"],

	["\x1b[B", "down"],

	["\x1b[C", "right"],

	["\x1b[D", "left"],

	["\x1bOA", "up"],

	["\x1bOB", "down"],

	["\x1bOC", "right"],

	["\x1bOD", "left"],

	["\x1b[H", "home"],

	["\x1b[F", "end"],

	["\x1bOH", "home"],

	["\x1bOF", "end"],

	["\x1b[1~", "home"],

	["\x1b[4~", "end"],

	["\x1b[7~", "home"],

	["\x1b[8~", "end"],

	["\x1b[3~", "delete"],

	["\x1b[Z", "shift-tab"],
	["\x1b[13;5u", "newline"],
	["\x1b[13;2u", "newline"],
	["\x1b[27;5;13~", "newline"],
	["\x1b[27;2;13~", "newline"],
	["\x1b\r", "newline"],

	["\x1b", "escape"],

];



function tokenizeEscape(input: string): { key: KeyName | null; length: number } | null {

	if (!input.startsWith("\x1b")) return null;



	// Longest known match wins so "\x1b[Z" is not read as a bare escape.

	let best: { key: KeyName; length: number } | null = null;

	for (const [sequence, key] of SEQUENCES) {

		// The bare-escape entry only applies when nothing longer matches.

		if (sequence.length === 1) continue;

		if (input.startsWith(sequence) && (!best || sequence.length > best.length)) {

			best = { key, length: sequence.length };

		}

	}

	if (best) return best;



	// A bare ESC is the escape key; a terminal sends it on its own.

	if (input.length === 1) return { key: "escape", length: 1 };



	const csi = /^\x1b\[[0-9;?]*[ -/]*[@-~]/.exec(input);

	if (csi) return { key: null, length: csi[0].length };



	const ss3 = /^\x1bO[\x20-\x7e]/.exec(input);

	if (ss3) return { key: null, length: ss3[0].length };



	const osc = /^\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/.exec(input);

	if (osc) return { key: null, length: osc[0].length };



	// Alt+key (ESC followed by one character): consume both and ignore.

	return { key: null, length: Math.min(2, input.length) };

}



function prevIndex(text: string, index: number): number {

	if (index <= 0) return 0;

	const code = text.charCodeAt(index - 1);

	return code >= 0xdc00 && code <= 0xdfff && index >= 2 ? index - 2 : index - 1;

}



function nextIndex(text: string, index: number): number {

	if (index >= text.length) return text.length;

	const code = text.codePointAt(index) ?? 0;

	return index + (code > 0xffff ? 2 : 1);

}



interface Segment {

	text: string;

	/** Inclusive code-unit offset in the logical line. */

	start: number;

	/** Exclusive end offset; a cursor exactly here renders at this line's end. */

	end: number;

}



/**

 * Wrap one logical line into visual segments, tracking code-unit offsets so the

 * cursor can be placed on the right segment without re-measuring the text.

 */

function wrapSegments(text: string, width: number): Segment[] {

	if (text.length === 0) return [{ text: "", start: 0, end: 0 }];



	const segments: Segment[] = [];

	let start = 0;

	let used = 0;



	for (let index = 0; index < text.length; ) {

		const code = text.codePointAt(index) ?? 0;

		const char = String.fromCodePoint(code);

		const cells = visibleWidth(char);

		if (used + cells > width && index > start) {

			segments.push({ text: text.slice(start, index), start, end: index });

			start = index;

			used = 0;

		}

		used += cells;

		index += char.length;

	}

	segments.push({ text: text.slice(start), start, end: text.length });

	return segments;

}



// ---------------------------------------------------------------------------

// Plumbing

// ---------------------------------------------------------------------------



function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

const MODE_LABEL: Record<string, string> = {

	default: "default",

	acceptEdits: "accept-edits",

	review: "review",


	plan: "plan",

	bypass: "bypass",

};



function shortModel(model: string): string {

	const tail = model.includes(":") ? model.slice(model.indexOf(":") + 1) : model;

	return tail.length > 28 ? `${tail.slice(0, 27)}…` : tail;

}



function loadHistory(file: string): string[] {

	try {

		const text = fs.readFileSync(file, "utf8");

		const entries: string[] = [];

		for (const line of text.split("\n")) {

			if (line.length === 0) continue;

			try {

				const parsed: unknown = JSON.parse(line);

				if (typeof parsed === "string") entries.push(parsed);

			} catch {

				entries.push(line);

			}

		}

		return entries.slice(-MAX_HISTORY);

	} catch {

		return [];

	}

}



function saveHistory(file: string, entries: readonly string[]): void {

	try {

		fs.mkdirSync(path.dirname(file), { recursive: true });

		fs.writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");

	} catch {

		// History is a convenience; a read-only home must not break input.

	}

}

