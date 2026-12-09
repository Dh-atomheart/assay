/**
 * The Bash tool: one shell command, streamed output, a hard timeout, an
 * abort path that kills the process tree, bounded capture with a spill file,
 * and a detached background mode for servers and watchers.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, type WriteStream } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { JsonObject, Tool, ToolContext, ToolResult, ToolUpdate } from "../core/types.ts";
import { decodeProcessOutput } from "../util/encoding.ts";
import { detectShell, type Shell } from "../util/shell.ts";
import { ensureDirectory } from "./files.ts";
import {
	formatBytes,
	oneLine,
	optionalBooleanArg,
	optionalPositiveIntArg,
	optionalStringArg,
	requireStringArg,
} from "./text.ts";

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const CAPTURE_BYTES = 200 * 1024;
const UPDATE_INTERVAL_MS = 80;
const SPILL_DIR = join(".assay", "tool-output");

/**
 * Pick the shell binary.
 *
 * `detectShell` is the single source of truth: it finds Git Bash and refuses
 * the WSL launcher. A runtime-supplied absolute path still wins.
 */
function resolveShell(ctx: ToolContext): Shell {
	const override = process.env.ASSAY_SHELL?.trim();
	if (override) return { command: override, args: ["-lc"], label: "bash" };

	const fromContext = ctx.env.shell?.trim();
	if (fromContext !== undefined && fromContext.length > 0 && /[\/]/.test(fromContext) && existsSync(fromContext)) {
		return { command: fromContext, args: ["-lc"], label: "bash" };
	}

	return detectShell();
}

function timeoutArg(args: JsonObject): number {
	const timeout = optionalPositiveIntArg(args, "timeout") ?? DEFAULT_TIMEOUT_MS;
	if (timeout > MAX_TIMEOUT_MS) {
		throw new Error(`timeout must be at most ${MAX_TIMEOUT_MS} milliseconds (10 minutes).`);
	}
	return timeout;
}

function sleep(milliseconds: number): Promise<void> {
	return new Promise((resolveSleep) => setTimeout(resolveSleep, milliseconds));
}

function killProcessTree(child: ChildProcess): void {
	const pid = child.pid;
	if (!pid) return;
	if (process.platform === "win32") {
		try {
			const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
				stdio: "ignore",
				windowsHide: true,
			});
			killer.on("error", () => undefined);
			killer.unref();
		} catch {
			// Fall through to the direct kill below.
		}
		try {
			child.kill();
		} catch {
			// Already gone.
		}
		return;
	}
	try {
		// The child is spawned detached, so its pid is the process group id.
		process.kill(-pid, "SIGKILL");
	} catch {
		try {
			child.kill("SIGKILL");
		} catch {
			// Already gone.
		}
	}
}

interface ExitOutcome {
	code: number | null;
	signal: NodeJS.Signals | null;
}

/**
 * Wait for the shell to exit. A background grandchild can inherit stdout and
 * keep "close" from firing, so after "exit" we give the streams a short grace
 * period and then resolve anyway.
 */
function waitForChild(child: ChildProcess): Promise<ExitOutcome> {
	return new Promise<ExitOutcome>((resolveExit, rejectExit) => {
		let settled = false;
		let grace: NodeJS.Timeout | undefined;

		const cleanup = (): void => {
			child.off("error", onError);
			child.off("exit", onExit);
			child.off("close", onClose);
			if (grace) clearTimeout(grace);
		};
		const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
			if (settled) return;
			settled = true;
			cleanup();
			resolveExit({ code, signal });
		};
		const fail = (error: Error): void => {
			if (settled) return;
			settled = true;
			cleanup();
			rejectExit(error);
		};
		function onError(error: Error): void {
			fail(error);
		}
		function onExit(code: number | null, signal: NodeJS.Signals | null): void {
			grace = setTimeout(() => {
				child.stdout?.destroy();
				child.stderr?.destroy();
				finish(code, signal);
			}, 250);
			grace.unref?.();
		}
		function onClose(code: number | null, signal: NodeJS.Signals | null): void {
			finish(code, signal);
		}

		child.once("error", onError);
		child.once("exit", onExit);
		child.once("close", onClose);
	});
}

interface CollectedOutput {
	text: string;
	bytes: number;
	truncated: boolean;
	spillPath?: string;
}

/**
 * Keep the last 200 KB in memory for the model and stream the full output to
 * a spill file once that budget is exceeded. The spill file is created only
 * when it is needed.
 */
function createCollector(spillDir: string): {
	push: (chunk: Buffer) => void;
	finish: () => Promise<CollectedOutput>;
} {
	let totalBytes = 0;
	let tail = Buffer.alloc(0);
	let buffered: Buffer[] = [];
	let spillStream: WriteStream | undefined;
	let spillPath: string | undefined;
	let spillFailed = false;

	const openSpill = (): void => {
		try {
			mkdirSync(spillDir, { recursive: true });
			spillPath = join(spillDir, `bash-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}.log`);
			spillStream = createWriteStream(spillPath);
			spillStream.on("error", () => {
				spillFailed = true;
			});
			for (const chunk of buffered) spillStream.write(chunk);
			buffered = [];
		} catch {
			spillFailed = true;
			buffered = [];
		}
	};

	return {
		push(chunk) {
			totalBytes += chunk.length;
			const combined = Buffer.concat([tail, chunk]);
			tail = combined.length > CAPTURE_BYTES ? combined.subarray(combined.length - CAPTURE_BYTES) : combined;

			if (spillStream) {
				spillStream.write(chunk);
				return;
			}
			if (spillFailed) return;
			buffered.push(chunk);
			if (totalBytes > CAPTURE_BYTES) openSpill();
		},
		async finish() {
			if (spillStream) {
				const stream = spillStream;
				// `close` also fires after an error, so a failed disk write
				// cannot leave the tool waiting forever.
				await new Promise<void>((resolveEnd) => {
					stream.once("close", () => resolveEnd());
					stream.end(() => resolveEnd());
				});
			}
			// A UTF-8 sequence cut by the capture window should not become a replacement char.
			let start = 0;
			while (start < tail.length && (tail[start]! & 0xc0) === 0x80) start += 1;
			return {
				text: decodeProcessOutput(tail.subarray(start)),
				bytes: totalBytes,
				truncated: totalBytes > CAPTURE_BYTES,
				spillPath: spillFailed ? undefined : spillPath,
			};
		},
	};
}

async function startBackground(
	ctx: ToolContext,
	shell: Shell,
	command: string,
	description: string | undefined,
): Promise<ToolResult> {
	if (shell.label !== "bash") {
		return {
			content: [
				{
					type: "text",
					text: "Background commands need a POSIX shell. Set ASSAY_SHELL to a bash binary, or run the command in the foreground.",
				},
			],
			isError: true,
			details: { exitCode: 126, timedOut: false, durationMs: 0, command },
		};
	}
	const directory = join(ctx.cwd, SPILL_DIR);
	await ensureDirectory(directory);
	const logPath = join(directory, `bash-bg-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}.log`);

	// The shell owns the redirection instead of inheriting a file descriptor:
	// raw fd stdio is not reliably inherited by Git Bash on Windows, and pipes
	// would keep the parent's event loop alive for as long as the process runs.
	// Positional arguments avoid having to quote the command into a script.
	// The redirection target uses forward slashes because Git Bash resolves
	// them reliably on every Windows install.
	const wrapper = 'exec "${BASH:-bash}" -c "$1" >> "$2" 2>&1';
	const shellLogPath = logPath.split("\\").join("/");
	const child = spawn(shell.command, [...shell.args, wrapper, "assay-background", command, shellLogPath], {
		cwd: ctx.cwd,
		env: process.env,
		detached: true,
		stdio: "ignore",
		windowsHide: true,
	});

	let spawnError: Error | undefined;
	child.on("error", (error) => {
		spawnError = error;
	});
	await new Promise<void>((resolveTick) => setTimeout(resolveTick, 10));
	if (spawnError || !child.pid) {
		throw new Error(`Failed to start background command: ${spawnError?.message ?? "no process id was assigned"}`);
	}

	child.unref();
	const pid = child.pid;
	const details: JsonObject = { background: true, pid, logPath, command };
	if (description) details.description = description;
	return {
		content: [
			{
				type: "text",
				text: `Started background command (PID ${pid}).\nOutput is appended to ${logPath}`,
			},
		],
		details,
	};
}

function summarizeBash(args: JsonObject): string {
	const description = typeof args.description === "string" ? args.description : undefined;
	const command = typeof args.command === "string" ? args.command : "";
	return `Bash(${oneLine(description ?? command, 100)})`;
}

export const bashTool: Tool = {
	name: "Bash",
	label: "Bash",
	description:
		"Run a shell command with `bash -lc` in the working directory. Use it for builds, tests, git, and commands that touch many files.\n\n" +
		"- timeout is in milliseconds (default 120000, maximum 600000). On expiry the whole process tree is killed.\n" +
		"- stdout and stderr are captured together. The tail (up to 200 KB) is returned; larger output is spilled to .assay/tool-output/ and the path is reported.\n" +
		"- run_in_background: true starts a detached process and returns its PID and log path immediately. Use it for servers and watchers.\n" +
		"- A non-zero exit code is an error, with the command's output attached.\n" +
		"- Prefer Read, Grep, and Glob for inspecting files; do not use cat, grep, or find for simple lookups.",
	parameters: {
		type: "object",
		properties: {
			command: { type: "string", description: "Shell command to run." },
			timeout: { type: "number", description: "Timeout in milliseconds. Default 120000, maximum 600000." },
			description: { type: "string", description: "Short description of what the command does, shown in the UI." },
			run_in_background: { type: "boolean", description: "Start detached and return immediately. Default: false." },
		},
		required: ["command"],
		additionalProperties: false,
	},
	readOnly: false,
	concurrency: "exclusive",
	snippet: "Run a shell command",
	guidelines: [
		"Use a timeout for anything that could hang, and run long-lived processes with run_in_background.",
		"Never use interactive commands; this shell has no stdin.",
	],
	render: "bash",
	validate(args) {
		const command = requireStringArg(args, "command");
		const timeout = timeoutArg(args);
		const description = optionalStringArg(args, "description");
		const background = optionalBooleanArg(args, "run_in_background") ?? false;
		const normalized: JsonObject = { command, timeout };
		if (description !== undefined) normalized.description = description;
		if (background) normalized.run_in_background = true;
		return normalized;
	},
	summarize(args) {
		return summarizeBash(args);
	},
	async *execute(args: JsonObject, ctx: ToolContext): AsyncGenerator<ToolUpdate, ToolResult> {
		const command = requireStringArg(args, "command");
		const timeout = timeoutArg(args);
		const description = optionalStringArg(args, "description");
		const runInBackground = optionalBooleanArg(args, "run_in_background") ?? false;
		const shell = resolveShell(ctx);

		if (ctx.signal.aborted) {
			return {
				content: [{ type: "text", text: "[Command aborted before it started.]" }],
				isError: true,
				details: { aborted: true, timedOut: false, exitCode: 130, durationMs: 0, command },
			};
		}

		if (runInBackground) return startBackground(ctx, shell, command, description);

		const started = Date.now();
		const collector = createCollector(join(ctx.cwd, SPILL_DIR));
		const decoder = new StringDecoder("utf8");
		let pending = "";
		let timedOut = false;
		let aborted = false;
		let spawnError: Error | undefined;

		const child = spawn(shell.command, [...shell.args, command], {
			cwd: ctx.cwd,
			env: process.env,
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
			detached: process.platform !== "win32",
		});

		const onData = (chunk: Buffer): void => {
			collector.push(chunk);
			pending += decoder.write(chunk);
		};
		child.stdout?.on("data", onData);
		child.stderr?.on("data", onData);

		let processDone = false;
		const wait = waitForChild(child).then(
			(outcome) => {
				processDone = true;
				return outcome;
			},
			(error: Error) => {
				processDone = true;
				spawnError = error;
				return { code: null, signal: null } satisfies ExitOutcome;
			},
		);

		const onAbort = (): void => {
			if (processDone) return;
			aborted = true;
			killProcessTree(child);
		};
		ctx.signal.addEventListener("abort", onAbort, { once: true });

		const timer = setTimeout(() => {
			if (processDone) return;
			timedOut = true;
			killProcessTree(child);
		}, timeout);

		let lastEmit = Date.now();
		try {
			while (!processDone) {
				// With nothing buffered there is no reason to wake early: ride
				// the full interval until output arrives or the child exits.
				const waitFor =
					pending.length > 0 ? Math.max(0, UPDATE_INTERVAL_MS - (Date.now() - lastEmit)) : UPDATE_INTERVAL_MS;
				await Promise.race([sleep(waitFor), wait.then(() => undefined)]);
				if (pending.length > 0) {
					const chunk = pending;
					pending = "";
					lastEmit = Date.now();
					yield { content: [{ type: "text", text: chunk }] };
				}
			}

			pending += decoder.end();
			if (pending.length > 0) yield { content: [{ type: "text", text: pending }] };
		} finally {
			clearTimeout(timer);
			ctx.signal.removeEventListener("abort", onAbort);
		}

		const outcome = await wait;
		clearTimeout(timer);
		ctx.signal.removeEventListener("abort", onAbort);
		const collected = await collector.finish();
		const durationMs = Date.now() - started;

		const exitCode = spawnError ? 127 : (outcome.code ?? (timedOut ? 124 : aborted ? 130 : 1));
		const isError = Boolean(spawnError) || timedOut || aborted || exitCode !== 0;

		let footer: string;
		if (spawnError) {
			footer = `[Failed to start shell "${shell}": ${spawnError.message}]`;
		} else if (timedOut) {
			footer = `[Command timed out after ${timeout}ms and was killed. exit code: ${exitCode}]`;
		} else if (aborted) {
			footer = `[Command aborted after ${durationMs}ms.]`;
		} else {
			footer = `[exit code: ${exitCode}, duration: ${durationMs}ms]`;
		}

		const sections: string[] = [];
		const body = collected.text.replace(/\s+$/, "");
		if (body !== "") sections.push(body);
		if (collected.truncated) {
			sections.push(
				`[Output truncated to the last ${formatBytes(CAPTURE_BYTES)} of ${formatBytes(collected.bytes)}` +
					(collected.spillPath ? `; full output: ${collected.spillPath}` : "") +
					"]",
			);
		}
		sections.push(footer);

		const details: JsonObject = {
			command,
			exitCode,
			durationMs,
			timedOut,
			aborted,
			truncated: collected.truncated,
			shell: shell.command,
			background: false,
		};
		if (collected.spillPath) details.spillPath = collected.spillPath;
		if (spawnError) details.error = spawnError.message;

		return {
			content: [{ type: "text", text: sections.join("\n\n") }],
			isError,
			details,
		};
	},
};
