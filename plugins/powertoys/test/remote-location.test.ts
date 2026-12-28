import assert from "node:assert/strict";
import { it } from "node:test";

import { remoteLocationOf } from "../remote-location.ts";

const rows = [
	{ machine: "device-1", name: "This device" },
	{ machine: "hydra-1", name: "build-box" },
];

it("badges a remote machine by name", () => {
	assert.deepEqual(remoteLocationOf("hydra-1", "device-1", rows), {
		kind: "remote",
		machine: "hydra-1",
		name: "build-box",
	});
});

it("does not badge This device", () => {
	assert.deepEqual(remoteLocationOf("device-1", "device-1", rows), { kind: "local" });
});

it("stays unknown while loading or nowhere", () => {
	assert.deepEqual(remoteLocationOf(undefined, "device-1", rows), { kind: "unknown" });
	assert.deepEqual(remoteLocationOf("hydra-1", undefined, rows), { kind: "unknown" });
});

it("badges an unnamed remote machine without a name", () => {
	assert.deepEqual(remoteLocationOf("gone-1", "device-1", rows), {
		kind: "remote",
		machine: "gone-1",
		name: undefined,
	});
	assert.deepEqual(remoteLocationOf("hydra-1", "device-1", undefined), {
		kind: "remote",
		machine: "hydra-1",
		name: undefined,
	});
});
