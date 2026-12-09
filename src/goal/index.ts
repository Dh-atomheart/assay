/**
 * A persisted objective for the current session.
 *
 * One goal per session. It survives turns and restarts, but automatic
 * continuation is process-local: a goal loaded from disk is disarmed until a
 * human resumes it. That is the safety property borrowed from DeepSeek
 * Harness — a resumed session never starts spending tokens on its own.
 */

import { randomUUID } from "node:crypto";

export const DEFAULT_GOAL_ROUNDS = 256;

export type GoalPhase = "active" | "paused" | "blocked" | "complete";

export interface GoalState {
	id: string;
	objective: string;
	phase: GoalPhase;
	/** Rounds that actually entered the transcript. */
	roundsStarted: number;
	maxRounds: number;
	blocker?: string;
	summary?: string;
	revision: number;
	createdAt: number;
	updatedAt: number;
}

export function createGoal(objective: string, maxRounds = DEFAULT_GOAL_ROUNDS, now = Date.now()): GoalState {
	return {
		id: randomUUID(),
		objective: objective.trim(),
		phase: "active",
		roundsStarted: 0,
		maxRounds: Math.max(1, Math.floor(maxRounds)),
		revision: 0,
		createdAt: now,
		updatedAt: now,
	};
}

export function isGoalState(value: unknown): value is GoalState {
	if (typeof value !== "object" || value === null) return false;
	const goal = value as Partial<GoalState>;
	return (
		typeof goal.id === "string" &&
		typeof goal.objective === "string" &&
		typeof goal.phase === "string" &&
		["active", "paused", "blocked", "complete"].includes(goal.phase) &&
		typeof goal.roundsStarted === "number" &&
		typeof goal.maxRounds === "number" &&
		typeof goal.revision === "number"
	);
}

/** Whether the driver may start another round right now. */
export function canRunRound(goal: GoalState | undefined, armed: boolean): boolean {
	if (goal === undefined || !armed) return false;
	return goal.phase === "active" && goal.roundsStarted < goal.maxRounds;
}

/** The user-role message that opens one automatic round. */
export function goalRoundPrompt(goal: GoalState): string {
	const objective = JSON.stringify(goal.objective);
	const round = goal.roundsStarted + 1;
	return [
		`<goal_round objective=${objective} round="${round}" max="${goal.maxRounds}">`,
		"Continue working toward the objective above. The workspace, the filesystem, and earlier tool results are the authority — do not assume work you cannot verify.",
		`You have at most ${goal.maxRounds - goal.roundsStarted} goal rounds left.`,
		'End this round by calling the Goal tool: status="complete" with a one-line summary when the objective is actually met, or status="blocked" with a concrete blocker when it cannot proceed without a human.',
		"Do not stop without one of those calls.",
		"</goal_round>",
	].join("\n");
}
