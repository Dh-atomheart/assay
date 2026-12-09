/**
 * Non-interactive mode: one prompt in, one answer out.
 *
 * `--json` keeps stdout machine-readable (one event per line) and sends all
 * human rendering to stderr, so `assay -p ... --json | jq` works.
 */

import process from "node:process";
import { AssayRuntime } from "../runtime.ts";
import type { AgentEvent, AskRequest, PermissionRequest, PermissionMode } from "../core/types.ts";
import { createRenderer, createTheme } from "../ui/index.ts";
import { loadSettings } from "../config/index.ts";
import { SessionStore } from "../session/index.ts";
import { renderApprovalDetail } from "../ui/approval.ts";
import { resolveSessionTarget } from "./session-target.ts";
import type { CliArgs } from "./args.ts";

export async function runPrint(args: CliArgs): Promise<number> {
	const prompt = args.prompt ?? (await readStdin());
	if (!prompt.trim()) {
		process.stderr.write('Nothing to do: pass a prompt, e.g. assay -p "explain this repo".\n');
		return 2;
	}

	const settings = loadSettings(args.cwd).settings;
	const theme = createTheme(settings.ui?.theme === "none" ? "none" : "auto");
	// stdout belongs to the answer; everything else (progress, tool lines,
	// footer, errors) goes to stderr so `assay -p ... > file` stays clean.
	const renderer = createRenderer({
		stream: process.stderr,
		theme,
		showThinking: settings.ui?.showThinking === true,
		showCost: settings.ui?.showCost !== false,
		toolDisplay: settings.ui?.toolDisplay ?? "full",
	});

	const ask = async (request: PermissionRequest): Promise<boolean> => {
		if (args.yes) return true;
		process.stderr.write(`\nPermission needed: ${request.summary}\n`);
		process.stderr.write("  Re-run with --yes to approve, or add an allow rule to .assay/settings.json.\n");
		return false;
	};

	SessionStore.pruneEmpty(args.cwd);
	const session = resolveSessionTarget(args);

	const runtime = await AssayRuntime.create({
		cwd: args.cwd,
		renderer,
		ask,
		askQuestion: async (question: AskRequest) => question.options?.[0] ?? "",
		settings,
		modelSpec: args.model,
		mode: (args.mode ?? settings.permissions?.mode ?? "default") as PermissionMode,
		session,
		maxTurns: args.maxTurns,
		allowSubagents: true,
		onEvent: args.json ? (event) => writeEvent(event) : undefined,
	});

	try {
		const result = await runtime.submit(prompt);
		if (args.json) {
			writeEvent({
				type: "agent_end",
				messages: [],
				usage: result.usage,
				turns: result.turns,
				output: result.text,
			});
		} else if (result.text) {
			process.stdout.write(`${result.text}\n`);
		}
		if (result.error) {
			process.stderr.write(`\nassay: ${result.error}\n`);
			return 1;
		}
		return 0;
	} catch (error) {
		process.stderr.write(`\nassay: ${error instanceof Error ? error.message : String(error)}\n`);
		return 1;
	}
}

function writeEvent(event: AgentEvent): void {
	const line = JSON.stringify(event, (_key, value) => (typeof value === "bigint" ? value.toString() : value));
	process.stdout.write(`${line}\n`);
}

async function readStdin(): Promise<string> {
	if (process.stdin.isTTY) return "";
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
	return Buffer.concat(chunks).toString("utf8");
}
