import { isDeepStrictEqual } from "node:util";

const PI_ENV = "@earendil-works/pi-env";
const SDK = "@earendil-works/pi-roam";

function object(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a Hydra lock object");
	return value as Record<string, unknown>;
}

function lock(text: string) {
	const { packages, workspaces, ...config } = object(Bun.JSONC.parse(text));
	if (config.lockfileVersion !== 2 || config.configVersion !== 1)
		throw new Error("Unsupported Bun lock format for Hydra");
	const rows = object(packages);
	const workspaceRows = object(workspaces);
	const root = object(workspaceRows[""]);
	const hydra = object(workspaceRows["plugins/hydra"]);
	const rootSDK = object(root.devDependencies)[SDK];
	if (typeof rootSDK !== "string" || hydra.name !== "pi-roam-hydra")
		throw new Error("Missing Hydra workspace or root SDK pin");
	return { rows, config, hydra, rootSDK };
}

/** Bun hoisted v2 lock keys are package paths; a scoped name counts as one package. */
function parent(path: string) {
	const parts = path.split("/");
	parts.length -= parts.at(-2)?.startsWith("@") ? 2 : 1;
	return parts.join("/");
}

function lookup(rows: Record<string, unknown>, scope: string, name: string): string | undefined {
	for (;;) {
		const candidate = scope ? `${scope}/${name}` : name;
		if (Object.hasOwn(rows, candidate)) return candidate;
		if (!scope) return;
		scope = parent(scope);
	}
}

/** Compare the archive's hoisted pi-env and SDK plus the SDK closure exercised
 * by the smoke/connector. Compare resolved rows on both sides, not unrelated
 * lock entries or placement of an otherwise identical transitive package. */
export function hydraLockChanged(before: string, after: string): boolean {
	const old = lock(before);
	const next = lock(after);
	if (
		!isDeepStrictEqual(old.config, next.config) ||
		!isDeepStrictEqual(old.hydra, next.hydra) ||
		old.rootSDK !== next.rootSDK
	)
		return true;
	const seen = new Set<string>();
	const changed = (a: string | undefined, b: string | undefined, required: boolean): boolean => {
		if (!a && !b) {
			if (required) throw new Error("A required Hydra dependency did not resolve in either lock");
			return false;
		}
		if (!a || !b) return true;
		const pair = JSON.stringify([a, b]);
		if (seen.has(pair)) return false;
		seen.add(pair);
		const row = old.rows[a];
		const other = next.rows[b];
		if (!Array.isArray(row) || !Array.isArray(other) || typeof row[0] !== "string" || typeof other[0] !== "string") {
			throw new Error("Unrecognised package row in the Hydra dependency closure");
		}
		if (!isDeepStrictEqual(row, other)) return true;
		const metadata = object(row[2]);
		const optional = metadata.optionalDependencies === undefined ? {} : object(metadata.optionalDependencies);
		for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
			if (metadata[field] === undefined) continue;
			for (const [name, range] of Object.entries(object(metadata[field]))) {
				if (!/^(?:@[\w.-]+\/)?[\w.-]+$/u.test(name) || typeof range !== "string")
					throw new Error("Unrecognised dependency in Hydra lock closure");
				if (
					changed(
						lookup(old.rows, a, name),
						lookup(next.rows, b, name),
						field === "dependencies" && !Object.hasOwn(optional, name),
					)
				)
					return true;
			}
		}
		return false;
	};
	for (const name of [PI_ENV, SDK]) {
		// Packaging reads these exact hoisted locations, not an arbitrary nested copy.
		if (!Object.hasOwn(old.rows, name) || !Object.hasOwn(next.rows, name))
			throw new Error(`Missing hoisted ${name} in Hydra lock`);
		if (changed(name, name, true)) return true;
	}
	return changed(lookup(old.rows, "pi-roam-hydra", SDK), lookup(next.rows, "pi-roam-hydra", SDK), true);
}
