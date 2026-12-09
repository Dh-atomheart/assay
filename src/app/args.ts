import path from "node:path";
import { normalizePermissionMode, type PermissionMode } from "../core/types.ts";

const PERMISSION_MODE_NAMES = ["default", "acceptEdits", "review", "auto", "plan", "bypass"];

export type Command = "repl" | "run" | "sessions" | "config" | "init" | "doctor" | "trust" | "providers" | "models" | "help" | "version";

export interface CliArgs {
	command: Command;
	prompt?: string;
	print: boolean;
	json: boolean;
	model?: string;
	mode?: PermissionMode;
	cwd: string;
	resume?: string;
	continueSession: boolean;
	maxTurns?: number;
	yes: boolean;
	/** `assay config set --global`: write the user-level settings file. */
	global: boolean;
	/** Positional tail for subcommands (e.g. `assay sessions 3`). */
	rest: string[];
}

const BOOLEAN_FLAGS = new Set([
	"-p",
	"--print",
	"--json",
	"--continue",
	"-y",
	"--yes",
	"-h",
	"--help",
	"-v",
	"--version",
	"--debug",
	"--global",
]);

const VALUE_FLAGS = new Set(["--model", "--mode", "--cwd", "-C", "--resume", "--max-turns"]);

/**
 * Hand-rolled argv parser. A CLI dependency would be a whole packaging
 * conversation for ~80 lines of code, and we need Windows path quirks handled
 * exactly once, here.
 */
export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): CliArgs {
	const args: CliArgs = {
		command: "repl",
		print: false,
		json: false,
		cwd: env.ASSAY_CWD ?? process.cwd(),
		continueSession: false,
		yes: false,
		global: false,
		rest: [],
	};

	const positionals: string[] = [];
	let index = 0;

	while (index < argv.length) {
		const token = argv[index]!;
		if (token === "--") {
			positionals.push(...argv.slice(index + 1));
			break;
		}
		if (!token.startsWith("-") || token === "-") {
			positionals.push(token);
			index += 1;
			continue;
		}

		const [flag, inline] = splitFlag(token);
		if (!BOOLEAN_FLAGS.has(flag) && !VALUE_FLAGS.has(flag) && !flag.startsWith("--")) {
			throw new Error(`Unknown option: ${token}. Run "assay --help".`);
		}

		const value = inline ?? (VALUE_FLAGS.has(flag) ? argv[++index] : undefined);
		switch (flag) {
			case "-p":
			case "--print":
				args.print = true;
				break;
			case "--json":
				args.json = true;
				break;
			case "-y":
			case "--yes":
				args.yes = true;
				break;
			case "--global":
				args.global = true;
				break;
			case "-h":
			case "--help":
				args.command = "help";
				break;
			case "-v":
			case "--version":
				args.command = "version";
				break;
			case "--continue":
				args.continueSession = true;
				break;
			case "--model":
				args.model = requireValue(flag, value);
				break;
			case "--mode": {
				const mode = normalizePermissionMode(requireValue(flag, value));
				if (mode === undefined) {
					throw new Error(
						`Invalid --mode. Use ${PERMISSION_MODE_NAMES.join(" | ")} (auto-review is an alias for review).`,
					);
				}
				args.mode = mode;
				break;
			}
			case "--cwd":
			case "-C":
				args.cwd = path.resolve(requireValue(flag, value));
				break;
			case "--resume":
				args.resume = value ?? "latest";
				break;
			case "--max-turns": {
				const parsed = Number(requireValue(flag, value));
				if (!Number.isInteger(parsed) || parsed <= 0) throw new Error("--max-turns must be a positive integer.");
				args.maxTurns = parsed;
				break;
			}
			case "--debug":
				env.ASSAY_DEBUG = "1";
				break;
			default:
				throw new Error(`Unknown option: ${token}. Run "assay --help".`);
		}
		index += 1;
	}

	const [first, ...tail] = positionals;
	const subcommands: Record<string, Command> = {
		run: "run",
		sessions: "sessions",
		config: "config",
		init: "init",
		doctor: "doctor",
		trust: "trust",
		providers: "providers",
		models: "models",
		help: "help",
	};

	if (first && subcommands[first]) {
		args.command = subcommands[first]!;
		if (args.command === "run") {
			args.prompt = tail.join(" ").trim() || undefined;
			args.print = true;
		} else {
			args.rest = tail;
		}
	} else if (first) {
		args.prompt = positionals.join(" ");
		if (args.print) args.command = "run";
	}

	if (args.command === "repl" && args.prompt) args.command = "run";
	// Header text advertises ASSAY_MODE; honour it when no flag was given.
	const envMode = process.env["ASSAY_MODE"]?.trim();
	if (args.mode === undefined && envMode !== undefined) {
		args.mode = normalizePermissionMode(envMode);
	}
	return args;
}

function splitFlag(token: string): [string, string | undefined] {
	const equals = token.indexOf("=");
	if (equals === -1) return [token, undefined];
	return [token.slice(0, equals), token.slice(equals + 1)];
}

function requireValue(flag: string, value: string | undefined): string {
	if (value === undefined || value === "") throw new Error(`${flag} requires a value.`);
	return value;
}

export const HELP = `assay — a lightweight, sharp coding agent

USAGE
  assay                       start the interactive session
  assay "fix the failing test" run one prompt in print mode
  assay -p "..."              same, explicit
  assay run "..."             same
  assay sessions              list saved sessions for this directory
  assay config                show merged settings and where they came from
  assay config set <key> <v>  write a setting (--global for ~/.assay/settings.json)
  assay config get <key>      print one effective setting
  assay init                  create .assay/ASSAY.md project memory
  assay doctor                check node, shell, git, credentials
  assay trust                 allow this project's shared hooks to run
  assay providers             list providers and whether they have a key
  assay models [provider]     list models with context window and price

OPTIONS
  -p, --print                 print the final response and exit
      --json                  stream every agent event as JSONL
      --model <provider:model>  override the model for this run
      --mode <mode>           default | acceptEdits | review | auto | plan | bypass
  -C, --cwd <path>            working directory (default: current)
      --resume [id]           resume a session (default: latest for this cwd)
      --continue              resume the most recent session
      --max-turns <n>         cap agent turns for one run
  -y, --yes                   auto-approve permission prompts (print mode)
      --debug                 verbose diagnostics on stderr
  -h, --help                  this text
  -v, --version               version

ENVIRONMENT
  ANTHROPIC_API_KEY / OPENAI_API_KEY   provider credentials
  ASSAY_MODEL                          default model
  ASSAY_MODE                           default permission mode
  ASSAY_SHELL                          shell used by the Bash tool
`;
