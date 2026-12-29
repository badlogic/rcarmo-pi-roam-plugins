import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

export type Rest = <T>(endpoint: string, method?: "PUT" | "DELETE", body?: unknown) => Promise<T>;

// Never delegate to a user's GUI, even briefly during setup. The only HTTP
// listener is a Unix socket in a new private directory for this process.
function transport(socketPath: string, key: string, signal: AbortSignal): Rest {
	return <T>(endpoint: string, method?: string, body?: unknown) =>
		new Promise<T>((resolve, reject) => {
			const req = request(
				{
					socketPath,
					path: `/rest/${endpoint}`,
					method: method ?? "GET",
					headers: { "X-API-Key": key, "Content-Type": "application/json" },
					agent: false,
					signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
				},
				(res) => {
					const parts: Buffer[] = [];
					let size = 0;
					res.on("data", (part: Buffer) => {
						size += part.length;
						if (size > 8 * 1024 * 1024) res.destroy(new Error("Syncthing response too large"));
						else parts.push(part);
					});
					res.on("error", reject);
					res.on("end", () => {
						if (!res.statusCode || res.statusCode >= 300) {
							// Never forward a raw error body from the configuration endpoint.
							const reason = Buffer.concat(parts).toString();
							const hint = /device id|deviceid|luhn|check digit/i.test(reason)
								? "Copy the full device ID from the other device and try again."
								: /folder|path/i.test(reason)
									? "Check the folder ID, path and permissions."
									: "Refresh and check the daemon settings.";
							reject(new Error(`Syncthing refused the request (${res.statusCode}). ${hint}`));
							return;
						}
						try {
							resolve(method ? undefined : JSON.parse(Buffer.concat(parts).toString()));
						} catch {
							reject(new Error("Invalid Syncthing response"));
						}
					});
				},
			);
			req.on("error", reject);
			req.end(body === undefined ? undefined : JSON.stringify(body));
		});
}

const local = join(homedir(), ".local", "bin", "syncthing");
const binary = process.env.PI_SYNCTHING_BIN || (existsSync(local) ? local : "syncthing");
// Do not inherit STGUI*, proxy settings or Pi's credentials.
const env = { HOME: homedir(), PATH: process.env.PATH };
export async function profile(home: string, signal: AbortSignal) {
	if (!existsSync(home)) {
		const temp = await mkdtemp(`${home}-`);
		try {
			await promisify(execFile)(binary, ["generate", `--home=${temp}`], { signal, env, timeout: 15000 });
			const file = join(temp, "config.xml");
			let xml = await readFile(file, "utf8");
			if (xml.includes("\n    <folder ")) throw new Error("Unexpected default folder");
			for (const option of ["globalAnnounceEnabled", "relaysEnabled", "natEnabled", "crashReportingEnabled"]) {
				const tag = `<${option}>true</${option}>`;
				if (!xml.includes(tag)) throw new Error("Unsupported Syncthing configuration");
				xml = xml.replace(tag, `<${option}>false</${option}>`);
			}
			await writeFile(file, xml);
			await rename(temp, home);
		} finally {
			await rm(temp, { recursive: true, force: true });
		}
	}
	const key = /<apikey>([a-zA-Z0-9]+)<\/apikey>/.exec(await readFile(join(home, "config.xml"), "utf8"))?.[1];
	if (!key) throw new Error("Missing API key");
	return key;
}

export class Daemon {
	private client?: Rest;
	private problem = "Syncthing is starting. Retry shortly.";
	readonly request: Rest = (...args) => {
		if (!this.client) throw new Error(this.problem);
		return this.client(...args);
	};
	async run(dataDir: string, signal: AbortSignal) {
		const home = join(dataDir, "rcarmo.syncthing");
		while (!signal.aborted) {
			let dir: string | undefined;
			try {
				await mkdir(dataDir, { recursive: true });
				const key = await profile(home, signal);
				dir = await mkdtemp(join(tmpdir(), "pi-st-"));
				const socket = join(dir, "api");
				signal.throwIfAborted();
				const child = spawn(
					binary,
					[
						"serve",
						`--home=${home}`,
						`--gui-address=unix://${socket}`,
						"--no-browser",
						"--no-upgrade",
						"--no-restart",
					],
					{ env, stdio: "ignore" },
				);
				const exited = new Promise<void>((resolve) => {
					child.once("error", () => resolve());
					child.once("close", () => resolve());
				});
				const stop = () => {
					child.kill("SIGTERM");
				};
				signal.addEventListener("abort", stop, { once: true });
				try {
					const rest = transport(socket, key, signal);
					const ended = exited.then(() => true);
					for (let attempt = 0; attempt < 100 && !signal.aborted; attempt++) {
						if (await Promise.race([ended, delay(100, false)])) break;
						try {
							await rest("system/ping");
							this.client = rest;
							break;
						} catch {
							/* The listener opens after the database. */
						}
					}
					if (!this.client) stop();
					await exited;
				} finally {
					this.client = undefined;
					signal.removeEventListener("abort", stop);
				}
			} catch {
				/* Child output can include identifiers or credentials. */
			} finally {
				if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
			}
			this.problem =
				"Syncthing is unavailable. Check the Syncthing 2 binary, profile permissions and free space. Retrying every 15 seconds.";
			await delay(15000, undefined, { signal }).catch(() => undefined);
		}
	}
}
