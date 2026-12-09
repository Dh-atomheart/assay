import assert from "node:assert/strict";
import { test } from "node:test";
import { MessageQueue } from "../src/core/queue.ts";

test("queue: priority beats arrival order, FIFO within a priority", () => {
	let now = 0;
	const queue = new MessageQueue(() => (now += 1));
	queue.enqueue("later first", "later");
	queue.enqueue("next first");
	queue.enqueue("now first", "now");
	queue.enqueue("next second");

	assert.deepEqual(
		queue.list().map((item) => item.text),
		["now first", "next first", "next second", "later first"],
	);
	assert.equal(queue.size, 4);
});

test("queue: drain empties in delivery order", () => {
	const queue = new MessageQueue(() => 1);
	queue.enqueue("a");
	queue.enqueue("b", "now");
	const drained = queue.drain();
	assert.deepEqual(drained.map((item) => item.text), ["b", "a"]);
	assert.equal(queue.size, 0);
});

test("queue: items are removable by shown position and the rest keep order", () => {
	const queue = new MessageQueue(() => 1);
	queue.enqueue("a");
	queue.enqueue("b");
	queue.enqueue("c");

	const removed = queue.removeAt(2);
	assert.equal(removed?.text, "b");
	assert.deepEqual(queue.list().map((item) => item.text), ["a", "c"]);
	assert.equal(queue.removeAt(9), undefined);
	assert.equal(queue.clear(), 2);
	assert.equal(queue.size, 0);
});

test("queue: drainOf takes only the requested priorities", () => {
	const queue = new MessageQueue(() => 1);
	queue.enqueue("steer one", "next");
	queue.enqueue("held one", "later");
	queue.enqueue("urgent", "now");

	const steering = queue.drainOf(["now", "next"]);
	assert.deepEqual(steering.map((item) => item.text), ["urgent", "steer one"]);
	assert.deepEqual(queue.list().map((item) => item.text), ["held one"]);
});
