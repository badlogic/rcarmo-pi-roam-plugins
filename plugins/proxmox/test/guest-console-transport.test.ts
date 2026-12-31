import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { it } from "node:test";
import type { SavedConnectionDispatch } from "../../../shared/saved-connection/guard.server.ts";
import type { ProxmoxLowLevelRequest } from "../client.ts";
import { createGuestConsoles } from "../guest-console.server.ts";
import { openGuestConsoleTransport } from "../guest-console-transport.server.ts";

const auth = {
	baseUrl: "https://pve.example.invalid:8006/api2/json",
	tokenId: "fixture@pve!standin",
	secret: "fake-not-a-real-credential-00000000",
	allowInsecureTls: false,
	readOnly: false,
	allowDestructive: true,
};
const target = { node: "fixture-node", type: "qemu", vmid: 117, serial: "serial2" } as const;
const ticket = "PVEVNC:fixture-ticket";
const dispatch: SavedConnectionDispatch = async (start, approve) => {
	await approve?.();
	return start();
};

class Socket extends EventEmitter {
	readyState = 1;
	bufferedAmount = 0;
	readonly sent: Buffer[] = [];
	readonly #accept: boolean;
	constructor(accept: boolean) {
		super();
		this.#accept = accept;
		queueMicrotask(() => this.emit("open"));
	}
	send(data: Buffer | string, callback: (error?: Error) => void) {
		this.sent.push(Buffer.from(data));
		if (this.sent.length === 1)
			queueMicrotask(() => {
				this.emit("message", Buffer.from(this.#accept ? "O" : "UNAUTHORISED"));
				this.emit("message", Buffer.from("Kfixture output"));
			});
		callback();
	}
	terminate() {
		this.readyState = 3;
		this.emit("close");
	}
}

it("uses the fixed termproxy and websocket routes, then forwards keyboard bytes and resize without login input", async () => {
	const requests: ProxmoxLowLevelRequest[] = [];
	const output: string[] = [];
	let socket: Socket | undefined;
	let editable = true;
	const wire = await openGuestConsoleTransport({
		auth,
		target,
		dispatch,
		signal: new AbortController().signal,
		approve: async () => {
			if (!editable) throw new Error("Synthetic Edit revoked");
		},
		output: (bytes) => {
			output.push(Buffer.from(bytes).toString());
			return true;
		},
		transport: async (req) => {
			requests.push(req);
			return { status: 200, bodyText: JSON.stringify({ data: { user: auth.tokenId, ticket, port: 5902 } }) };
		},
		dial: (url, header) => {
			assert.equal(url.origin, "wss://pve.example.invalid:8006");
			assert.equal(url.pathname, "/api2/json/nodes/fixture-node/qemu/117/vncwebsocket");
			assert.deepEqual(Object.fromEntries(url.searchParams), { port: "5902", vncticket: ticket });
			assert.equal(header, `PVEAPIToken=${auth.tokenId}=${auth.secret}`);
			socket = new Socket(true);
			return socket;
		},
	});
	try {
		assert.ok(socket);
		assert.deepEqual(socket.sent.map(String), [`${auth.tokenId}:${ticket}\n`]);
		assert.deepEqual(output, ["fixture output"]);
		assert.equal(requests.length, 1);
		assert.equal(requests[0]!.method, "POST");
		assert.equal(new URL(requests[0]!.url).pathname, "/api2/json/nodes/fixture-node/qemu/117/termproxy");
		assert.equal(requests[0]!.body, "serial=serial2");
		await wire.input(Buffer.from("é\x03"));
		await wire.resize(90, 31);
		assert.deepEqual(socket.sent.slice(1).map(String), ["0:3:é\x03", "1:90:31:"]);
		editable = false;
		await assert.rejects(wire.input(Buffer.from("refused")), /console is unavailable/);
		await wire.closed;
		assert.equal(socket.sent.length, 3);
	} finally {
		wire.close();
	}
});

it("does not upgrade on an invalid ticket and never reconnects after a refused handshake", async () => {
	let dials = 0;
	let sends = 0;
	let returnedTicket = "fixture\nnot-a-ticket";
	const connect = () =>
		openGuestConsoleTransport({
			auth,
			target: { type: "lxc", vmid: 101, node: "fixture" },
			dispatch,
			signal: new AbortController().signal,
			approve: async () => {},
			output: () => {
				throw new Error("refused console must not expose output");
			},
			transport: async (req) => {
				sends++;
				assert.equal(new URL(req.url).pathname, "/api2/json/nodes/fixture/lxc/101/termproxy");
				assert.equal(req.body, undefined);
				return {
					status: 200,
					bodyText: JSON.stringify({ data: { user: auth.tokenId, ticket: returnedTicket, port: 5902 } }),
				};
			},
			dial: () => {
				dials++;
				return new Socket(false);
			},
		});
	await assert.rejects(connect(), /console is unavailable/);
	assert.equal(dials, 0);
	returnedTicket = ticket;
	await assert.rejects(connect(), /console is unavailable/);
	assert.equal(dials, 1);
	assert.equal(sends, 2);
});

it("disconnects instead of buffering unbounded console output", async () => {
	let socket: Socket | undefined;
	let acceptOutput = true;
	const wire = await openGuestConsoleTransport({
		auth,
		target,
		dispatch,
		signal: new AbortController().signal,
		approve: async () => {},
		output: () => acceptOutput,
		transport: async () => ({
			status: 200,
			bodyText: JSON.stringify({ data: { user: auth.tokenId, ticket, port: 5902 } }),
		}),
		dial: () => {
			socket = new Socket(true);
			return socket;
		},
	});
	assert.ok(socket);
	acceptOutput = false;
	socket.emit("message", Buffer.from("overflow"));
	await wire.closed;
	assert.equal(socket.readyState, 3);
});

it("keeps console output and disconnect scoped to the exact person, workspace, cluster and handle", async () => {
	const sessions = createGuestConsoles();
	const scope = { actor: "owner", workspace: "workspace-a", cluster: "pve-a" };
	let closed = false;
	const closedSignal = Promise.withResolvers<void>();
	const id = await sessions.open(scope, undefined, async (signal, output, publish) => {
		assert.equal(output(Buffer.from([0x00, 0x7f, 0xff])), true);
		assert.equal(output(Buffer.alloc(256 * 1024)), false);
		publish({
			closed: closedSignal.promise,
			close() {
				closed = true;
				closedSignal.resolve();
			},
			input: async () => {},
			resize: async () => {},
		});
		await closedSignal.promise;
		assert.equal(signal.aborted, true);
	});
	for (const other of [{ actor: "other" }, { workspace: "workspace-b" }, { cluster: "pve-b" }]) {
		const wrong = { ...scope, ...other };
		assert.deepEqual(sessions.read(wrong, id), { closed: true, output: "" });
		assert.throws(() => sessions.wire(wrong, id), /guest console unavailable/);
		sessions.close(wrong, id);
		assert.equal(closed, false);
	}
	assert.deepEqual(sessions.read(scope, id), { closed: false, output: "AH//" });
	assert.deepEqual(sessions.read(scope, id), { closed: false, output: "" });
	sessions.close(scope, id);
	await closedSignal.promise;
	assert.equal(closed, true);
	assert.deepEqual(sessions.read(scope, id), { closed: true, output: "" });
});

it("does not publish an open console after caller cancellation", async () => {
	const sessions = createGuestConsoles();
	const scope = { actor: "owner", workspace: "workspace-a", cluster: "pve-a" };
	const cancel = new AbortController();
	const captured = Promise.withResolvers<void>();
	const late = Promise.withResolvers<void>();
	const closed = Promise.withResolvers<void>();
	const pending = sessions.open(scope, cancel.signal, async (_signal, _output, publish) => {
		captured.resolve();
		await late.promise;
		publish({ closed: closed.promise, close: closed.resolve, input: async () => {}, resize: async () => {} });
	});
	const refused = assert.rejects(pending, /stopped by person/);
	await captured.promise;
	cancel.abort(new Error("stopped by person"));
	await refused;
	late.resolve();
	await closed.promise;
});
