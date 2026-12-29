import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Change, Folder, Offer, Snapshot } from "./contract.ts";
import type { Rest } from "./daemon.ts";

type Device = {
	addresses: string[];
	autoAcceptFolders: boolean;
	introducer: boolean;
	deviceID: string;
	name: string;
	paused: boolean;
};
type Directory = {
	id: string;
	label: string;
	path: string;
	type: Folder["direction"];
	paused: boolean;
	devices: { deviceID: string }[];
	versioning: { type: string; params: Record<string, string> };
};
type Config = {
	devices: Device[];
	folders: Directory[];
	options: {
		listenAddresses: string[];
		globalAnnounceEnabled: boolean;
		localAnnounceEnabled: boolean;
		relaysEnabled: boolean;
		natEnabled: boolean;
		maxSendKbps: number;
		maxRecvKbps: number;
	};
	defaults: { device: Device; folder: Directory };
};
type Offers = Record<
	string,
	{ offeredBy: Record<string, { label: string; receiveEncrypted?: boolean; remoteEncrypted?: boolean }> }
>;
type Status = { state: string; needTotalItems: number; errors: number; error?: string };
function revision(config: Config) {
	return createHash("sha256").update(JSON.stringify(config)).digest("hex");
}
function contains(parent: string, path: string) {
	const d = relative(parent, path);
	return !isAbsolute(d) && d !== ".." && !d.startsWith(`..${sep}`);
}
function conflict(): never {
	throw new Error(
		"Configuration or invitation changed. Your draft was not saved. Compare it with the refreshed list and reopen to edit.",
	);
}
function peerAddresses(raw = "") {
	const address = raw.trim();
	if (!address) return ["dynamic"];
	if (
		!/^tcp:\/\/(?:[a-zA-Z0-9.-]+|\[[a-fA-F0-9:]+\]):[0-9]{1,5}$/.test(address) ||
		Number(address.split(":").at(-1)) < 1 ||
		Number(address.split(":").at(-1)) > 65535
	)
		throw new Error("Use a TCP address with a host and port, for example tcp://studio.local:22000.");
	return [address, "dynamic"];
}
function validateID(id: string) {
	if (!/^[A-Z2-7]{7}(-[A-Z2-7]{7}){7}$/.test(id))
		throw new Error("Use the complete Syncthing device ID, including hyphens.");
}
function versioning(f: Folder) {
	const params: Record<string, string> = {};
	if (f.policy === "staggered") params.maxAge = String(f.days * 86400);
	if (f.policy === "simple" || f.policy === "trashcan") params.cleanoutDays = String(f.days);
	if (f.policy === "simple") params.keep = String(f.keep);
	return { type: f.policy === "off" ? "" : f.policy, params };
}
function display(f: Directory, root: string, localID: string): Folder {
	const { type, params } = f.versioning;
	if (type !== "" && type !== "trashcan" && type !== "simple" && type !== "staggered")
		throw new Error("Unsupported versioning in the managed profile.");
	if (!contains(root, f.path))
		throw new Error("The saved folders do not match the configured sync root. Restore the original root.");
	return {
		id: f.id,
		label: f.label,
		path: relative(root, f.path),
		peers: f.devices.map((d) => d.deviceID).filter((id) => id !== localID),
		direction: f.type,
		policy: type || "off",
		days: type === "staggered" ? Math.ceil(Number(params.maxAge ?? 0) / 86400) : Number(params.cleanoutDays ?? 0),
		keep: Number(params.keep ?? 5),
	};
}

export class Manager {
	private tail = Promise.resolve();
	private rest: Rest;
	readonly root: string;
	private dataDir: string;
	constructor(rest: Rest, root: string, dataDir: string) {
		this.rest = rest;
		this.root = root;
		this.dataDir = dataDir;
	}
	async browse(path: string) {
		const refused = () =>
			new Error(`Choose a directory below ${this.root} without symbolic links, hidden or parent components.`);
		if (
			!isAbsolute(this.root) ||
			this.root !== resolve(this.root) ||
			contains(this.root, this.dataDir) ||
			contains(this.dataDir, this.root)
		)
			throw refused();
		if (
			path !== "" &&
			path.split("/").some((s) => !s || s.startsWith(".") || s.trim() !== s || /[\p{Cc}\\]/u.test(s))
		)
			throw refused();
		const absolute = join(this.root, path);
		// Validate the deepest existing ancestor on a first run without creating
		// the directory. Syncthing creates the configured folder after approval.
		for (let ancestor = this.root; ; ancestor = dirname(ancestor)) {
			const stat = await lstat(ancestor).catch((e) => {
				if (e.code !== "ENOENT") throw refused();
				return undefined;
			});
			if (stat) {
				if (!stat.isDirectory() || (await realpath(ancestor)) !== ancestor) throw refused();
				if (ancestor !== this.root) return { absolute, entries: 0, directories: [] };
				break;
			}
			if (ancestor === dirname(ancestor)) throw refused();
		}
		let current = this.root;
		for (const segment of path ? path.split("/") : []) {
			current = join(current, segment);
			const stat = await lstat(current).catch((e) => {
				if (e.code !== "ENOENT") throw refused();
				return undefined;
			});
			if (!stat) return { absolute, entries: 0, directories: [] };
			if (!stat.isDirectory() || stat.isSymbolicLink()) throw refused();
		}
		const entries = await readdir(absolute, { withFileTypes: true });
		return {
			absolute,
			entries: entries.length,
			directories: entries
				.filter((e) => e.isDirectory() && !e.name.startsWith("."))
				.map((e) => e.name)
				.sort(),
		};
	}
	private async requests() {
		const [devices, folders] = await Promise.all([
			this.rest<Record<string, { name: string }>>("cluster/pending/devices"),
			this.rest<Offers>("cluster/pending/folders"),
		]);
		const pending = Object.entries(devices).map(([id, d]) => ({ id, name: (d.name || "").slice(0, 256) }));
		const offers: Offer[] = Object.entries(folders).flatMap(([id, f]) =>
			Object.entries(f.offeredBy).map(([device, d]) => ({
				id,
				device,
				label: (d.label || "").slice(0, 256),
				encrypted: !!(d.receiveEncrypted || d.remoteEncrypted),
			})),
		);
		return { pending, offers };
	}
	async status(): Promise<Snapshot> {
		const [config, { myID: localID }, { version }, { connections }, requests] = await Promise.all([
			this.rest<Config>("config"),
			this.rest<{ myID: string }>("system/status"),
			this.rest<{ version: string }>("system/version"),
			this.rest<{ connections: Record<string, { connected: boolean }> }>("system/connections"),
			this.requests(),
		]);
		const opt = config.options;
		const folders: Snapshot["folders"] = [];
		for (const f of config.folders) {
			const folder = display(f, this.root, localID);
			let status: Status = { state: "unknown", needTotalItems: 0, errors: 0 };
			if (!f.paused) {
				try {
					status = await this.rest<Status>(`db/status?folder=${encodeURIComponent(f.id)}`);
				} catch {
					/* A new folder may still be starting. */
				}
			}
			const completion: Snapshot["folders"][number]["completion"] = [];
			if (!f.paused)
				for (const id of folder.peers) {
					if (!connections[id]?.connected) {
						completion.push({ id, state: "offline", percent: 0 });
						continue;
					}
					try {
						const result = await this.rest<{ remoteState: string; completion: number }>(
							`db/completion?folder=${encodeURIComponent(f.id)}&device=${encodeURIComponent(id)}`,
						);
						completion.push({
							id,
							state: result.remoteState ?? "unknown",
							percent: Math.floor(result.completion ?? 0),
						});
					} catch {
						completion.push({ id, state: "unknown", percent: 0 });
					}
				}
			folders.push({
				completion,
				folder,
				paused: f.paused,
				state: status.state ?? "unknown",
				needed: status.needTotalItems ?? 0,
				errors: status.errors ?? 0,
				error: status.error ?? "",
			});
		}
		return {
			revision: revision(config),
			localID,
			version,
			listen: opt.listenAddresses
				.map((address) => (address === "default" ? "tcp://0.0.0.0:22000" : address))
				.filter((address) => address.startsWith("tcp://")),
			root: this.root,
			...requests,
			settings: {
				name: config.devices.find((d) => d.deviceID === localID)?.name ?? "",
				local: opt.localAnnounceEnabled,
				global: opt.globalAnnounceEnabled,
				relays: opt.relaysEnabled,
				nat: opt.natEnabled,
				upload: opt.maxSendKbps,
				download: opt.maxRecvKbps,
			},
			peers: config.devices
				.filter((d) => d.deviceID !== localID)
				.map((d) => ({
					peer: { id: d.deviceID, name: d.name, address: d.addresses.find((a) => a.startsWith("tcp://")) ?? "" },
					paused: d.paused,
					connected: !!connections[d.deviceID]?.connected,
				})),
			folders,
		};
	}
	// One writer across every pane and preferences instance. Always preserve
	// unexposed Syncthing settings and compare against the original draft.
	apply(expected: string, change: Change) {
		const result = this.tail.then(() => this.save(expected, change));
		this.tail = result.catch(() => undefined);
		return result;
	}
	private async save(expected: string, c: Change) {
		const config = await this.rest<Config>("config");
		if (expected !== revision(config)) conflict();
		const { myID } = await this.rest<{ myID: string }>("system/status");
		const local = config.devices.find((d) => d.deviceID === myID);
		if (!local) conflict();
		switch (c.kind) {
			case "dismiss": {
				const device = encodeURIComponent(c.device);
				await this.rest(
					c.folder
						? `cluster/pending/folders?folder=${encodeURIComponent(c.folder)}&device=${device}`
						: `cluster/pending/devices?device=${device}`,
					"DELETE",
				);
				return;
			}
			case "settings": {
				const s = c.settings;
				if (!s.name.trim()) throw new Error("Enter a device name.");
				local.name = s.name.trim();
				Object.assign(config.options, {
					globalAnnounceEnabled: s.global,
					localAnnounceEnabled: s.local,
					relaysEnabled: s.relays,
					natEnabled: s.nat,
					maxSendKbps: s.upload,
					maxRecvKbps: s.download,
				});
				break;
			}
			case "peer": {
				const { id, name } = c.peer;
				const addresses = peerAddresses(c.peer.address);
				validateID(id);
				if (id === myID) throw new Error("Enter the other device’s ID.");
				const existing = config.devices.find((d) => d.deviceID === id);
				if (c.source === "edit") {
					if (!existing) conflict();
					existing.name = name.trim();
					existing.addresses = addresses;
				} else {
					if (existing) throw new Error("Already paired with this device.");
					if (c.source === "pending" && !(await this.requests()).pending.some((d) => d.id === id)) conflict();
					config.devices.push({
						...config.defaults.device,
						addresses,
						deviceID: id,
						name: name.trim(),
						paused: false,
						autoAcceptFolders: false,
						introducer: false,
					});
				}
				break;
			}
			case "folder": {
				const f = c.folder;
				if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(f.id) || !f.path)
					throw new Error("Choose a path and a folder ID using letters, digits, dots, underscores or hyphens.");
				const existing = config.folders.find((d) => d.id === f.id);
				if (c.source === "new" && existing)
					throw new Error("Folder ID in use. Edit the existing folder to share it.");
				if (c.source === "edit" && !existing) conflict();
				if (c.source === "offer") {
					const offer = (await this.requests()).offers.find((o) => o.id === f.id && o.device === c.from);
					if (!offer || offer.encrypted || !f.peers.includes(offer.device)) conflict();
				}
				if (
					new Set(f.peers).size !== f.peers.length ||
					f.peers.some((id) => id === myID || !config.devices.some((d) => d.deviceID === id))
				)
					conflict();
				const { absolute, entries } = await this.browse(f.path);
				if (existing ? existing.path !== absolute : entries !== c.entries)
					throw new Error("The destination changed. Review its current contents before saving.");
				if (
					config.folders.some((d) => d !== existing && (contains(d.path, absolute) || contains(absolute, d.path)))
				)
					throw new Error("Choose a directory that does not overlap another sync folder.");
				const base = existing ?? config.defaults.folder;
				const next = {
					...base,
					id: f.id,
					label: f.label.trim(),
					path: absolute,
					type: f.direction,
					devices: [myID, ...f.peers].map(
						(deviceID) => base.devices.find((d) => d.deviceID === deviceID) ?? { deviceID },
					),
					versioning: { ...base.versioning, ...versioning(f) },
				};
				if (existing) Object.assign(existing, next);
				else {
					await mkdir(this.root, { recursive: true, mode: 0o700 });
					if ((await realpath(this.root)) !== this.root)
						throw new Error("The sync root changed. Review the destination again.");
					config.folders.push(next);
				}
				break;
			}
			case "control": {
				if (c.target === "peer" && c.id === myID) conflict();
				const target =
					c.target === "folder"
						? config.folders.find((f) => f.id === c.id)
						: config.devices.find((d) => d.deviceID === c.id);
				if (!target) conflict();
				if (c.action !== "remove") target.paused = c.action === "pause";
				else if (c.target === "folder") config.folders = config.folders.filter((f) => f.id !== c.id);
				else {
					config.devices = config.devices.filter((d) => d.deviceID !== c.id);
					for (const f of config.folders) f.devices = f.devices.filter((d) => d.deviceID !== c.id);
				}
				break;
			}
		}
		await this.rest("config", "PUT", config);
	}
}
