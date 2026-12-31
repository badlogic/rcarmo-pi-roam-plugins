import {
	arr,
	bool,
	editor,
	type IdOf,
	int,
	lit,
	method,
	num,
	obj,
	oneOf,
	opt,
	Server,
	type Static,
	str,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import type { EndpointId } from "./contract.ts";
import { portainerPlugin } from "./plugin.ts";

// Verified direct mTLS with dedicated Portainer HTTP/1.1 egress only. The Make review binds the person's
// transport confirmation to the target. Stock h2 and unauthorised routes fail closed at the fixed upgrade.
export const PORTAINER_MACHINE_RELEASED: boolean = true;

const source = str<EndpointId>({ min: 1, max: 200 });
const environment = int({ min: 1, max: 2147483647 });
const discoveryPin = str({ min: 64, max: 64 });
export const MachineSelection = obj({
	source,
	environment,
	container: str({ min: 64, max: 64 }),
	verifiedHttp1: lit(true),
});
export const MachineReview = obj({
	review: str({ min: 32, max: 32 }),
	instance: str({ max: 128 }),
	engine: str({ max: 128 }),
	workload: str({ max: 128 }),
	image: str({ max: 71 }),
	user: str({ max: 21 }),
});

export const MachineMakeInput = obj({ review: str({ min: 32, max: 32 }) });
export const ContainerMachine = portainerPlugin.thing("machine", {
	implements: Machine,
	version: 1,
	make: { atLeast: editor, for: "people" },
	input: MachineMakeInput,
	ticks: {},
});
export type ContainerMachineId = IdOf<typeof ContainerMachine>;

// Visible to a person opening the Make form. The operation itself checks both grants before using any key.
export const MachineDraft = portainerPlugin.remote("machine-draft", {
	version: 1,
	params: { workspace: str<WorkspaceId>({ min: 1, max: 200 }) },
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: {
		review: method(
			obj({
				source,
				environment,
				container: str({ min: 64, max: 64 }),
				verifiedHttp1: lit(true),
				discovery: opt(discoveryPin),
			}),
			MachineReview,
		),
	},
});

// A provisioned sandbox: the person chooses source, environment and an owner-reviewed image;
// the server creates the container to the reviewed plan when the Machine is made. The sandbox
// workflow is people-only; the source endpoint has separate raw management permissions.
export const SandboxRequest = obj({
	source: str<EndpointId>({ min: 1, max: 200 }),
	environment: int({ min: 1, max: 2147483647 }),
	image: str({ min: 1, max: 255 }),
	preset: oneOf("small", "medium", "large"),
	ttlHours: num({ min: 0.25, max: 168 }),
	network: oneOf("none", "egress"),
	storage: oneOf("tmpfs", "layer"),
	docker: bool(),
	dockerConfirm: opt(str({ max: 64 })),
	user: str({ min: 3, max: 21 }),
	verifiedHttp1: lit(true),
	discovery: opt(discoveryPin),
});

export const SandboxReview = obj({
	/** Empty when preflight found problems; the person fixes them and reviews again. */
	review: str({ max: 32 }),
	instance: str({ max: 128 }),
	engine: str({ max: 128 }),
	image: str({ max: 255 }),
	imageId: str({ max: 71 }),
	preset: oneOf("small", "medium", "large"),
	summary: str({ max: 512 }),
	expiresAt: int({ min: 0 }),
	problems: arr(str({ max: 1024 })),
	warnings: arr(str({ max: 1024 })),
	compose: str({ max: 8192 }),
});

export const SandboxCleanup = obj({
	busy: bool(),
	removed: int({ min: 0 }),
	kept: int({ min: 0 }),
	blocked: int({ min: 0 }),
	manual: int({ min: 0 }),
});

// Visible to a person opening the Make form. Every method checks the person's grants first.
export const SandboxDraft = portainerPlugin.remote("sandbox-draft", {
	version: 1,
	params: { workspace: str<WorkspaceId>({ min: 1, max: 200 }) },
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: {
		review: method(SandboxRequest, SandboxReview),
		cleanup: method(obj({}), SandboxCleanup),
		reconcile: method(
			obj({ source: str<EndpointId>({ min: 1, max: 200 }), environment: int({ min: 1, max: 2147483647 }) }),
			SandboxCleanup,
		),
	},
});

const StockImageCheckRequest = obj({
	source,
	environment,
	reference: str({ min: 1, max: 255 }),
	hostPin: discoveryPin,
	verifiedHttp1: lit(true),
});
export const StockImageCheck = obj({
	confirmation: str({ min: 32, max: 32 }),
	reference: str({ max: 255 }),
	registry: str({ max: 64 }),
	manifestDigest: str({ min: 71, max: 71 }),
	engine: str({ max: 128 }),
	architecture: oneOf("amd64", "arm64"),
	environment,
	recipe: str({ max: 64 }),
	daemonDigest: str({ min: 71, max: 71 }),
	downloadBytes: int({ min: 1, max: 2147483648 }),
	expiresAt: int({ min: 0 }),
});
// A separate people-only image preparation surface. Its output never makes a Machine.
export const SandboxPreparation = portainerPlugin.remote("sandbox-preparation", {
	version: 1,
	params: { workspace: str<WorkspaceId>({ min: 1, max: 200 }) },
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: {
		check: method(StockImageCheckRequest, StockImageCheck),
		prepare: method(obj({ confirmation: str({ min: 32, max: 32 }) }), obj({ imageId: str({ min: 71, max: 71 }) })),
	},
});

export const MachineDiscovery = portainerPlugin.remote("machine-discovery", {
	version: 1,
	params: { workspace: str<WorkspaceId>({ min: 1, max: 200 }) },
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: {
		hosts: method(
			obj({ source }),
			obj({
				items: arr(
					obj({
						id: environment,
						name: str({ max: 120 }),
						issue: opt(str({ max: 500 })),
						choice: opt(discoveryPin),
					}),
				),
				limited: bool(),
			}),
		),
		bind: method(obj({ source, environment, choice: discoveryPin }), obj({ pin: discoveryPin })),
		targets: method(
			obj({ source, environment, mode: oneOf("sandbox", "enrol"), choice: discoveryPin, enginePin: discoveryPin }),
			obj({
				items: arr(obj({ id: str({ max: 71 }), name: str({ max: 140 }) })),
				limited: bool(),
				pin: discoveryPin,
			}),
		),
	},
});

export const SandboxHost = obj({
	instance: str({ min: 1, max: 128 }),
	engine: str({ min: 1, max: 128 }),
	backend: str({ min: 1, max: 300 }),
});
export type SandboxHost = Static<typeof SandboxHost>;

/** What a sandbox Machine was provisioned as; stored beside the enrolment, never agent-visible. */
export const SandboxRecord = obj({
	machine: str({ min: 1, max: 200 }),
	workspace: str({ min: 1, max: 200 }),
	source: str({ min: 1, max: 200 }),
	environment: int({ min: 1, max: 2147483647 }),
	container: str({ max: 64 }),
	// Older records have no reviewed host. Cleanup cannot use them to authorise a deletion.
	host: opt(SandboxHost),
	workload: str({ min: 36, max: 36 }),
	ownerHash: str({ min: 16, max: 16 }),
	image: str({ min: 1, max: 255 }),
	imageId: str({ max: 71 }),
	preset: oneOf("small", "medium", "large"),
	network: oneOf("none", "egress"),
	storage: oneOf("tmpfs", "layer"),
	docker: bool(),
	user: str({ min: 3, max: 21 }),
	createdBy: str({ min: 1, max: 200 }),
	createdAt: int({ min: 0 }),
	expiresAt: int({ min: 0 }),
	state: oneOf("provisioning", "active", "expired", "teardown-failed", "gone"),
});
