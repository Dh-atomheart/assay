/**
 * Which slash commands may run while the agent is busy.
 *
 * Everything else is refused rather than queued: a queued `/new` or `/goal`
 * would reach the model as literal text, which is never what the user meant.
 * Refusing keeps the input honest and tells the user to press Esc first.
 */

const REALTIME = new Set([
	"mode",
	"details",
	"queue",
	"later",
	"color",
	"status",
	"cost",
	"usage",
	"todos",
	"tasks",
	"help",
	"?",
]);

/** The command word, lowercased, without the leading slash. */
export function commandName(input: string): string | undefined {
	const trimmed = input.trim();
	if (!trimmed.startsWith("/")) return undefined;
	const [name] = trimmed.slice(1).split(/\s+/, 1);
	if (name === undefined || name === "") return undefined;
	return name.toLowerCase();
}

export function isSlashCommand(input: string): boolean {
	return commandName(input) !== undefined;
}

export function isRealtimeCommand(input: string): boolean {
	const name = commandName(input);
	return name !== undefined && REALTIME.has(name);
}
