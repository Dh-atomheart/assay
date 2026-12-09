/**
 * The permission gate.
 *
 * Evaluation order is intentionally simple and predictable:
 *
 *   deny rules  →  session "always allow" rules  →  ask rules
 *                →  allow rules  →  mode default
 *
 * Deny always wins; that is the only ordering rule a user must remember.
 * Session rules sit before `ask` so that "always allow" actually stops the
 * prompting it was meant to stop. Every branch returns a reason: a denial is
 * shown to the model, and "no" without a reason just makes it retry.
 */

import type {
	PermissionDecision,
	PermissionGate,
	PermissionMode,
	PermissionRequest,
} from "../core/types.ts";
import { classifyBash, type BashClassification } from "./bash-classifier.ts";
import { assessHighRisk } from "./risk.ts";
import { matchesRule, parseRule, ruleForRequest, type PermissionRule } from "./rules.ts";
import type { ReviewVerdict } from "./reviewer.ts";

/**
 * `ask` is overloaded in the wild: settings call the confirmation-rule list
 * `ask`, while hosts call the UI prompt `ask`. TypeScript cannot have both
 * names on one object, so the union accepts either, the array is read as
 * rules, and the prompt is resolved separately (askPrompt wins when both are
 * usable). Runtime integration uses `askPrompt` + `ask` rules.
 */
export interface PermissionOptions {
	mode: PermissionMode;
	allow?: string[];
	deny?: string[];
	ask?: string[] | ((request: PermissionRequest, rule?: string) => Promise<boolean>);
	cwd: string;
	sessionId: string;
	/** UI callback. The second argument is the rule to remember for "always allow". */
	askPrompt?: (request: PermissionRequest, rule?: string) => Promise<boolean>;
	/**
	 * Model-backed reviewer used by `auto` mode. It may only widen access for
	 * low-risk calls; a denial or a failure falls back to the normal prompt.
	 */
	autoReview?: (request: PermissionRequest) => Promise<ReviewVerdict>;
	onDecision?: (request: PermissionRequest, decision: PermissionDecision) => void;
}

export interface PermissionGateWithRules extends PermissionGate {
	setMode(mode: PermissionMode): void;
	addRule(kind: "allow" | "deny", rule: string): void;
	/** Raw rule strings currently in force, in evaluation order. */
	rules: string[];
	/** Malformed rules encountered while building or extending the gate. */
	warnings: string[];
}

interface CompiledRule {
	text: string;
	rule: PermissionRule;
}

const PLAN_REASON =
	"Plan mode: only read-only tools are available. Present a plan and call ExitPlanMode.";
const EDIT_TOOLS = new Set(["Edit", "Write"]);

export function createPermissionGate(options: PermissionOptions): PermissionGateWithRules {
	const warnings: string[] = [];
	let mode = options.mode;

	const askRuleTexts = Array.isArray(options.ask) ? options.ask : [];
	const promptFn =
		options.askPrompt ?? (typeof options.ask === "function" ? options.ask : undefined);

	const denyRules = compileRules(options.deny ?? [], "deny", warnings);
	const askRules = compileRules(askRuleTexts, "ask", warnings);
	const allowRules = compileRules(options.allow ?? [], "allow", warnings);
	const sessionAllows: CompiledRule[] = [];

	function rememberAllow(text: string): void {
		if (sessionAllows.some((entry) => entry.text === text)) return;
		const rule = parseRule(text);
		if (rule.warning !== undefined) {
			warnings.push(`Could not remember rule "${text}": ${rule.warning}`);
			return;
		}
		sessionAllows.push({ text, rule });
	}

	async function prompt(
		request: PermissionRequest,
		confirmationRule?: CompiledRule,
	): Promise<PermissionDecision> {
		const suggestion = confirmationRule?.text ?? ruleForRequest(request);
		if (promptFn === undefined) {
			return {
				behavior: "deny",
				reason: `No permission prompt handler is configured; denied ${request.summary} for safety.`,
			};
		}
		let approved: boolean;
		try {
			approved = await promptFn(request, suggestion);
		} catch (error) {
			// A broken UI must fail closed, not hang or silently approve.
			return {
				behavior: "deny",
				reason: `Permission prompt failed (${messageOf(error)}); the request was denied for safety.`,
			};
		}

		if (approved) {
			// The callback only says yes/no, so an approval is the strongest
			// durable signal available: remember the exact suggested rule for
			// this session. "Always allow" then behaves as the user expects
			// without the host having to call addRule itself.
			rememberAllow(suggestion);
			return {
				behavior: "allow",
				reason:
					confirmationRule === undefined
						? `Approved by user: ${request.summary}`
						: `Approved by user (rule "${confirmationRule.text}" requires confirmation): ${request.summary}`,
				remember: { tool: request.tool, pattern: suggestion },
			};
		}
		return {
			behavior: "deny",
			reason:
				confirmationRule === undefined
					? `User denied the request: ${request.summary} The tool was not executed.`
					: `User denied the request (rule "${confirmationRule.text}" requires confirmation): ${request.summary} The tool was not executed.`,
		};
	}

	function inspect(request: PermissionRequest): {
		readOnly: boolean;
		bash: BashClassification | undefined;
	} {
		if (request.tool === "Bash") {
			const command = stringArg(request.args, "command") ?? stringArg(request.args, "cmd") ?? "";
			const bash = classifyBash(command);
			// The classifier, not the caller, decides whether bash is read-only.
			return { readOnly: bash.readOnly, bash };
		}
		return { readOnly: request.readOnly, bash: undefined };
	}

	async function decide(request: PermissionRequest): Promise<PermissionDecision> {
		const info = inspect(request);

		if (mode === "bypass") {
			return {
				behavior: "allow",
				reason: "Allowed: bypass permissions mode is active (no prompts).",
			};
		}

		if (mode === "plan") {
			if (!info.readOnly) {
				return { behavior: "deny", reason: PLAN_REASON };
			}
			const denied = firstMatch(denyRules, request);
			if (denied !== undefined) return denyDecision(denied);
			return {
				behavior: "allow",
				reason: `Allowed in plan mode: ${request.tool} is read-only.`,
			};
		}

		const denied = firstMatch(denyRules, request);
		if (denied !== undefined) return denyDecision(denied);

		const remembered = firstMatch(sessionAllows, request);
		if (remembered !== undefined) {
			return {
				behavior: "allow",
				reason: `Allowed by session permission rule "${remembered.text}".`,
			};
		}

		const needsConfirmation = firstMatch(askRules, request);
		if (needsConfirmation !== undefined) return prompt(request, needsConfirmation);

		const allowed = firstMatch(allowRules, request);
		if (allowed !== undefined) {
			return {
				behavior: "allow",
				reason: `Allowed by permission rule "${allowed.text}".`,
			};
		}

		if (mode === "acceptEdits" && EDIT_TOOLS.has(request.tool)) {
			return {
				behavior: "allow",
				reason: `Allowed automatically in acceptEdits mode: ${request.tool} only edits files.`,
			};
		}

		if (info.readOnly) {
			if (info.bash !== undefined) {
				return {
					behavior: "allow",
					reason: `Allowed: bash command is read-only (${info.bash.reason})`,
				};
			}
			return {
				behavior: "allow",
				reason: `Allowed: ${request.tool} is read-only.`,
			};
		}

		if (mode === "auto") {
			// `auto` trusts the agent. Only the short high-risk list comes back
			// to the human; deny rules and ask rules were already applied.
			const finding = assessHighRisk(request);
			if (finding !== undefined) {
				request.note = `auto mode: high risk — ${finding.reason}`;
				return prompt(request);
			}
			return {
				behavior: "allow",
				reason: `Allowed automatically: auto mode trusts the agent with ${request.summary}`,
			};
		}

		if (mode === "review") {
			if (options.autoReview === undefined) return prompt(request);
			let verdict: ReviewVerdict;
			try {
				verdict = await options.autoReview(request);
			} catch (error) {
				verdict = {
					decision: "ask",
					risk: "medium",
					reason: `reviewer failed (${messageOf(error)})`,
				};
			}
			if (verdict.decision === "allow") {
				return {
					behavior: "allow",
					reason: `Auto review allowed a ${verdict.risk}-risk call: ${verdict.reason}`,
				};
			}
			if (verdict.decision === "deny") {
				return {
					behavior: "deny",
					reason: `Auto review denied the call: ${verdict.reason} The tool was not executed.`,
				};
			}
			// "ask" means the reviewer declined to decide; the human still can.
			// Carry the reason so the prompt can explain why it appeared.
			request.note = `auto review: ${verdict.risk} risk — ${verdict.reason}`;
			return prompt(request);
		}

		return prompt(request);
	}

	const gate: PermissionGateWithRules = {
		get mode(): PermissionMode {
			return mode;
		},

		setMode(next: PermissionMode): void {
			mode = next;
		},

		addRule(kind: "allow" | "deny", text: string): void {
			const rule = parseRule(text);
			if (rule.warning !== undefined) {
				warnings.push(`Ignoring ${kind} rule "${text}": ${rule.warning}`);
				return;
			}
			if (kind === "allow") sessionAllows.push({ text, rule });
			else denyRules.push({ text, rule });
		},

		get rules(): string[] {
			return [...denyRules, ...sessionAllows, ...askRules, ...allowRules].map(
				(entry) => entry.text,
			);
		},

		warnings,

		async check(request: PermissionRequest): Promise<PermissionDecision> {
			const decision = await decide(request);
			try {
				options.onDecision?.(request, decision);
			} catch {
				// Observers are not allowed to change a security decision.
			}
			return decision;
		},
	};

	return gate;
}

function compileRules(
	texts: readonly string[],
	label: string,
	warnings: string[],
): CompiledRule[] {
	const compiled: CompiledRule[] = [];
	for (const text of texts) {
		const rule = parseRule(text);
		if (rule.warning !== undefined) {
			warnings.push(`Ignoring ${label} rule "${text}": ${rule.warning}`);
			continue;
		}
		compiled.push({ text, rule });
	}
	return compiled;
}

function firstMatch(
	rules: readonly CompiledRule[],
	request: PermissionRequest,
): CompiledRule | undefined {
	return rules.find((entry) => matchesRule(entry.rule, request));
}

function denyDecision(entry: CompiledRule): PermissionDecision {
	return {
		behavior: "deny",
		reason: `Denied by permission rule "${entry.text}". The tool was not executed.`,
	};
}

function stringArg(args: PermissionRequest["args"], key: string): string | undefined {
	const value = args[key];
	return typeof value === "string" ? value : undefined;
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
