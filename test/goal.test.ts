import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { canRunRound, createGoal, goalRoundPrompt, isGoalState } from "../src/goal/index.ts";
import { createMockProvider } from "../src/provider/mock.ts";
import { SessionStore } from "../src/session/index.ts";
import { AssayRuntime } from "../src/runtime.ts";

let cwd: string;

before(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "assay-goal-"));
});

after(async () => {
	await fs.rm(cwd, { recursive: true, force: true });
});

test("goal: round prompt carries the objective, round and cap", () => {
	const goal = createGoal("ship the migration", 10);
	const prompt = goalRoundPrompt(goal);
	assert.match(prompt, /^<goal_round objective="ship the migration" round="1" max="10">/);
	assert.match(prompt, /Goal tool/);
	assert.match(prompt, /Do not stop without one of those calls/);
});

test("goal: continuation needs an active, armed goal below the cap", () => {
	const goal = createGoal("x", 2);
	assert.equal(canRunRound(goal, false), false, "disarmed");
	assert.equal(canRunRound(goal, true), true);
	assert.equal(canRunRound({ ...goal, phase: "paused" }, true), false);
	assert.equal(canRunRound({ ...goal, roundsStarted: 2 }, true), false);
	assert.equal(canRunRound(undefined, true), false);
	assert.equal(isGoalState({ id: "x", objective: "y", phase: "active", roundsStarted: 0, maxRounds: 1, revision: 0 }), true);
	assert.equal(isGoalState({ id: "x" }), false);
});

test("goal: the session keeps the latest snapshot", async () => {
	const store = SessionStore.create(cwd);
	store.setGoal(createGoal("first objective", 5));
	store.setGoal({ ...createGoal("second objective", 5), roundsStarted: 2 });

	const reopened = SessionStore.open(store.id, cwd);
	const goal = reopened.goal();
	assert.equal(goal?.objective, "second objective");
	assert.equal(goal?.roundsStarted, 2);
});

test("goal: runtime reserves rounds, stops at the cap, and completes", async () => {
	const provider = createMockProvider([{ text: "unused" }]);
	const runtime = await AssayRuntime.create({
		cwd,
		renderer: { handle() {} },
		ask: async () => true,
		settings: { model: `${provider.id}:mock-1`, permissions: { mode: "bypass" } },
		session: SessionStore.create(cwd),
	});

	runtime.startGoal("ship it", 2);
	assert.equal(runtime.goalView()?.roundsStarted, 0);

	const first = runtime.nextGoalRound();
	assert.equal(first?.round, 1);
	assert.equal(runtime.goalView()?.roundsStarted, 1);

	const second = runtime.nextGoalRound();
	assert.equal(second?.round, 2);
	assert.equal(runtime.goalView()?.roundsStarted, 2);

	assert.equal(runtime.nextGoalRound(), undefined, "cap reached");
	assert.equal(runtime.goalView()?.phase, "blocked");
	assert.match(runtime.goalView()?.blocker ?? "", /round-limit/);

	runtime.completeGoal("done");
	assert.equal(runtime.goalView()?.phase, "complete");
	assert.equal(runtime.nextGoalRound(), undefined);
});

test("goal: a Goal(complete) tool call closes the objective", async () => {
	const provider = createMockProvider([
		{ text: "", toolCalls: [{ name: "Goal", arguments: { status: "complete", summary: "all green" } }] },
		{ text: "Finished the objective." },
	]);
	const runtime = await AssayRuntime.create({
		cwd,
		renderer: { handle() {} },
		ask: async () => true,
		settings: { model: `${provider.id}:mock-1`, permissions: { mode: "bypass" } },
		session: SessionStore.create(cwd),
	});

	runtime.startGoal("make the suite green", 8);
	const round = runtime.nextGoalRound();
	assert.ok(round);
	const result = await runtime.submit(round.prompt, { source: "goal" });

	assert.equal(runtime.goalView()?.phase, "complete");
	assert.equal(runtime.goalView()?.summary, "all green");
	assert.equal(runtime.nextGoalRound(), undefined);
	assert.match(result.text, /Finished the objective/);
});
