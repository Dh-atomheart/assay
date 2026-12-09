/**
 * Interactive mode.
 *
 * The prompt owns the bottom of the screen and stays alive for the whole
 * session. A run does not take the terminal away from the user: Enter while
 * busy queues a steering message, Esc interrupts, the status line keeps
 * ticking. That is the difference between a chat box and a workspace.
 */

import os from "node:os";
import path from "node:path";
import process from "node:process";
import { AssayRuntime } from "../runtime.ts";
import type { AgentEvent, AskRequest, PermissionMode, PermissionRequest } from "../core/types.ts";
import { applyEvent, type Activity } from "../ui/activity.ts";
import { renderTranscript } from "../ui/transcript.ts";
import { renderApprovalDetail } from "../ui/approval.ts";
import type { ToolDisplay } from "../ui/renderer.ts";
import { colorDepth, createRenderer, createTheme, formatElapsed, formatRate, formatTokens, Screen, PromptBox, themeEnvironment } from "../ui/index.ts";
import { setWindowTitle } from "../ui/title.ts";
import { isRealtimeCommand, isSlashCommand } from "./command-policy.ts";
import type { CommandHint, PromptChrome, Theme } from "../ui/index.ts";
import { loadSettings, removeCredential, setCredential } from "../config/index.ts";
import { SessionStore } from "../session/index.ts";
import { ensureMemoryFile, loadProjectMemory, appendToMemory } from "../memory/index.ts";
import { discoverSkills } from "../skills/index.ts";
import { loadAgentDefinitions } from "../subagents/index.ts";
import { findDefinition, listModels, providerStatus } from "../provider/index.ts";
import { cacheStats } from "../provider/cost.ts";
import type { AssaySettings } from "../config/index.ts";
import type { CliArgs } from "./args.ts";
import { resolveSessionTarget } from "./session-target.ts";

const MODES: PermissionMode[] = ["default", "acceptEdits", "review", "auto", "plan", "bypass"];

export const COMMANDS: CommandHint[] = [
	{ name: "help", description: "commands and keys" },
	{ name: "plan", description: "read-only plan mode" },
	{ name: "mode", description: "default · acceptEdits · review · auto · plan · bypass" },
	{ name: "provider", description: "pick a provider and model, or store a key" },
	{ name: "model", description: "show or switch model" },
	{ name: "compact", description: "fold the transcript into a summary" },
	{ name: "cost", description: "tokens, context usage, spend" },
	{ name: "status", description: "session, model, mode, context" },
	{ name: "memory", description: "show or append project memory" },
	{ name: "init", description: "create .assay/ASSAY.md" },
	{ name: "skills", description: "installed skills" },
	{ name: "agents", description: "available subagents" },
	{ name: "todos", description: "current todo list" },
	{ name: "sessions", description: "recent sessions" },
	{ name: "resume", description: "resume a session" },
	{ name: "queue", description: "pending steering messages · /queue clear" },
	{ name: "later", description: "hold a message until the current task finishes" },
	{ name: "details", description: "tool detail: full · summary · turn" },
	{ name: "color", description: "terminal colour diagnostics" },
	{ name: "goal", description: "objective that auto-continues · pause|resume|done|clear" },
	{ name: "new", description: "start a new session" },
	{ name: "clear", description: "alias for /new" },
	{ name: "exit", description: "leave assay" },
];

export async function runRepl(args: CliArgs): Promise<number> {
	const settings = loadSettings(args.cwd);

	// Launching and quitting must not leave an empty session file behind.
	SessionStore.pruneEmpty(args.cwd);
	// `ui.color` is an explicit answer to "do you want colour?": it beats a
	// host that sets NO_COLOR=1 for its own captured logs.
	const colorMode = settings.settings.ui?.color ?? "auto";
	const theme = createTheme(settings.settings.ui?.theme, themeEnvironment(colorMode));
	let toolDisplay: ToolDisplay = settings.settings.ui?.toolDisplay ?? "full";

	const screen = new Screen();
	const renderer = createRenderer({
		theme,
		sink: screen,
		width: screen.width,
		showThinking: settings.settings.ui?.showThinking === true,
		showCost: settings.settings.ui?.showCost !== false,
		toolDisplay,
	});

	let busy = false;
	let activity: Activity = { label: "Thinking" };
	/** Context usage shown at the bottom right; refreshed when the transcript moves. */
	let contextUsage: { ratio: number; window: number } | undefined;
	let contextKey = "";
	let todoProgress: { done: number; total: number } | undefined;
	let runChars = 0;
	let interrupted = false;
	/** Text deltas in the last few seconds, for a live token rate. */
	let streamSamples: Array<{ at: number; chars: number }> = [];
	const refreshContext = (): void => {
		if (!runtime) return;
		try {
			const info = runtime.contextInfo();
			contextUsage = { ratio: info.ratio, window: info.window };
		} catch {
			// A failed estimate must never take the prompt down.
		}
	};
	/** Command output streams fast; the status line only needs a few updates. */
	let lastLiveUpdate = 0;
	let runStartedAt = 0;
	let turn = 0;

	let runtime: AssayRuntime;
	let prompt!: PromptBox;
	let exiting = false;
	let finish: (code: number) => void = () => {};

	const chrome = (): PromptChrome => {
		const model = runtime.getModel();
		// A model or mode switch changes both the window and the system prompt.
		const key = `${runtime.getMode()}|${model.provider}:${model.id}`;
		if (key !== contextKey) {
			contextKey = key;
			refreshContext();
		}
		const elapsed = busy ? Math.max(1, Math.round((Date.now() - runStartedAt) / 1000)) : 0;
		const detailParts: string[] = [];
		if (busy && activity.detail) detailParts.push(activity.detail);
		if (busy) detailParts.push(formatElapsed(elapsed));
		if (busy) {
			const now = Date.now();
			const recent = streamSamples.filter((sample) => now - sample.at <= 5_000);
			if (recent.length > 0) {
				const chars = recent.reduce((sum, sample) => sum + sample.chars, 0);
				const span = Math.max(1, Math.min(5, (now - recent[0]!.at) / 1000 + 1));
				const rate = formatRate(chars, span);
				if (rate !== undefined) detailParts.push(rate);
			}
		}
		if (busy && turn > 0) detailParts.push(`turn ${turn}`);
		if (todoProgress !== undefined && todoProgress.total > 0) {
			detailParts.push(`${todoProgress.done}/${todoProgress.total} tasks`);
		}
		if (busy) {
			const queued = runtime.steeringMessages().length;
			if (queued > 0) detailParts.push(`${queued} queued`);
			const later = runtime.followUpMessages().length;
			if (later > 0) detailParts.push(`${later} later`);
		}
		const joined = detailParts.join(" · ");
		const detail = joined.length > 52 ? `${joined.slice(0, 51)}…` : joined;
		return {
			mode: runtime.getMode(),
			model: `${model.provider}:${model.id}`,
			label: path.basename(args.cwd) || args.cwd,
			status: busy ? { label: activity.label, detail: detail || undefined } : null,
			context: contextUsage,
			queued: runtime.queuedMessages().map((item) => ({ text: item.text, priority: item.priority })),
		};
	};

	const onEvent = (event: AgentEvent): void => {
		if (event.type === "turn_start") turn = event.turn;
		if (event.type === "message_update" && event.delta.type === "text_delta") {
			runChars += event.delta.text.length;
			const now = Date.now();
			streamSamples.push({ at: now, chars: event.delta.text.length });
			streamSamples = streamSamples.filter((sample) => now - sample.at <= 5_000);
		}
		activity = applyEvent(activity, event);
		if (event.type === "tool_end" && event.name === "TodoWrite") {
			const details = event.result.details;
			if (details !== undefined && details !== null && typeof details === "object" && !Array.isArray(details)) {
				const todos = (details as Record<string, unknown>)["todos"];
				if (Array.isArray(todos)) {
					todoProgress = {
						done: todos.filter(
							(item) => typeof item === "object" && item !== null && (item as { status?: unknown }).status === "completed",
						).length,
						total: todos.length,
					};
				}
			}
		}
		if (
			event.type === "message_end" ||
			event.type === "tool_end" ||
			event.type === "compaction_end" ||
			event.type === "agent_start" ||
			event.type === "agent_end"
		) {
			refreshContext();
		}
	};

	const ask = async (request: PermissionRequest): Promise<boolean> => {
		// The full command goes into the transcript; the frame stays one line.
		renderApprovalDetail(screen, request, theme, { width: screen.width - 2 });
		if (request.note) screen.writeLine(`  ${theme.dim(request.note)}`);
		const answer = await prompt.ask(`Allow ${request.tool}?  [y]es / [N]o`, ["y", "n"]);
		return (answer ?? "").trim().toLowerCase().startsWith("y");
	};

	const askQuestion = async (request: AskRequest): Promise<string> => {
		const answer = await prompt.ask(request.question, request.options);
		return answer ?? "";
	};

	const build = async (session?: SessionStore): Promise<AssayRuntime> =>
		AssayRuntime.create({
			cwd: args.cwd,
			renderer,
			ask,
			askQuestion,
			settings: settings.settings,
			modelSpec: args.model,
			mode: args.mode ?? settings.settings.permissions?.mode ?? "default",
			session,
			maxTurns: args.maxTurns,
			allowSubagents: true,
			onEvent,
		});

	const restored = resolveSessionTarget(args);
	runtime = await build(restored);
	refreshContext();
	setWindowTitle(runtime.session.title());
	{
		const restoredTodos = runtime.todosSnapshot();
		if (restoredTodos.length > 0) {
			todoProgress = {
				done: restoredTodos.filter((todo) => todo.status === "completed").length,
				total: restoredTodos.length,
			};
		}
	}

	prompt = new PromptBox({
		screen,
		theme,
		commands: COMMANDS,
		cwd: args.cwd,
		chrome,
		handlers: {
			submit: (text) => {
				if (text.startsWith("/")) void runCommand(text);
				else void runPrompt(text);
			},
			steer: (text) => {
				// Safe controls run immediately; any other slash command is
				// refused instead of being sent to the model as literal text.
				if (isRealtimeCommand(text)) {
					void runCommand(text);
					return;
				}
				if (isSlashCommand(text)) {
					renderer.warn("command not available while running — esc to interrupt first");
					return;
				}
				runtime.queueSteering(text);
				renderer.info(`queued · ${text}`);
				prompt.refresh();
			},
			followUp: (text) => {
				if (isRealtimeCommand(text)) {
					void runCommand(text);
					return;
				}
				if (isSlashCommand(text)) {
					renderer.warn("command not available while running — esc to interrupt first");
					return;
				}
				if (!busy) {
					void runPrompt(text);
					return;
				}
				runtime.queueFollowUp(text);
				renderer.info(`held for after this task · ${text}`);
				prompt.refresh();
			},
			interrupt: () => {
				interrupted = true;
				runtime.pauseGoal();
				runtime.abort();
				renderer.warn("interrupted");
			},
			cycleMode: () => {
				const next = MODES[(MODES.indexOf(runtime.getMode()) + 1) % MODES.length]!;
				runtime.setMode(next);
				prompt.refresh();
			},
			exit: () => {
				if (exiting) return;
				exiting = true;
				setWindowTitle(undefined);
				prompt.stop();
				screen.stop();
				finish(0);
			},
		},
	});

	printBanner(screen, runtime, args.cwd, theme);
	if (restored !== undefined) {
		printSessionHistory(screen, restored, theme, { showThinking: settings.settings.ui?.showThinking === true });
	}
	prompt.start();

	async function executePrompt(
		text: string,
		opts: { echo?: boolean; goalRound?: boolean } = {},
	): Promise<{ error?: string } | undefined> {
		if (opts.echo !== false) renderer.userMessage(text);
		// Show the new title immediately; the session's own title wins once set.
		setWindowTitle(runtime.session.title() ?? text);
		runChars = 0;
		streamSamples = [];
		busy = true;
		turn = 0;
		activity = { label: "Thinking" };
		runStartedAt = Date.now();
		prompt.refresh();
		try {
			return await runtime.submit(text, opts.goalRound ? { source: "goal" } : {});
		} catch (error) {
			renderer.error(error instanceof Error ? error.message : String(error));
			return { error: error instanceof Error ? error.message : String(error) };
		} finally {
			busy = false;
			prompt.refresh();
			setWindowTitle(runtime.session.title());
		}
	}

	let drivingGoal = false;

	/** Run automatic goal rounds until complete, blocked, paused, or capped. */
	async function driveGoal(): Promise<void> {
		if (drivingGoal) return;
		drivingGoal = true;
		try {
			while (!exiting) {
				const round = runtime.nextGoalRound();
				if (round === undefined) break;
				renderer.info(`goal round ${round.round}/${round.max}`);
				const result = await executePrompt(round.prompt, { echo: false, goalRound: true });
				if (result?.error !== undefined) {
					runtime.pauseGoal();
					break;
				}
			}
		} finally {
			drivingGoal = false;
		}
		await drainFollowUps();
	}

	let drainingFollowUps = false;

	/** Run messages held for after the task, one task at a time. */
	async function drainFollowUps(): Promise<void> {
		if (drainingFollowUps || interrupted || exiting) return;
		drainingFollowUps = true;
		try {
			while (!interrupted && !exiting) {
				const item = runtime.takeNextFollowUp();
				if (item === undefined) break;
				renderer.info(`running held task · ${item.text}`);
				const result = await executePrompt(item.text, { echo: true });
				if (result?.error !== undefined) break;
			}
		} finally {
			drainingFollowUps = false;
		}
	}

	async function runPrompt(text: string): Promise<void> {
		// A human message takes the wheel: automatic rounds stay parked until
		// an explicit `/goal resume`.
		interrupted = false;
		runtime.disarmGoal();
		await executePrompt(text);
		void runtime.ensureSessionTitle().then((title) => {
			if (title === undefined) return;
			setWindowTitle(title);
			prompt.refresh();
		});
		await driveGoal();
	}

	const say = (line = "") => screen.writeLine(line);
	const indent = (line: string) => say(`  ${line}`);

	/** Assign the session model, reporting failures without leaving the TUI. */
	function switchModel(spec: string): void {
		try {
			const model = runtime.setModel(spec);
			indent(`${theme.green("model")} ${model.provider}:${model.id}  ${theme.dim("(this session)")}`);
			indent(theme.dim("persist with: assay config set model " + `${model.provider}:${model.id}`));
			prompt.refresh();
		} catch (error) {
			renderer.error(error instanceof Error ? error.message : String(error));
		}
	}

	async function pickProvider(): Promise<void> {
		const statuses = providerStatus();
		const choice = await prompt.select(
			"provider",
			statuses.map((status) => ({
				label: status.id,
				description: `${status.label} · ${status.configured ? "key ok" : `no key (${status.missingKey ?? "?"})`} · ${status.models} models`,
				value: status.id,
			})),
		);
		if (!choice) return;
		await pickModel(choice);
	}

	async function pickModel(providerId: string): Promise<void> {
		const models = listModels(providerId, { all: true });
		if (models.length === 0) {
			renderer.warn(`${providerId} has no models in the catalog · use /model ${providerId}:<model>`);
			return;
		}
		const choice = await prompt.select(
			`${providerId} model`,
			models.map((model) => ({
				label: model.id,
				description: `${Math.round(model.contextWindow / 1000)}k ctx · ${
					model.pricing ? `$${model.pricing.input}/${model.pricing.output} per Mtok` : "price unknown"
				}`,
				value: model.id,
			})),
		);
		if (!choice) return;

		const status = providerStatus().find((entry) => entry.id === providerId);
		if (status && !status.configured) {
			const key = await prompt.ask(`No key for ${providerId}. Paste it, or esc to skip`);
			const trimmed = key?.trim() ?? "";
			if (trimmed) {
				setCredential(providerId, trimmed);
				indent(`${theme.green("saved")} ${providerId} key → ~/.assay/credentials.json`);
			}
		}
		switchModel(`${providerId}:${choice}`);
	}

	async function providerCommand(argument: string): Promise<void> {
		const trimmed = argument.trim();
		const [head, ...rest] = trimmed.split(/\s+/).filter(Boolean);
		const sub = head?.toLowerCase();

		if (sub === "key") {
			const id = rest[0];
			if (!id) {
				renderer.warn("usage: /provider key <provider>");
				return;
			}
			const definition = findDefinition(id);
			if (!definition) {
				renderer.warn(`unknown provider "${id}" · /provider lists them`);
				return;
			}
			const key = await prompt.ask(
				`API key for ${definition.id}${definition.env?.length ? ` (or set ${definition.env.join(" / ")})` : ""}`,
			);
			const value = key?.trim() ?? "";
			if (!value) {
				indent(theme.dim("cancelled"));
				return;
			}
			setCredential(definition.id, value);
			indent(`${theme.green("saved")} ${definition.id} key → ~/.assay/credentials.json`);
			prompt.refresh();
			return;
		}

		if (sub === "remove") {
			const id = rest[0];
			if (!id) {
				renderer.warn("usage: /provider remove <provider>");
				return;
			}
			removeCredential(id);
			indent(`${theme.green("removed")} stored key for ${id}`);
			prompt.refresh();
			return;
		}

		if (sub === "list") {
			await pickProvider();
			return;
		}

		if (trimmed.includes(":")) {
			switchModel(trimmed);
			return;
		}

		if (head) {
			const definition = findDefinition(head);
			if (!definition) {
				renderer.warn(`unknown provider "${head}" · run /provider to pick one`);
				return;
			}
			await pickModel(definition.id);
			return;
		}

		await pickProvider();
	}

	async function runCommand(input: string): Promise<void> {
		const [rawName, ...rest] = input.slice(1).split(/\s+/);
		const name = (rawName ?? "").toLowerCase();
		const argument = rest.join(" ").trim();
		switch (name) {
			case "help":
			case "?": {
				say();
				indent(theme.bold("commands"));
				for (const command of COMMANDS) {
					indent(`  ${theme.accent(`/${command.name}`.padEnd(12))} ${theme.dim(command.description)}`);
				}
				say();
				indent(theme.bold("keys"));
				for (const [key, description] of [
					["⏎", "send · steer while a run is active"],
					["⇧⏎ / ^J", "newline"],
					["⇥", "accept completion"],
					["⇧⇥", "cycle permission mode"],
					["esc", "interrupt the run · clear the line"],
					["^C", "clear line, twice to exit"],
					["^L", "clear screen"],
					["↑ ↓", "history · move through completions"],
				] as const) {
					indent(`  ${theme.accent(key.padEnd(12))} ${theme.dim(description)}`);
				}
				say();
				return;
			}

			case "plan":
				runtime.setMode("plan");
				indent(`${theme.magenta("plan mode")} ${theme.dim("read-only · /mode default to execute")}`);
				prompt.refresh();
				return;

			case "mode": {
				if (!argument) {
					indent(runtime.getMode());
					return;
				}
				if (!MODES.includes(argument as PermissionMode)) {
					renderer.warn(`mode must be one of ${MODES.join(" · ")}`);
					return;
				}
				runtime.setMode(argument as PermissionMode);
				indent(`${theme.green("mode")} ${argument}`);
				prompt.refresh();
				return;
			}

			case "provider": {
				await providerCommand(argument);
				return;
			}

			case "model": {
				if (!argument) {
					const model = runtime.getModel();
					indent(`${model.provider}:${model.id}  ${theme.dim(`(${model.contextWindow} ctx)`)}`);
					await providerCommand("");
					return;
				}
				try {
					const model = runtime.setModel(argument);
					indent(`${theme.green("model")} ${model.provider}:${model.id}`);
					prompt.refresh();
				} catch (error) {
					renderer.error(error instanceof Error ? error.message : String(error));
				}
				return;
			}

			case "status": {
				const model = runtime.getModel();
				const context = runtime.contextInfo();
				say();
				indent(`session   ${runtime.session.id}`);
				indent(`model     ${model.provider}:${model.id}`);
				indent(`mode      ${runtime.getMode()}`);
				indent(`context   ${Math.round(context.ratio * 100)}% of ${context.window}`);
				indent(`color     ${theme.color ? colorDepth() : "off"}`);
				const goal = runtime.goalView();
				if (goal !== undefined) {
					indent(`goal      ${goal.phase} · ${goal.roundsStarted}/${goal.maxRounds}`);
				}
				indent(`file      ${runtime.session.path}`);
				say();
				return;
			}

			case "cost":
			case "usage": {
				const usage = runtime.usage();
				const context = runtime.contextInfo();
				const cache = cacheStats(usage);
				say();
				indent(
					`tokens    ${formatTokens(usage.input)} in · ${formatTokens(usage.output)} out · ${formatTokens(usage.cacheRead)} cache read · ${formatTokens(usage.cacheWrite)} cache write`,
				);
				indent(
					`cache     ${
						cache === undefined
							? "n/a (no prompt tokens yet)"
							: `${(cache.rate * 100).toFixed(1)}% hit · ${formatTokens(cache.cached)} of ${formatTokens(cache.total)} prompt tokens`
					}`,
				);
				indent(`cost      ${usage.cost === undefined ? "n/a (model has no published price)" : `$${usage.cost.toFixed(4)}`}`);
				indent(`context   ${Math.round(context.ratio * 100)}% of ${context.window}`);
				indent(`color     ${theme.color ? colorDepth() : "off"}`);
				const goal = runtime.goalView();
				if (goal !== undefined) {
					indent(`goal      ${goal.phase} · ${goal.roundsStarted}/${goal.maxRounds}`);
				}
				say();
				return;
			}

			case "sessions": {
				const sessions = SessionStore.list(args.cwd);
				say();
				if (sessions.length === 0) indent(theme.dim("no saved sessions for this directory"));
				for (const session of sessions.slice(0, 12)) {
					const when = new Date(session.updatedAt).toLocaleString();
					indent(`${theme.dim(session.id)}  ${theme.dim(when)}  ${session.title}`);
				}
				say();
				return;
			}

			case "resume": {
				SessionStore.pruneEmpty(args.cwd);
				const sessions = SessionStore.list(args.cwd);
				if (sessions.length === 0) {
					renderer.warn("no saved sessions for this directory");
					return;
				}
				let target = argument.trim();
				if (target.length === 0) {
					const newest = sessions[0];
					if (sessions.length === 1 && newest !== undefined) {
						target = newest.id;
					} else {
						const picked = await prompt.select(
							"Resume which session?",
							sessions.slice(0, 20).map((session) => ({
								label: session.id,
								description: `${new Date(session.updatedAt).toLocaleString()} · ${session.title}`,
								value: session.id,
							})),
						);
						if (picked === null) return;
						target = picked;
					}
				}

				let store: SessionStore;
				try {
					store = SessionStore.open(target, args.cwd);
				} catch {
					renderer.warn(`session ${target} could not be opened`);
					return;
				}
				runtime = await build(store);
				refreshContext();
				setWindowTitle(runtime.session.title());
				screen.clear();
				printBanner(screen, runtime, args.cwd, theme);
				printSessionHistory(screen, store, theme, { showThinking: settings.settings.ui?.showThinking === true });
				prompt.refresh();
				return;
			}

			case "goal": {
				if (argument === "") {
					const goal = runtime.goalView();
					say();
					if (goal === undefined) {
						indent(theme.dim("no goal · /goal <objective> starts one"));
					} else {
						const disarmed = goal.phase === "active" && !runtime.goalIsArmed() ? " · disarmed (/goal resume)" : "";
						indent(`goal      ${goal.phase} · round ${goal.roundsStarted}/${goal.maxRounds}${goal.blocker ? ` · ${goal.blocker}` : ""}${disarmed}`);
						indent(`objective ${goal.objective}`);
						if (goal.summary) indent(`summary   ${goal.summary}`);
					}
					say();
					return;
				}
				if (argument === "pause") {
					runtime.pauseGoal();
					renderer.info("goal paused");
					return;
				}
				if (argument === "resume") {
					if (!runtime.resumeGoal()) {
						renderer.warn("no goal to resume, or its rounds are exhausted");
						return;
					}
					renderer.info("goal resumed");
					await driveGoal();
					return;
				}
				if (argument === "done") {
					runtime.completeGoal("closed by the user");
					renderer.info("goal marked complete");
					return;
				}
				if (argument === "clear") {
					runtime.clearGoal();
					renderer.info("goal cleared");
					return;
				}
				const goal = runtime.startGoal(argument);
				renderer.info(`goal started · 0/${goal.maxRounds}`);
				const round = runtime.nextGoalRound();
				if (round !== undefined) {
					renderer.info(`goal round ${round.round}/${round.max}`);
					await executePrompt(round.prompt, { echo: false, goalRound: true });
					await driveGoal();
				}
				return;
			}

			case "color": {
				const tty = process.stdout.isTTY ? "yes" : "no";
				const envLine = [
					`NO_COLOR=${process.env.NO_COLOR ?? "-"}`,
					`FORCE_COLOR=${process.env.FORCE_COLOR ?? "-"}`,
					`COLORTERM=${process.env.COLORTERM ?? "-"}`,
					`TERM=${process.env.TERM ?? "-"}`,
					`WT_SESSION=${(process.env.WT_SESSION ?? "") !== "" ? "set" : "-"}`,
				].join(" · ");
				say();
				indent(`color     theme=${theme.color ? "on" : "off"} · depth=${theme.color ? colorDepth() : "off"} · tty=${tty}`);
				indent(`env       ${envLine}`);
				if (theme.color) {
					indent(
						`sample    ${theme.accent("accent")} ${theme.green("+1")} ${theme.red("−1")} ${theme.yellow("60%")} ${theme.bold("bold")} ${theme.dim("dim")}`,
					);
				} else {
					const reasons: string[] = [];
					if (settings.settings.ui?.theme === "none") reasons.push("ui.theme=none");
					if ((process.env.NO_COLOR ?? "") !== "") reasons.push(`NO_COLOR=${process.env.NO_COLOR}`);
					if (process.env.FORCE_COLOR === "0") reasons.push("FORCE_COLOR=0");
					if (!process.stdout.isTTY) reasons.push("stdout is not a TTY");
					indent(theme.dim(`colour off: ${reasons.join(" · ") || "unknown"}`));
					indent(
						theme.dim("override: ui.theme=dark|light, ASSAY_COLOR_DEPTH=16|256|truecolor, or FORCE_COLOR=1"),
					);
				}
				say();
				return;
			}

			case "details": {
				const mode = argument.trim().toLowerCase();
				if (mode.length === 0) {
					renderer.info(`tool detail: ${toolDisplay}`);
					return;
				}
				if (mode !== "full" && mode !== "summary" && mode !== "turn") {
					renderer.warn("use full, summary or turn");
					return;
				}
				toolDisplay = mode;
				renderer.setToolDisplay(toolDisplay);
				renderer.info(`tool detail: ${toolDisplay}`);
				return;
			}

			case "later": {
				const text = argument.trim();
				if (text.length === 0) {
					renderer.warn("usage: /later <message> — run it after the current task");
					return;
				}
				if (text.startsWith("/")) {
					renderer.warn("a command cannot be held; run it after the task");
					return;
				}
				if (!busy) {
					await runPrompt(text);
					return;
				}
				runtime.queueFollowUp(text);
				renderer.info(`held for after this task · ${text}`);
				prompt.refresh();
				return;
			}

			case "queue": {
				const sub = argument.trim().toLowerCase();
				if (sub === "clear") {
					const dropped = runtime.clearSteering();
					renderer.info(dropped === 0 ? "nothing queued" : `dropped ${dropped} queued`);
					prompt.refresh();
					return;
				}
				if (sub.startsWith("drop ")) {
					const position = Number(sub.slice(5).trim());
					const removed = Number.isInteger(position) ? runtime.removeQueued(position) : undefined;
					renderer.info(removed === undefined ? "no message at that position" : `dropped · ${removed.text}`);
					prompt.refresh();
					return;
				}
				const pending = runtime.queuedMessages();
				if (pending.length === 0) {
					renderer.info("no queued messages");
					return;
				}
				say();
				indent(theme.bold(`queued (${pending.length})`));
				pending.forEach((item, index) => {
					const mark = item.priority === "now" ? theme.red("!") : item.priority === "later" ? theme.dim("·") : theme.accent("›");
					indent(`${mark} ${theme.dim(`${index + 1}.`)} ${item.text} ${theme.dim(`[${item.priority}]`)}`);
				});
				indent(theme.dim("/queue drop <n> removes one · /queue clear drops all"));
				return;
			}

			case "new":
			case "clear": {
				SessionStore.pruneEmpty(args.cwd);
				runtime = await build(SessionStore.create(args.cwd));
				refreshContext();
				setWindowTitle(runtime.session.title());
				screen.clear();
				printBanner(screen, runtime, args.cwd, theme);
				prompt.refresh();
				return;
			}

			case "compact": {
				busy = true;
				activity = { label: "Compacting" };
				prompt.refresh();
				try {
					const removed = await runtime.compact(argument || undefined);
					indent(
						removed > 0
							? `${theme.green("compacted")} ${removed} messages folded into a summary`
							: theme.dim("nothing to compact"),
					);
				} catch (error) {
					renderer.error(error instanceof Error ? error.message : String(error));
				} finally {
					busy = false;
					prompt.refresh();
				}
				return;
			}

			case "memory": {
				if (argument) {
					const file = ensureMemoryFile(args.cwd);
					appendToMemory(args.cwd, argument);
					indent(`${theme.green("remembered")} → ${file}`);
				} else {
					const memory = loadProjectMemory(args.cwd);
					say();
					if (memory.text) for (const line of memory.text.split("\n")) indent(line);
					else indent(theme.dim("no project memory yet · /init to create one"));
					say();
				}
				return;
			}

			case "init": {
				const file = ensureMemoryFile(args.cwd);
				indent(`${theme.green("created")} ${file}`);
				return;
			}

			case "skills": {
				const skills = discoverSkills(args.cwd);
				say();
				if (skills.length === 0) indent(theme.dim("no skills in .assay/skills or ~/.assay/skills"));
				for (const skill of skills) indent(`${theme.bold(skill.name)}  ${theme.dim(skill.description)}`);
				say();
				return;
			}

			case "agents": {
				say();
				for (const agent of loadAgentDefinitions(args.cwd)) {
					indent(`${theme.bold(agent.name)}  ${theme.dim(agent.description)}`);
				}
				say();
				return;
			}

			case "todos":
			case "tasks": {
				const todos = runtime.todosSnapshot();
				say();
				if (todos.length === 0) indent(theme.dim("no todos · the model adds them with TodoWrite"));
				const done = todos.filter((todo) => todo.status === "completed").length;
				if (todos.length > 0) indent(theme.bold(`${done}/${todos.length} done`));
				todos.forEach((todo, index) => {
					const mark =
						todo.status === "completed" ? theme.green("✔") : todo.status === "in_progress" ? theme.accent("→") : theme.dim("·");
					const text = todo.status === "completed" ? theme.dim(todo.content) : todo.content;
					indent(`${mark} ${index + 1}. ${text}`);
				});
				say();
				return;
			}

			case "exit":
			case "quit":
				prompt.stop();
				screen.stop();
				finish(0);
				return;

			default:
				renderer.warn(`unknown command /${name} · /help`);
				return;
		}
	}

	return new Promise<number>((resolve) => {
		finish = resolve;
	});
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------



// ---------------------------------------------------------------------------
// Banner
// ---------------------------------------------------------------------------

export function printSessionHistory(
	screen: Screen,
	session: SessionStore,
	theme: Theme,
	opts: { showThinking?: boolean } = {},
): void {
	const messages = session.messages();
	const entries = session.entries();
	const titleEntry = [...entries]
		.reverse()
		.find((entry) => entry.type === "meta" && typeof (entry.data as { title?: unknown } | null)?.title === "string");
	const rawTitle = (titleEntry?.data as { title?: string } | undefined)?.title ?? "";
	const title = rawTitle.length > 64 ? `${rawTitle.slice(0, 63)}…` : rawTitle;

	screen.writeLine("");
	screen.writeLine(
		`  ${theme.green("resumed")} ${session.id}${title ? ` ${theme.dim("·")} ${theme.bold(title)}` : ""} ${theme.dim(`· ${messages.length} messages`)}`,
	);

	const limit = 400;
	const shown = messages.length > limit ? messages.slice(-limit) : messages;
	if (shown.length < messages.length) {
		screen.writeLine(
			`  ${theme.dim(`… ${messages.length - shown.length} earlier messages omitted · full log: ${session.path}`)}`,
		);
	}

	const stats = renderTranscript(screen, shown, theme, { showThinking: opts.showThinking === true });
	if (stats.messages === 0) screen.writeLine(`  ${theme.dim("(no messages yet)")}`);
	screen.writeLine("");
	screen.writeLine(theme.dim(`── end of history · ${stats.toolCalls} tool calls ──`));
	screen.writeLine("");
}

function printBanner(screen: Screen, runtime: AssayRuntime, cwd: string, theme: Theme): void {
	const model = runtime.getModel();
	const where = cwd.startsWith(os.homedir()) ? `~${cwd.slice(os.homedir().length)}` : cwd;
	const width = Math.min(screen.width - 4, 76);

	screen.writeLine();
	screen.writeLine(`  ${theme.bold(theme.accent("assay"))} ${theme.dim("0.1.0")}`);
	screen.writeLine(theme.border(`  ${"─".repeat(Math.max(1, width))}`));
	screen.writeLine(`  ${theme.bold(where)}`);
	screen.writeLine(
		`  ${theme.dim(`${model.provider}:${model.id}`)} ${theme.dim("·")} ${theme.accent(runtime.getMode())}`,
	);
	screen.writeLine(
		`  ${theme.dim("/help commands · /plan to plan first · @ to reference a file · esc interrupts")}`,
	);
	screen.writeLine();
}
