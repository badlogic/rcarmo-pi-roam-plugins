import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/pi-roam/v1";
import { type GuestEnvBackend, qgaExecutionEnv } from "../qga-env.ts";

const unprivilegedLinux = process.platform === "linux" && process.getuid?.() !== 0;

it(
	"runs native Files and shell operations through the same bounded guest environment",
	{ skip: !unprivilegedLinux },
	async (t) => {
		const root = await mkdtemp(join(tmpdir(), "qga-env-fixture-"));
		const active = new Set<() => Promise<void>>();
		const backend: GuestEnvBackend = {
			run: async (script) => {
				const answer = spawnSync("/bin/sh", ["-c", script], { cwd: root, timeout: 5000 });
				return {
					exitCode: answer.status ?? 1,
					stdout: answer.stdout ?? Buffer.alloc(0),
					stderr: answer.stderr ?? Buffer.alloc(0),
				};
			},
			hold: async (script) => {
				const child = spawn("/bin/sh", ["-c", script], { cwd: root, stdio: "ignore" });
				const exited = new Promise((resolve) => child.once("close", resolve));
				const close = async () => {
					active.delete(close);
					child.kill("SIGTERM");
					await exited;
				};
				active.add(close);
				return { close };
			},
			close: async () => {
				await Promise.all([...active].map((close) => close()));
			},
		};
		t.after(async () => {
			await backend.close(ctx);
			await rm(root, { force: true, recursive: true });
		});
		const env = qgaExecutionEnv("fixture", root, backend);
		const original = Buffer.concat([Buffer.alloc(32_768, 0xff), Buffer.from([0, 0x80, 10])]);
		assert.deepEqual(await env.writeFile("binary.bin", original, ctx), { ok: true, value: undefined });
		const read = await env.openBinaryReader("binary.bin", { noFollow: true }, ctx);
		assert.ok(read.ok);
		await rename(join(root, "binary.bin"), join(root, "moved.bin"));
		await writeFile(join(root, "binary.bin"), "replacement");
		assert.deepEqual(await read.value.read(32_768, 3, ctx), { ok: true, value: Buffer.from([0, 0x80, 10]) });
		await read.value.close(ctx);
		assert.deepEqual(await env.readBinaryFile("moved.bin", ctx), { ok: true, value: original });
		const listing = await env.listDir(".", ctx);
		assert.ok(listing.ok);
		assert.deepEqual(listing.value.map((item) => item.name).sort(), ["binary.bin", "moved.bin"]);
		const output: string[] = [];
		const result = await env.exec(
			["/bin/sh", "-c", 'printf "%s" "$MARK"; printf "%s" "$1" >&2; exit 7', "fixture", "literal ; & argument"],
			{
				env: { MARK: "value with 'quote" },
				onOutput: (piece, _context, { stream }) => {
					output.push(`${stream}:${piece}`);
				},
			},
			ctx,
		);
		assert.deepEqual(result, { ok: true, value: { exitCode: 7 } });
		assert.deepEqual(output, ["stdout:value with 'quote", "stderr:literal ; & argument"]);
	},
);
