import { homedir } from "node:os";
import { join } from "node:path";
import { constant, contribute, defineFacet, deny, invalid } from "@earendil-works/pi-roam/v1";
import { admitOwner, ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { SyncService } from "./contract.ts";
import { Daemon } from "./daemon.ts";
import { Manager } from "./manager.ts";
import { syncthingPlugin } from "./plugin.ts";

async function call<T>(fn: () => Promise<T>) {
	try {
		return await fn();
	} catch (err) {
		throw invalid(
			"args",
			err instanceof Error && !("code" in err)
				? err.message
				: "Check daemon and sync directory permissions, then retry.",
		);
	}
}
export default defineFacet((host) => {
	const daemon = new Daemon();
	let manager: Manager | undefined;
	contribute(host, syncthingPlugin.id("daemon"), (self) => {
		const runtime = self.registry(ServerRuntime);
		self.onLive(async (ctx) => {
			if (ctx.abortSignal) await daemon.run(runtime.value.dataDir, ctx.abortSignal);
		});
	});
	host.serve(
		SyncService,
		(_params, _principal, _admitted, self) => {
			const runtime = self.registry(ServerRuntime);
			const get = () => {
				manager ??= new Manager(
					daemon.request,
					process.env.PI_SYNCTHING_ROOT || join(homedir(), "PiSync"),
					runtime.value.dataDir,
				);
				return manager;
			};
			return {
				status: () => call(() => get().status()),
				browse: ({ path }) => call(() => get().browse(path)),
				apply: async ({ revision, change }) => {
					await call(() => get().apply(revision, change));
					return { saved: true as const };
				},
			};
		},
		{
			admit: (params, principal, self) =>
				principal?.kind === "person" ? admitOwner(params, principal, self) : constant(deny("Pi owner required")),
		},
	);
});
