/**
 * A one-line spinner.
 *
 * It owns exactly one terminal row: every frame rewrites that row with
 * `\r` + erase-line, so the cursor is never left mid-line. When output is
 * not a TTY it stays completely silent — a pipe should contain text, not
 * animation.
 */

export interface SpinnerOptions {
	text?: string;
	stream?: NodeJS.WriteStream;
	intervalMs?: number;
	enabled?: boolean;
}

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export class Spinner {
	private stream: NodeJS.WriteStream;
	private intervalMs: number;
	private enabledFlag: boolean;
	private text: string;
	private frameIndex = 0;
	private timer: NodeJS.Timeout | null = null;
	private active = false;

	constructor(opts: SpinnerOptions = {}) {
		this.stream = opts.stream ?? process.stdout;
		this.text = opts.text ?? "Working";
		const interval = opts.intervalMs ?? 80;
		this.intervalMs = interval >= 16 ? interval : 80;
		this.enabledFlag = opts.enabled ?? Boolean(this.stream.isTTY);
	}

	start(text?: string): void {
		if (text !== undefined) this.text = text;
		if (!this.enabledFlag || this.active) return;
		this.active = true;
		this.frameIndex = 0;
		this.render();
		this.timer = setInterval(() => {
			this.frameIndex = (this.frameIndex + 1) % FRAMES.length;
			this.render();
		}, this.intervalMs);
		this.timer.unref?.();
	}

	update(text: string): void {
		this.text = text;
		if (this.active) this.render();
	}

	stop(finalText?: string): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
		const wasActive = this.active;
		this.active = false;

		if (this.enabledFlag) {
			if (wasActive) this.clearLine();
			if (finalText !== undefined) this.write(`${finalText}\n`);
			return;
		}

		// Not a TTY: never animate, but a final line is still information.
		if (finalText !== undefined) this.write(`${finalText}\n`);
	}

	private render(): void {
		if (!this.enabledFlag || this.stream.destroyed) return;
		const frame = FRAMES[this.frameIndex] ?? FRAMES[0] ?? "*";
		this.write(`\r\x1b[2K${frame} ${this.text}`);
	}

	private clearLine(): void {
		if (this.stream.destroyed) return;
		this.write("\r\x1b[2K");
	}

	private write(chunk: string): void {
		if (this.stream.destroyed) return;
		this.stream.write(chunk);
	}
}
