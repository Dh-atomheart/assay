/**
 * Conservative classifier for bash command lines.
 *
 * The permission gate uses this to answer one question: may this command run
 * without asking? A wrong "yes" is a security bug, so every ambiguous case
 * (command substitution, an unknown binary, a redirect we cannot inspect)
 * answers "no". The classifier only reads the command text; it never touches
 * the filesystem.
 *
 * Chains are evaluated segment by segment: `ls && rm -rf build` is destructive
 * even though its first segment is harmless.
 */

export type BashKind = "read" | "write" | "network" | "git" | "destructive" | "unknown";

export interface BashClassification {
	kind: BashKind;
	readOnly: boolean;
	reason: string;
}

interface SegmentResult {
	kind: BashKind;
	readOnly: boolean;
	reason: string;
}

interface RedirectInfo {
	writes: boolean;
	device: boolean;
}

const KIND_RANK: Record<BashKind, number> = {
	read: 0,
	unknown: 1,
	git: 2,
	network: 3,
	write: 4,
	destructive: 5,
};

const READ_ONLY_COMMANDS = new Set([
	"ls",
	"cat",
	"head",
	"tail",
	"wc",
	"pwd",
	"echo",
	"printf",
	"which",
	"type",
	"whoami",
	"id",
	"date",
	"uname",
	"file",
	"stat",
	"du",
	"df",
	"tree",
	"basename",
	"dirname",
	"realpath",
	"readlink",
	"printenv",
	"locale",
	"groups",
	"sort",
	"uniq",
	"cut",
	"tr",
	"diff",
	"cmp",
	"comm",
	"jq",
	"nl",
	"od",
	"hexdump",
	"strings",
	"true",
	"false",
	"sleep",
	"test",
	"tput",
	"grep",
	"rg",
	"ag",
	"ack",
]);

const WRITE_COMMANDS = new Set([
	"cp",
	"mkdir",
	"touch",
	"tee",
	"ln",
	"install",
	"truncate",
	"patch",
	"chown",
	"chgrp",
	"gofmt",
	"goimports",
]);

const NETWORK_COMMANDS = new Set([
	"curl",
	"wget",
	"ssh",
	"scp",
	"rsync",
	"sftp",
	"ftp",
	"telnet",
	"nc",
	"netcat",
	"ping",
]);

const DESTRUCTIVE_COMMANDS = new Set([
	"rm",
	"rmdir",
	"unlink",
	"shred",
	"mv",
	"dd",
	"fdisk",
	"parted",
	"wipefs",
	"shutdown",
	"reboot",
	"halt",
	"poweroff",
	"kill",
	"killall",
	"pkill",
	"taskkill",
	"format",
	"del",
	"erase",
	"sudo",
	"eval",
	"sh",
	"bash",
	"zsh",
	"dash",
	"ksh",
	"fish",
]);

const INTERPRETER_COMMANDS = new Set([
	"node",
	"python",
	"python3",
	"deno",
	"ruby",
	"perl",
	"php",
	"pwsh",
	"powershell",
]);

const OPAQUE_BUILD_COMMANDS = new Set([
	"make",
	"gradle",
	"mvn",
	"docker",
	"kubectl",
	"terraform",
	"helm",
	"ansible",
	"xargs",
	"awk",
	"gawk",
]);

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const DEVICE_TARGET = /^\/dev\/(?:sd|hd|nvme|disk|mmcblk|vd|xvd)/i;

export function classifyBash(command: string): BashClassification {
	const source = typeof command === "string" ? command.trim() : "";
	if (source.length === 0) {
		return { kind: "unknown", readOnly: false, reason: "Empty command." };
	}
	if (hasUnbalancedQuotes(source)) {
		return {
			kind: "unknown",
			readOnly: false,
			reason: "Unbalanced quotes; the command cannot be parsed safely.",
		};
	}
	if (containsCommandSubstitution(source)) {
		return {
			kind: "unknown",
			readOnly: false,
			reason: "Contains command or process substitution; it cannot be verified.",
		};
	}

	const redirect = inspectRedirects(source);
	if (redirect.device) {
		return {
			kind: "destructive",
			readOnly: false,
			reason: "Writes to a raw device.",
		};
	}

	const { segments } = splitSegments(source);
	let worst: SegmentResult | undefined;

	for (const segment of segments) {
		const tokens = tokenize(segment);
		if (tokens.length === 0) continue;
		const result = classifyTokens(tokens);
		if (worst === undefined || KIND_RANK[result.kind] > KIND_RANK[worst.kind]) {
			worst = result;
		}
	}

	if (segments.length === 0) {
		return {
			kind: "unknown",
			readOnly: false,
			reason: "Command contains no executable segment.",
		};
	}

	if (redirect.writes && (worst === undefined || KIND_RANK[worst.kind] < KIND_RANK.write)) {
		worst = {
			kind: "write",
			readOnly: false,
			reason: "Output redirection writes to a file.",
		};
	}

	if (worst === undefined) {
		return { kind: "read", readOnly: true, reason: "Only shell assignments or comments." };
	}

	if (worst.kind === "read" && segments.length > 1) {
		return {
			kind: "read",
			readOnly: true,
			reason: "Every command in the chain is read-only.",
		};
	}

	return { kind: worst.kind, readOnly: worst.readOnly, reason: worst.reason };
}

function classifyTokens(tokens: string[]): SegmentResult {
	let index = 0;
	// Leading VAR=value assignments do not change what the command is.
	while (index < tokens.length && ASSIGNMENT.test(tokens[index] ?? "")) index++;
	while (index < tokens.length) {
		const token = tokens[index] ?? "";
		if (token === "command" || token === "builtin" || token === "exec" || token === "time") {
			index++;
			continue;
		}
		break;
	}
	if (index >= tokens.length) {
		return read("Only environment assignments.");
	}

	const rawCommand = tokens[index] ?? "";
	const name = commandName(rawCommand);
	const args = tokens.slice(index + 1);

	switch (name) {
		case "git":
			return classifyGit(args);

		case "npm":
			return classifyNpm(args);
		case "yarn":
		case "pnpm":
		case "bun":
			return classifyPackageManager(name, args);

		case "pip":
		case "pip3":
			return classifyPip(args);

		case "apt":
		case "apt-get":
		case "dnf":
		case "yum":
		case "apk":
		case "pacman":
		case "brew":
		case "gem":
			return classifySystemPackageManager(name, args);

		case "node":
			if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) {
				return read("node --version only prints the version.");
			}
			return opaque(`node runs arbitrary JavaScript; it cannot be verified.`);

		case "tsc":
			if (args.some((arg) => arg === "--noEmit" || arg === "-v" || arg === "--version")) {
				return read("tsc --noEmit only type-checks.");
			}
			return nonRead("write", "tsc emits compiler output.");

		case "go":
			return classifyGo(args);

		case "cargo":
			return classifyCargo(args);

		case "sed":
			return classifySed(args);

		case "find":
			if (hasAny(args, ["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprintf"])) {
				return nonRead("destructive", "find is asked to delete files or execute a command.");
			}
			return read("find only walks the filesystem.");

		case "env":
			if (args.filter((arg) => !ASSIGNMENT.test(arg)).length === 0) {
				return read("env prints the environment.");
			}
			return opaque("env runs an arbitrary command; it cannot be verified.");

		case "date":
			if (hasAny(args, ["-s", "--set"])) {
				return nonRead("destructive", "date is asked to change the system clock.");
			}
			return read("date only prints the date.");
		case "hostname":
			if (args.length === 0 || args.every((arg) => arg.startsWith("-"))) {
				return read("hostname only prints the host name.");
			}
			return nonRead("write", "hostname with an argument changes the host name.");
		case "sort":
			if (hasAny(args, ["-o", "--output"])) {
				return nonRead("write", "sort --output writes to a file.");
			}
			return read("sort only reads and prints.");
		case "tree":
			if (hasAny(args, ["-o", "--output"])) {
				return nonRead("write", "tree --output writes to a file.");
			}
			return read("tree only walks the filesystem.");

		case "chmod":
			return classifyChmod(args);

		case "tar":
		case "zip":
		case "unzip":
		case "gzip":
		case "gunzip":
			if (args.some((arg) => /^-[A-Za-z]*t/.test(arg) || arg === "--list")) {
				return read(`${name} lists an archive.`);
			}
			return nonRead("write", `${name} creates or extracts files.`);

		case "npx":
		case "uvx":
			return opaque(`${name} may install and run an arbitrary package.`);
	}

	if (READ_ONLY_COMMANDS.has(name)) {
		return read(`${name} only reads.`);
	}
	if (WRITE_COMMANDS.has(name)) {
		return nonRead("write", `${name} modifies files.`);
	}
	if (NETWORK_COMMANDS.has(name)) {
		return nonRead("network", `${name} uses the network.`);
	}
	if (DESTRUCTIVE_COMMANDS.has(name)) {
		return nonRead("destructive", `${name} can delete or overwrite data.`);
	}
	if (name.startsWith("mkfs")) {
		return nonRead("destructive", "mkfs formats a filesystem.");
	}
	if (INTERPRETER_COMMANDS.has(name)) {
		return opaque(`${name} runs arbitrary code; it cannot be verified.`);
	}
	if (OPAQUE_BUILD_COMMANDS.has(name)) {
		return opaque(`${name} can run arbitrary build logic; it cannot be verified.`);
	}

	return opaque(`Unknown command "${name}"; not treated as read-only.`);
}

function classifyGit(args: string[]): SegmentResult {
	const parsed = gitSubcommand(args);
	if (parsed === undefined) return read("git with no subcommand prints help.");
	const { subcommand, rest } = parsed;

	switch (subcommand) {
		case "status":
		case "diff":
		case "log":
		case "show":
		case "rev-parse":
		case "blame":
		case "grep":
		case "shortlog":
		case "describe":
		case "whatchanged":
		case "ls-files":
		case "ls-tree":
		case "cat-file":
		case "merge-base":
		case "show-ref":
		case "for-each-ref":
		case "name-rev":
			if (hasAny(rest, ["--output"]) || rest.some((arg) => arg.startsWith("--output="))) {
				return nonRead("write", `git ${subcommand} writes to a file (--output).`);
			}
			return read(`git ${subcommand} only reads repository state.`);

		case "branch":
			return classifyGitBranch(rest);

		case "remote":
			if (rest.length === 0 || rest.every((arg) => arg === "-v" || arg === "--verbose" || arg === "show")) {
				return read("git remote lists remotes.");
			}
			return nonRead("git", "git remote changes remote configuration.");

		case "config":
			if (hasAny(rest, ["--get", "--get-all", "--get-regexp", "--list", "-l"])) {
				return read("git config only reads configuration.");
			}
			return nonRead("git", "git config modifies repository configuration.");

		case "tag":
			if (rest.length === 0 || rest.every((arg) => arg.startsWith("-"))) {
				return read("git tag lists tags.");
			}
			return nonRead("git", "git tag creates or deletes tags.");

		case "stash": {
			const action = rest.find((arg) => !arg.startsWith("-"));
			if (action === "list" || action === "show") {
				return read("git stash only lists stashes.");
			}
			if (action === "drop" || action === "clear") {
				return nonRead("destructive", "git stash drops saved work.");
			}
			return nonRead("git", "git stash modifies working tree state.");
		}

		case "push":
			if (rest.some(isForceFlag) || rest.includes("--delete")) {
				return nonRead("destructive", "git push --force/--delete rewrites remote history.");
			}
			return nonRead("network", "git push contacts a remote.");

		case "pull":
		case "fetch":
		case "clone":
		case "ls-remote":
			return nonRead("network", `git ${subcommand} contacts a remote.`);

		case "reset":
			if (rest.includes("--hard")) {
				return nonRead("destructive", "git reset --hard discards working tree changes.");
			}
			return nonRead("git", "git reset moves the index or branch pointer.");

		case "clean":
			if (rest.some((arg) => arg === "--force" || /^-[A-Za-z]*f/.test(arg))) {
				return nonRead("destructive", "git clean deletes untracked files.");
			}
			return nonRead("git", "git clean can delete untracked files.");

		case "filter-branch":
			return nonRead("destructive", "git filter-branch rewrites history.");

		case "checkout":
		case "switch":
		case "restore":
		case "merge":
		case "rebase":
		case "cherry-pick":
		case "revert":
		case "am":
		case "apply":
		case "add":
		case "commit":
		case "mv":
		case "rm":
		case "init":
		case "gc":
		case "prune":
			return nonRead("git", `git ${subcommand} modifies repository state.`);

		default:
			return nonRead("git", `git ${subcommand} is not a known read-only subcommand.`);
	}
}

function classifyGitBranch(rest: string[]): SegmentResult {
	if (hasAny(rest, ["-D", "-d", "--delete"])) {
		return nonRead("destructive", "git branch --delete removes a branch.");
	}
	if (
		hasAny(rest, [
			"-m",
			"-M",
			"-c",
			"-C",
			"--move",
			"--copy",
			"-f",
			"--force",
			"-u",
			"--set-upstream-to",
		])
	) {
		return nonRead("git", "git branch changes branch configuration.");
	}
	if (rest.length === 0 || rest.every((arg) => arg.startsWith("-"))) {
		return read("git branch only lists branches.");
	}
	return nonRead("git", "git branch creates a branch.");
}

function classifyNpm(args: string[]): SegmentResult {
	const subcommand = args.find((arg) => !arg.startsWith("-"));
	if (subcommand === undefined) {
		if (hasAny(args, ["--version", "-v"])) return read("npm --version only prints the version.");
		return opaque("npm with no subcommand cannot be verified.");
	}
	switch (subcommand) {
		case "ls":
		case "list":
		case "why":
			return read(`npm ${subcommand} only inspects installed packages.`);
		case "view":
		case "info":
			return nonRead("network", `npm ${subcommand} queries the registry.`);
		case "install":
		case "i":
		case "add":
		case "ci":
		case "update":
		case "up":
		case "publish":
		case "unpublish":
		case "audit":
		case "dedupe":
		case "prune":
		case "outdated":
			return nonRead("network", `npm ${subcommand} contacts the registry or modifies node_modules.`);
		default:
			return opaque(`npm ${subcommand} may run arbitrary scripts.`);
	}
}

function classifyPackageManager(name: string, args: string[]): SegmentResult {
	const subcommand = args.find((arg) => !arg.startsWith("-"));
	if (subcommand === undefined) {
		if (hasAny(args, ["--version", "-v"])) return read(`${name} --version only prints the version.`);
		return opaque(`${name} with no subcommand cannot be verified.`);
	}
	if (["add", "install", "upgrade", "update", "remove", "publish", "global"].includes(subcommand)) {
		return nonRead("network", `${name} ${subcommand} contacts the registry or modifies packages.`);
	}
	if (["list", "ls", "why", "info", "outdated"].includes(subcommand)) {
		return read(`${name} ${subcommand} only inspects packages.`);
	}
	return opaque(`${name} ${subcommand} may run arbitrary scripts.`);
}

function classifyPip(args: string[]): SegmentResult {
	const subcommand = args.find((arg) => !arg.startsWith("-"));
	if (subcommand === undefined) return opaque("pip with no subcommand cannot be verified.");
	if (["install", "uninstall", "download"].includes(subcommand)) {
		return nonRead("network", `pip ${subcommand} contacts the package index.`);
	}
	if (["list", "show", "freeze", "check"].includes(subcommand)) {
		return read(`pip ${subcommand} only inspects installed packages.`);
	}
	return opaque(`pip ${subcommand} cannot be verified.`);
}

function classifySystemPackageManager(name: string, args: string[]): SegmentResult {
	const subcommand = args.find((arg) => !arg.startsWith("-"));
	if (subcommand === undefined) return opaque(`${name} with no subcommand cannot be verified.`);
	if (["install", "add", "upgrade", "update", "remove", "uninstall", "publish"].includes(subcommand)) {
		return nonRead("network", `${name} ${subcommand} contacts a package source or modifies packages.`);
	}
	if (["list", "info", "show", "search"].includes(subcommand)) {
		return read(`${name} ${subcommand} only inspects packages.`);
	}
	return opaque(`${name} ${subcommand} cannot be verified.`);
}

function classifyGo(args: string[]): SegmentResult {
	const subcommand = args.find((arg) => !arg.startsWith("-"));
	if (subcommand === undefined) return opaque("go with no subcommand cannot be verified.");
	if (subcommand === "build") {
		if (args.some((arg) => arg === "-o" || arg.startsWith("-o="))) {
			return nonRead("write", "go build -o writes a binary.");
		}
		if (args.includes("./...")) {
			return read("go build ./... only type-checks packages.");
		}
		return nonRead("write", "go build writes a binary.");
	}
	if (subcommand === "vet") return read("go vet only inspects packages.");
	if (subcommand === "fmt") return nonRead("write", "go fmt rewrites files.");
	if (["test", "run", "generate", "tool"].includes(subcommand)) {
		return opaque(`go ${subcommand} runs arbitrary code.`);
	}
	if (["get", "install"].includes(subcommand)) {
		return nonRead("network", `go ${subcommand} downloads modules or binaries.`);
	}
	if (subcommand === "mod") {
		const action = args.find((arg) => !arg.startsWith("-") && arg !== "mod");
		return action === "tidy" || action === "download"
			? nonRead("network", `go mod ${action} contacts the module proxy.`)
			: nonRead("write", "go mod modifies go.mod/go.sum.");
	}
	return opaque(`go ${subcommand} cannot be verified.`);
}

function classifyCargo(args: string[]): SegmentResult {
	const subcommand = args.find((arg) => !arg.startsWith("-"));
	if (subcommand === undefined) return opaque("cargo with no subcommand cannot be verified.");
	switch (subcommand) {
		case "check":
		case "clippy":
		case "metadata":
			return read(`cargo ${subcommand} only inspects the project.`);
		case "build":
			return nonRead("write", "cargo build writes build artifacts.");
		case "fmt":
			return args.includes("--check")
				? read("cargo fmt --check only inspects formatting.")
				: nonRead("write", "cargo fmt rewrites source files.");
		case "install":
		case "publish":
		case "add":
		case "update":
			return nonRead("network", `cargo ${subcommand} contacts the registry.`);
		default:
			return opaque(`cargo ${subcommand} may run arbitrary build logic.`);
	}
}

function classifySed(args: string[]): SegmentResult {
	if (args.some((arg) => arg === "-i" || arg.startsWith("-i") || arg === "--in-place")) {
		return nonRead("write", "sed -i rewrites files in place.");
	}
	if (args.some((arg) => arg === "-n" || /^-[A-Za-z]*n/.test(arg))) {
		return read("sed -n only prints selected lines.");
	}
	return opaque("sed without -n is not treated as read-only.");
}

function classifyChmod(args: string[]): SegmentResult {
	const recursive = args.some((arg) => arg === "-R" || arg === "--recursive");
	const worldWritable = args.some((arg) => arg === "777" || arg === "0777" || arg === "a+rwx");
	if (recursive && worldWritable) {
		return nonRead("destructive", "chmod -R 777 makes a tree world-writable.");
	}
	return nonRead("write", "chmod changes file permissions.");
}

/** Find the git subcommand while skipping global options and their values. */
function gitSubcommand(args: string[]): { subcommand: string; rest: string[] } | undefined {
	let index = 0;
	while (index < args.length) {
		const arg = args[index] ?? "";
		if (arg === "-C" || arg === "-c") {
			index += 2;
			continue;
		}
		if (arg.startsWith("-")) {
			index++;
			continue;
		}
		return { subcommand: arg, rest: args.slice(index + 1) };
	}
	return undefined;
}

function isForceFlag(arg: string): boolean {
	return (
		/^-[A-Za-z]*f/.test(arg) ||
		arg === "--force" ||
		arg.startsWith("--force-with-lease") ||
		arg.startsWith("--force-if-includes")
	);
}

function hasAny(args: readonly string[], values: readonly string[]): boolean {
	return args.some((arg) => values.includes(arg));
}

function commandName(raw: string): string {
	const base = raw.split(/[\\/]/).pop() ?? raw;
	return base.replace(/\.(?:exe|cmd|bat|com)$/i, "").toLowerCase();
}

function read(reason: string): SegmentResult {
	return { kind: "read", readOnly: true, reason };
}

function nonRead(kind: BashKind, reason: string): SegmentResult {
	return { kind, readOnly: false, reason };
}

function opaque(reason: string): SegmentResult {
	return { kind: "unknown", readOnly: false, reason };
}

// ---------------------------------------------------------------------------
// Lexing helpers
// ---------------------------------------------------------------------------

function hasUnbalancedQuotes(source: string): boolean {
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < source.length; i++) {
		const ch = source.charAt(i);
		if (quote === "'") {
			if (ch === "'") quote = null;
			continue;
		}
		if (ch === "\\") {
			i++;
			continue;
		}
		if (quote === '"') {
			if (ch === '"') quote = null;
			continue;
		}
		if (ch === "'" || ch === '"') quote = ch;
	}
	return quote !== null;
}

function containsCommandSubstitution(source: string): boolean {
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < source.length; i++) {
		const ch = source.charAt(i);
		const next = source.charAt(i + 1);

		if (quote === "'") {
			if (ch === "'") quote = null;
			continue;
		}
		if (ch === "\\") {
			i++;
			continue;
		}
		if (quote === '"') {
			if (ch === '"') {
				quote = null;
				continue;
			}
			if (ch === "`" || (ch === "$" && next === "(") || ((ch === "<" || ch === ">") && next === "(")) {
				return true;
			}
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (ch === "`" || (ch === "$" && next === "(") || ((ch === "<" || ch === ">") && next === "(")) {
			return true;
		}
	}
	return false;
}

function inspectRedirects(source: string): RedirectInfo {
	let writes = false;
	let device = false;
	let quote: "'" | '"' | null = null;

	for (let i = 0; i < source.length; i++) {
		const ch = source.charAt(i);

		if (quote === "'") {
			if (ch === "'") quote = null;
			continue;
		}
		if (ch === "\\") {
			i++;
			continue;
		}
		if (quote === '"') {
			if (ch === '"') quote = null;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (ch !== ">") continue;

		let cursor = i + 1;
		if (source.charAt(cursor) === ">") cursor++;
		if (source.charAt(cursor) === "&") {
			const afterAmp = source.charAt(cursor + 1);
			// `2>&1` and `>&-` duplicate or close a descriptor; they write no
			// file. `>&file` (csh-style) and `&>file` do write one, so only
			// skip the ampersand when it is followed by a descriptor number.
			if (afterAmp === "-" || /[0-9]/.test(afterAmp)) {
				i = cursor;
				continue;
			}
			cursor++;
		}
		if (source.charAt(cursor) === "|") cursor++;
		while (cursor < source.length && /\s/.test(source.charAt(cursor))) cursor++;

		let target = "";
		while (cursor < source.length && !/[\s;&|]/.test(source.charAt(cursor))) {
			target += source.charAt(cursor);
			cursor++;
		}
		i = cursor - 1;

		const bare = target.replace(/^["']|["']$/g, "").toLowerCase();
		if (bare === "/dev/null" || bare === "nul") continue;
		if (DEVICE_TARGET.test(bare) || bare.startsWith("\\\\.\\physicaldrive")) {
			device = true;
			continue;
		}
		writes = true;
	}

	return { writes, device };
}

function splitSegments(source: string): { segments: string[] } {
	const segments: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;

	for (let i = 0; i < source.length; i++) {
		const ch = source.charAt(i);
		const next = source.charAt(i + 1);

		if (quote === "'") {
			current += ch;
			if (ch === "'") quote = null;
			continue;
		}
		if (ch === "\\") {
			current += ch;
			if (i + 1 < source.length) {
				i++;
				current += source.charAt(i);
			}
			continue;
		}
		if (quote === '"') {
			current += ch;
			if (ch === '"') quote = null;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			current += ch;
			continue;
		}

		if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
			segments.push(current);
			current = "";
			i++;
			continue;
		}
		if (ch === "|" || ch === ";" || ch === "\n") {
			segments.push(current);
			current = "";
			continue;
		}
		if (ch === "&" && source.charAt(i - 1) !== ">" && next !== ">") {
			segments.push(current);
			current = "";
			continue;
		}
		current += ch;
	}

	segments.push(current);
	return { segments: segments.map((segment) => segment.trim()).filter((segment) => segment.length > 0) };
}

function tokenize(segment: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;
	let hasToken = false;

	for (let i = 0; i < segment.length; i++) {
		const ch = segment.charAt(i);

		if (quote === "'") {
			if (ch === "'") quote = null;
			else current += ch;
			hasToken = true;
			continue;
		}
		if (quote === '"') {
			if (ch === '"') {
				quote = null;
			} else if (ch === "\\" && i + 1 < segment.length) {
				i++;
				current += segment.charAt(i);
			} else {
				current += ch;
			}
			hasToken = true;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			hasToken = true;
			continue;
		}
		if (ch === "\\" && i + 1 < segment.length) {
			i++;
			current += segment.charAt(i);
			hasToken = true;
			continue;
		}
		if (/\s/.test(ch)) {
			if (hasToken) {
				tokens.push(current);
				current = "";
				hasToken = false;
			}
			continue;
		}
		current += ch;
		hasToken = true;
	}

	if (hasToken) tokens.push(current);
	return tokens;
}
