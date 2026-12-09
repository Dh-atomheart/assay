/**
 * Shell hooks at lifecycle edges.
 *
 * Contract:
 *   - JSON payload on stdin.
 *   - exit 0 + JSON on stdout may return `{decision, reason, replacement, context}`.
 *   - exit 2 blocks; stderr is the reason.
 *   - any other non-zero exit is a warning; the run continues.
 *
 * Two invariants matter more than features:
 *   1. A hook never hangs the run. Every child is killed on timeout.
 *   2. A hook never throws out of run(). A broken hook must not become a broken
 *      agent, so spawn errors, bad JSON, and interpreter failures all become
 *      context warnings.
 */

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import type { HookEvent, HookOutcome, HookPayload, HookRunner } from "../core/types.ts";

export interface HookConfig {
	matcher?: string;
	command: string;
	timeoutMs?: number;
}

export type HooksConfig = Partial<Record<HookEvent, HookConfig[]>>;

export interface HookRunnerOptions {
	hooks: HooksConfig;
	cwd: string;
	sessionId: string;
	env?: Record<string, string>;
	defaultTimeoutMs?: number;
	/** Project trust gate. Untrusted projects do not run hooks. Defaults to true. */
	trusted?: boolean;
}

export const HOOK_EVENTS: HookEvent[] = [
	"SessionStart",
	"UserPromptSubmit",
	"PreToolUse",
	"PostToolUse",
	"PostToolUseFailure",
	"PreCompact",
	"Stop",
	"SubagentStop",
	"Notification",
];

const TOOL_EVENTS = new Set<HookEvent>(["PreToolUse", "PostToolUse", "PostToolUseFailure"]);
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_CAPTURE_BYTES = 256 * 1024;
const UNTRUSTED_WARNING =
	"Project is not trusted; hooks were skipped. Run \"assay trust\" to enable project hooks.";

export function createHookRunner(options: HookRunnerOptions): HookRunner {
	const trusted = options.trusted !== false;
	const defaultTimeoutMs = normalizeTimeout(options.defaultTimeoutMs, DEFAULT_TIMEOUT_MS);

	return {
		has(event: HookEvent): boolean {
			if (!trusted) return false;
			try {
				const configured = options.hooks[event];
				return Array.isArray(configured) && configured.length > 0;
			} catch {
				return false;
			}
		},

		async run(payload: HookPayload): Promise<HookOutcome> {
			if (!trusted) return { context: UNTRUSTED_WARNING };

			// The runner's cwd/session are defaults for hosts that build a
			// payload without repeating them.
			const effective: HookPayload = {
				event: payload.event,
				sessionId: payload.sessionId || options.sessionId,
				cwd: payload.cwd || options.cwd,
				data: payload.data,
			};

			try {
				const configured = options.hooks[effective.event];
				if (!Array.isArray(configured) || configured.length === 0) return {};

				const toolName = toolNameOf(effective);
				const contexts: string[] = [];
				let replacement: string | undefined;

				for (const hook of configured) {
					if (!isHookConfig(hook)) {
						contexts.push(
							`Hook warning (${effective.event}): malformed hook entry was skipped.`,
						);
						continue;
					}
					if (TOOL_EVENTS.has(effective.event) && !matcherMatches(hook.matcher, toolName)) {
						continue;
					}

					const outcome = await runHook(hook, effective, options, defaultTimeoutMs);
					if (outcome.context !== undefined && outcome.context.length > 0) {
						contexts.push(outcome.context);
					}
					if (outcome.replacement !== undefined) replacement = outcome.replacement;

					if (outcome.block === true) {
						return mergeOutcome(
							true,
							outcome.reason ?? `Blocked by ${effective.event} hook.`,
							replacement,
							contexts,
						);
					}
				}

				return mergeOutcome(false, undefined, replacement, contexts);
			} catch (error) {
				// The contract is absolute: a broken hook is a warning, never an
				// exception that unwinds the agent loop.
				return warning(effective.event, `runner failed: ${messageOf(error)}; continuing.`);
			}
		},
	};
}

function mergeOutcome(
	block: boolean,
	reason: string | undefined,
	replacement: string | undefined,
	contexts: string[],
): HookOutcome {
	const outcome: HookOutcome = {};
	if (block) {
		outcome.block = true;
		if (reason !== undefined) outcome.reason = reason;
	}
	if (replacement !== undefined) outcome.replacement = replacement;
	if (contexts.length > 0) outcome.context = contexts.join("\n");
	return outcome;
}

async function runHook(
	hook: HookConfig,
	payload: HookPayload,
	options: HookRunnerOptions,
	defaultTimeoutMs: number,
): Promise<HookOutcome> {
	const timeoutMs = normalizeTimeout(hook.timeoutMs, defaultTimeoutMs);
	const env: NodeJS.ProcessEnv = {
		...process.env,
		...options.env,
		ASSAY_HOOK_EVENT: payload.event,
		ASSAY_SESSION_ID: payload.sessionId,
		ASSAY_CWD: payload.cwd,
	};
	const input = JSON.stringify({
		hook_event_name: payload.event,
		session_id: payload.sessionId,
		cwd: payload.cwd,
		...payload.data,
	});

	return await new Promise<HookOutcome>((resolve) => {
		let settled = false;
		let timer: NodeJS.Timeout | undefined;
		let stdout = "";
		let stderr = "";

		const finish = (outcome: HookOutcome): void => {
			if (settled) return;
			settled = true;
			if (timer !== undefined) clearTimeout(timer);
			resolve(outcome);
		};

		let child: ChildProcess;
		try {
			child = spawn(hook.command, {
				cwd: options.cwd,
				env,
				shell: shellPath(),
				stdio: ["pipe", "pipe", "pipe"],
				windowsHide: true,
				detached: process.platform !== "win32",
			});
		} catch (error) {
			finish(warning(payload.event, `could not start: ${messageOf(error)}`));
			return;
		}

		child.stdout?.on("data", (chunk: Buffer | string) => {
			stdout = append(stdout, String(chunk));
		});
		child.stderr?.on("data", (chunk: Buffer | string) => {
			stderr = append(stderr, String(chunk));
		});
		child.stdin?.on("error", () => {
			// A hook that closes stdin early is not an error worth surfacing.
		});
		child.stdin?.end(input);

		child.on("error", (error) => {
			finish(warning(payload.event, `could not start: ${messageOf(error)}`));
		});

		child.on("close", (code, signal) => {
			if (settled) return;
			finish(interpret(payload.event, code, signal, stdout, stderr));
		});

		timer = setTimeout(() => {
			killTree(child);
			finish(
				warning(
					payload.event,
					`timed out after ${timeoutMs}ms and was killed.${stderr.length > 0 ? ` stderr: ${stderr.trim()}` : ""}`,
				),
			);
		}, timeoutMs);
	});
}

function interpret(
	event: HookEvent,
	code: number | null,
	signal: NodeJS.Signals | null,
	stdout: string,
	stderr: string,
): HookOutcome {
	if (code === 2) {
		const reason = stderr.trim() || stdout.trim() || `Blocked by ${event} hook.`;
		return { block: true, reason };
	}

	if (code !== 0) {
		const detail = stderr.trim() || stdout.trim();
		const status = code === null ? `signal ${signal ?? "unknown"}` : `exit code ${code}`;
		return warning(event, `failed with ${status}; continuing.${detail.length > 0 ? ` ${detail}` : ""}`);
	}

	const text = stdout.trim();
	if (text.length === 0) return {};

	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		// Plain stdout is treated as context; that is what UserPromptSubmit and
		// SessionStart hooks usually emit.
		return { context: text };
	}

	if (!isRecord(parsed)) {
		return typeof parsed === "string" ? { context: parsed } : {};
	}

	const rawDecision = parsed["decision"];
	const reason = optionalString(parsed["reason"]);
	const replacement = optionalString(parsed["replacement"]);
	const context = optionalString(parsed["context"]);

	if (typeof rawDecision === "string") {
		const decision = rawDecision.toLowerCase();
		if (decision === "block" || decision === "deny" || decision === "blocked") {
			const outcome: HookOutcome = {
				block: true,
				reason: reason ?? `Blocked by ${event} hook.`,
			};
			if (replacement !== undefined) outcome.replacement = replacement;
			if (context !== undefined) outcome.context = context;
			return outcome;
		}
		if (decision === "approve" || decision === "allow" || decision === "continue") {
			const outcome: HookOutcome = {};
			if (replacement !== undefined) outcome.replacement = replacement;
			if (context !== undefined) outcome.context = context;
			return outcome;
		}
		return warning(event, `returned unknown decision "${rawDecision}"; ignored.`);
	}

	const outcome: HookOutcome = {};
	if (replacement !== undefined) outcome.replacement = replacement;
	if (context !== undefined) outcome.context = context;
	return outcome;
}

function matcherMatches(matcher: string | undefined, toolName: string | undefined): boolean {
	if (matcher === undefined || matcher.trim().length === 0 || matcher.trim() === "*") {
		return true;
	}
	if (toolName === undefined) return false;
	for (const part of matcher.split("|")) {
		const pattern = part.trim();
		if (pattern.length === 0) continue;
		try {
			if (new RegExp(pattern).test(toolName)) return true;
		} catch {
			// A malformed matcher falls back to a literal comparison rather than
			// throwing; hooks are configuration, not code we control.
			if (pattern === toolName) return true;
		}
	}
	return false;
}

function toolNameOf(payload: HookPayload): string | undefined {
	const value = payload.data["tool_name"];
	return typeof value === "string" ? value : undefined;
}

function warning(event: HookEvent, message: string): HookOutcome {
	return { context: `Hook warning (${event}): ${message}` };
}

function append(current: string, chunk: string): string {
	if (current.length >= MAX_CAPTURE_BYTES) return current;
	return current + chunk.slice(0, MAX_CAPTURE_BYTES - current.length);
}

function normalizeTimeout(value: number | undefined, fallback: number): number {
	if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback;
	return Math.floor(value);
}

function shellPath(): string {
	if (process.platform === "win32") return process.env.COMSPEC ?? "cmd.exe";
	return process.env.SHELL ?? "/bin/sh";
}

function killTree(child: ChildProcess): void {
	const pid = child.pid;
	if (pid === undefined) return;
	if (process.platform === "win32") {
		try {
			spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
				stdio: "ignore",
				windowsHide: true,
			});
		} catch {
			try {
				child.kill("SIGKILL");
			} catch {
				// Already gone.
			}
		}
		return;
	}
	try {
		// detach:true makes the child a process-group leader, so the negative pid
		// kills the shell and anything it spawned.
		process.kill(-pid, "SIGKILL");
	} catch {
		try {
			child.kill("SIGKILL");
		} catch {
			// Already gone.
		}
	}
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Config can arrive from JSON that has not been through the settings
 * sanitizer (tests, embedders). Validate at the boundary so one bad entry
 * cannot abort the whole hook chain.
 */
function isHookConfig(value: unknown): value is HookConfig {
	if (!isRecord(value)) return false;
	if (typeof value["command"] !== "string" || value["command"].trim().length === 0) return false;
	if (value["matcher"] !== undefined && typeof value["matcher"] !== "string") return false;
	return value["timeoutMs"] === undefined || typeof value["timeoutMs"] === "number";
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
