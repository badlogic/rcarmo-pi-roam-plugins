// roam-test: server shared/test/scheme.node.ts
// catalogue-test: server
import assert from "node:assert/strict";
import { it } from "node:test";
import {
	allow,
	constant,
	BACKGROUND_CONTEXT as context,
	type SessionId,
	type Static,
} from "@earendil-works/pi-roam/v1";
import { DESKTOP, ids, PHONE, ROOT_CONVERSATION } from "@earendil-works/pi-roam/v1/testing";
import { AddThing, type MakeState, PageView, useHostedRoute, usePageView } from "@earendil-works/pi-roam/v1/web";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { useState } from "react";
import { type FixturePage, fixturePage, standIn } from "../../../shared/test/component.ts";
import {
	EMPTY_PORTAINER_HEALTH_STATUS,
	EndpointKind,
	EndpointView,
	type PortainerEndpointSummary,
	type PortainerEnvironmentSummary,
} from "../contract.ts";
import { portainerPaneRoute } from "../contract.web.ts";
import { ContainerMachineMake } from "../machine.web.tsx";
import {
	ContainerMachine,
	MachineDiscovery,
	type MachineMakeInput,
	SandboxDraft,
	SandboxPreparation,
} from "../machine-contract.ts";
import portainerWeb, { PortainerSidePane } from "../web.tsx";

const pi = ids.workspace("pi");
const endpointA = ids.thing("source-a", EndpointKind);
const endpointB = ids.thing("source-b", EndpointKind);
const IMAGE = `sha256:${"a".repeat(64)}`;
const CONTAINER = "b".repeat(64);
const PIN = "c".repeat(64);
const EXTRA_IMAGE = `sha256:${"e".repeat(64)}`;
const hosts = [
	{ id: 1, name: "First Docker", choice: "1".repeat(64) },
	{ id: 2, name: "Second Docker", choice: "2".repeat(64) },
];
const summary: PortainerEndpointSummary = {
	baseUrlHost: "fixture.invalid",
	keyConfigured: true,
	keyHint: "",
	allowInsecureTls: false,
	readOnly: false,
	allowDestructive: true,
	status: { ...EMPTY_PORTAINER_HEALTH_STATUS, state: "connected" },
};
const options = {
	builtIns: [
		"things",
		"chrome",
		"commands",
		"preferences",
		"providers",
		"sessions",
		"transcript",
		"mentions",
		"layout",
		"coding",
		"environments",
	] as const,
	facets: [{ name: "rcarmo.portainer", facet: portainerWeb }],
	tree: {
		workspace: pi,
		kind: ids.kind("pi.things.pi"),
		name: "Home",
		things: [
			{ thing: endpointA, kind: EndpointKind.name, name: "Source A", ticks: ["use", "edit"] },
			{ thing: endpointB, kind: EndpointKind.name, name: "Source B", ticks: ["use", "edit"] },
		],
	},
};
const noWrite = async () => assert.fail("Opening a Machine form must not write");
const treeHost = ({ id, name }: (typeof hosts)[number]): PortainerEnvironmentSummary => ({
	id,
	name,
	status: "online",
	url: "tcp://fixture.invalid:2376",
	dockerVersion: "29.0.0",
	totalCpu: null,
	totalMemBytes: null,
	runningContainerCount: 1,
	stoppedContainerCount: 0,
	healthyContainerCount: 0,
	unhealthyContainerCount: 0,
	stackCount: 0,
	imageCount: 1,
	volumeCount: 0,
});

const dashboardEndpoint = standIn(EndpointKind, () => ({
	summary: () => constant(summary),
	config: () => constant({ ...summary, baseUrl: "https://fixture.invalid/api", origin: "https://fixture.invalid" }),
	overview: async (target) => ({
		summary,
		environments: hosts.map(treeHost),
		selectedEnvironmentId: target.environmentId ?? 2,
		stacks: [],
		diskUsage: null,
		warnings: [],
		containers: [
			{
				id: CONTAINER,
				shortId: CONTAINER.slice(0, 12),
				name: "Prepared app",
				image: "fixture:test",
				state: "running",
				status: "Up",
				ports: "",
				stack: null,
			},
		],
	}),
	workflow: noWrite,
	request: noWrite,
	setConnection: noWrite,
	setApiKey: noWrite,
	clearApiKey: noWrite,
	setSafety: noWrite,
	testConnection: noWrite,
}));

function DashboardFixture() {
	const page = usePageView();
	const [direct, setDirect] = useState(false);
	return (
		<main style={{ display: "flex", flexDirection: "column", height: "100dvh", minHeight: 0 }}>
			<button type="button" onClick={() => setDirect(true)}>
				Open standalone Machine form
			</button>
			{direct && (
				<AddThing
					workspace={pi}
					kind={ContainerMachine}
					start={{ kind: ContainerMachine.name }}
					onAdded={() => setDirect(false)}
					onClose={() => setDirect(false)}
				/>
			)}
			<PageView current page={page} />
		</main>
	);
}

it("opens the native Add Thing sheet with only its launching host or container selected", async (t) => {
	const page = await fixturePage(
		{
			...options,
			as: { person: ids.person("owner"), name: "Owner", owner: true },
			address: `/w/${pi}/t/${endpointA}?view=${EndpointView}`,
			serve: [
				dashboardEndpoint,
				{
					serve(host) {
						host.serve(
							MachineDiscovery,
							() => ({
								hosts: async () => ({ items: hosts, limited: false }),
								bind: async () => ({ pin: PIN }),
								targets: async (target) => {
									assert.equal(target.source, endpointA);
									assert.equal(target.environment, target.mode === "sandbox" ? 1 : 2);
									assert.equal(target.choice, hosts[target.environment - 1]?.choice);
									return {
										items:
											target.mode === "sandbox"
												? [{ id: IMAGE, name: "fixture:test" }]
												: [{ id: CONTAINER, name: "Prepared app" }],
										limited: false,
										pin: PIN,
									};
								},
							}),
							{ admit: () => constant(allow({})) },
						);
					},
				},
			],
		},
		context,
	);
	t.after(() => page.close(context));
	page.render(<DashboardFixture />);
	const { screen, user } = page;
	const close = async () => {
		await user.keyboard("{Escape}");
		await waitFor(() => assert.equal(screen.queryByRole("dialog"), null));
	};
	const sandbox = await screen.findByRole("button", { name: "Create sandbox on First Docker" });
	await page.behavior.setViewport(PHONE, "dark");
	sandbox.focus();
	await user.keyboard("{Enter}");
	const sheet = within(await screen.findByRole("dialog"));
	const image = await sheet.findByRole("combobox", { name: "Local Docker image" });
	assert.match(sheet.getByRole("combobox", { name: "Source Portainer endpoint" }).textContent ?? "", /Source A/);
	assert.match(sheet.getByRole("combobox", { name: "Docker host" }).textContent ?? "", /First Docker/);
	assert.equal(image.textContent, "Local Docker image", "even one image must be picked explicitly");
	assert.ok(sheet.getByRole<HTMLButtonElement>("button", { name: "Review sandbox" }).disabled);
	image.focus();
	await page.behavior.setViewport(PHONE, "light");
	assert.equal(document.activeElement === image, true);
	assert.match(sheet.getByRole("combobox", { name: "Docker host" }).textContent ?? "", /First Docker/);
	assert.ok(document.documentElement.scrollWidth <= window.innerWidth);
	await choose(page, "Local Docker image", `fixture:test · ${"a".repeat(12)}`);
	await user.click(sheet.getByRole("checkbox", { name: /verified that.*HTTP\/1\.1 only/ }));
	const review = sheet.getByRole<HTMLButtonElement>("button", { name: "Review sandbox" });
	await waitFor(() => assert.equal(review.disabled, false));
	const reads = () => page.log.calls.filter((call) => call.contract === MachineDiscovery.name).length;
	const beforeTemplate = reads();
	await choose(page, "Saved image template", "Nix — docker.io/nixos/nix:latest");
	assert.ok(sheet.getByText("docker.io/nixos/nix:latest", { selector: "code" }));
	assert.ok(sheet.getByText(/Stock templates need preparation/));
	assert.equal(image.textContent, "Local Docker image");
	assert.equal(review.disabled, true, "a staged base cannot proceed to Review or Make");
	assert.equal(reads(), beforeTemplate, "selecting a template does not reread Docker");
	assert.equal(
		sheet.getByRole("checkbox", { name: /Docker support \(privileged/ }).getAttribute("aria-checked"),
		"false",
	);
	await choose(page, "Local Docker image", `fixture:test · ${"a".repeat(12)}`);
	assert.equal(sheet.queryByText(/Stock templates need preparation/), null);
	await waitFor(() => assert.equal(review.disabled, false));
	await close();
	await page.behavior.setViewport(DESKTOP, "light");
	const enrol = await screen.findByRole("button", { name: "Enrol Prepared app as Machine" });
	enrol.focus();
	await user.keyboard("{Enter}");
	const second = within(await screen.findByRole("dialog"));
	const prepared = await second.findByRole("combobox", { name: "Prepared container" });
	assert.match(prepared.textContent ?? "", /Prepared app/);
	assert.match(second.getByRole("combobox", { name: "Docker host" }).textContent ?? "", /Second Docker/);
	assert.ok(second.getByRole<HTMLButtonElement>("button", { name: "Review container" }).disabled);
	prepared.focus();
	await page.behavior.setViewport(DESKTOP, "dark");
	assert.equal(document.activeElement === prepared, true);
	assert.match(prepared.textContent ?? "", /Prepared app/);
	await close();
	await user.click(screen.getByRole("button", { name: "Open standalone Machine form" }));
	const third = within(await screen.findByRole("dialog"));
	await waitFor(() =>
		assert.equal(
			third.getByRole("combobox", { name: "Source Portainer endpoint" }).textContent,
			"Source Portainer endpoint",
		),
	);
	assert.equal(third.queryByRole("combobox", { name: "Prepared container" }), null);
	await close();
	page.behavior.setTicks(endpointA, ["use"]);
	await waitFor(() => assert.equal(screen.queryByRole("button", { name: "Create sandbox on First Docker" }), null));
	assert.equal(screen.queryByRole("button", { name: "Enrol Prepared app as Machine" }), null);
	assert.deepEqual(
		page.log.calls.filter((call) => /^(makeThing|review)$/.test(call.method)),
		[],
	);
	assert.deepEqual(page.errors, []);
});

const EMPTY_ROUTE = [] as const;
const noRouteChange = () => {};
function InheritedPane({ session }: { session: SessionId }) {
	const route = useHostedRoute(portainerPaneRoute, EMPTY_ROUTE, noRouteChange);
	return <PortainerSidePane session={session} conversation={ROOT_CONVERSATION} route={route} />;
}

it("uses the session destination for inherited endpoint launches and requires Make as well as Edit", async (t) => {
	const session = ids.session("machine-destination");
	const page = await fixturePage(
		{
			...options,
			tree: {
				...options.tree,
				things: options.tree.things.slice(0, 1),
				children: [{ workspace: session, kind: ids.kind("pi.sessions.session"), name: "Machine destination" }],
			},
			serve: [
				dashboardEndpoint,
				{
					serve(host) {
						host.serve(
							MachineDiscovery,
							({ workspace }) => ({
								hosts: async ({ source }) => {
									assert.equal(workspace, session);
									assert.equal(source, endpointA);
									return { items: hosts, limited: false };
								},
								bind: async () => ({ pin: PIN }),
								targets: async ({ environment }) => {
									assert.equal(environment, 1);
									return { items: [{ id: IMAGE, name: "fixture:test" }], limited: false, pin: PIN };
								},
							}),
							{ admit: () => constant(allow({})) },
						);
					},
				},
			],
		},
		context,
	);
	t.after(() => page.close(context));
	page.render(
		<main style={{ display: "flex", flexDirection: "column", height: "100dvh", minHeight: 0 }}>
			<InheritedPane session={session} />
		</main>,
	);
	const { screen, user } = page;
	const launch = await screen.findByRole("button", { name: "Create sandbox on First Docker" });
	launch.focus();
	await user.keyboard("{Enter}");
	const dialog = await screen.findByRole("dialog");
	const form = within(dialog);
	await form.findByRole("combobox", { name: "Local Docker image" });
	assert.equal(dialog.querySelector("[data-things-add-thing]")?.getAttribute("data-things-add-thing"), session);
	assert.match(form.getByRole("combobox", { name: "Source Portainer endpoint" }).textContent ?? "", /Source A/);
	await user.keyboard("{Escape}");
	await waitFor(() => assert.equal(screen.queryByRole("dialog"), null));
	await page.setRole("viewer");
	await waitFor(() => assert.equal(screen.queryByRole("button", { name: "Create sandbox on First Docker" }), null));
	assert.ok(screen.getByRole("button", { name: "Open Portainer settings" }), "source Edit is still present");
	assert.equal(screen.queryByRole("button", { name: "Enrol Prepared app as Machine" }), null);
	assert.deepEqual(
		page.log.calls.filter((call) => /^(makeThing|review)$/.test(call.method)),
		[],
	);
	assert.deepEqual(page.errors, []);
});

async function choose(page: FixturePage, trigger: string, option: string) {
	const picker = await page.screen.findByRole("combobox", { name: trigger });
	picker.focus();
	await page.user.keyboard("{Enter}");
	const item = await page.screen.findByRole("option", { name: option });
	const index = page.screen.getAllByRole("option").indexOf(item);
	assert.ok(index >= 0);
	await page.user.keyboard(`{Home}${"{ArrowDown}".repeat(index)}{Enter}`);
	await waitFor(() => assert.equal(picker.textContent, option));
}

it(
	"ignores late source and host replies and invalidates a reviewed target on change",
	{ timeout: 120_000 },
	async (t) => {
		const lateHosts = Promise.withResolvers<void>();
		const lateImages = Promise.withResolvers<void>();
		const automaticHosts = Promise.withResolvers<void>();
		let readsOfA = 0;
		let latest: MakeState<Static<typeof MachineMakeInput>> | undefined;
		const page = await fixturePage(
			{
				...options,
				serve: [
					{
						serve(host) {
							host.serve(
								MachineDiscovery,
								() => ({
									hosts: async ({ source }) => {
										if (source === endpointA) {
											await (++readsOfA === 1 ? lateHosts.promise : automaticHosts.promise);
											return {
												items: [{ id: 11, name: "Other Docker", choice: "b".repeat(64) }],
												limited: false,
											};
										}
										return {
											items: [...hosts, { id: 3, name: "Offline Docker", issue: "Bring it online." }],
											limited: false,
										};
									},
									bind: async () => ({ pin: PIN }),
									targets: async ({ environment, mode, enginePin }) => {
										assert.equal(enginePin, PIN);
										if (mode === "enrol")
											return { items: [{ id: CONTAINER, name: "Prepared app" }], limited: false, pin: PIN };
										if (environment === 1) {
											await lateImages.promise;
											return {
												items: [{ id: `sha256:${CONTAINER}`, name: "stale:image" }],
												limited: false,
												pin: PIN,
											};
										}
										return {
											items: [
												{ id: IMAGE, name: "fixture:test" },
												{ id: EXTRA_IMAGE, name: "extra:test" },
											],
											limited: false,
											pin: PIN,
										};
									},
								}),
								{ admit: () => constant(allow({})) },
							);
							host.serve(
								SandboxDraft,
								() => ({
									review: async (target) => {
										assert.equal(target.image, IMAGE);
										assert.equal(target.discovery, PIN);
										assert.equal(target.source, endpointB);
										assert.equal(target.environment, 2);
										return {
											review: "d".repeat(32),
											instance: "fixture",
											engine: "fixture-engine",
											image: IMAGE,
											imageId: IMAGE,
											preset: "medium",
											summary: "Verified fixture",
											expiresAt: Date.now() + 100_000,
											problems: [],
											warnings: [],
											compose: "",
										};
									},
									cleanup: noWrite,
									reconcile: noWrite,
								}),
								{ admit: () => constant(allow({})) },
							);
						},
					},
				],
			},
			context,
		);
		t.after(async () => {
			lateHosts.resolve();
			lateImages.resolve();
			automaticHosts.resolve();
			await page.close(context);
		});
		page.render(
			<ContainerMachineMake
				workspace={pi}
				blocked={false}
				onState={(state) => {
					latest = state;
				}}
			/>,
		);
		const { screen, user } = page;
		await screen.findByRole("combobox", { name: "Source Portainer endpoint" });
		assert.equal(
			page.log.calls.some((call) => call.method === "hosts"),
			false,
			"two sources require a choice",
		);
		await choose(page, "Source Portainer endpoint", "Source A");
		await waitFor(() => assert.ok(page.log.calls.some((call) => call.method === "hosts")));
		await choose(page, "Source Portainer endpoint", "Source B");
		await screen.findByRole("combobox", { name: "Docker host" });
		lateHosts.resolve();
		await choose(page, "Docker host", "First Docker (#1)");
		await screen.findByText("Loading local Docker images");
		await choose(page, "Docker host", "Second Docker (#2)");
		await screen.findByRole("combobox", { name: "Local Docker image" });
		lateImages.resolve();
		await choose(page, "Local Docker image", `fixture:test · ${"a".repeat(12)}`);
		const privileged = () => screen.getByRole("checkbox", { name: /I understand: enable privileged Docker/ });
		await user.click(screen.getByRole("checkbox", { name: /Docker support \(privileged/ }));
		await user.click(privileged());
		await choose(page, "Local Docker image", `extra:test · ${"e".repeat(12)}`);
		assert.equal(privileged().getAttribute("aria-checked"), "false");
		await choose(page, "Local Docker image", `fixture:test · ${"a".repeat(12)}`);
		await user.click(privileged());
		const confirm = () => screen.getByRole("checkbox", { name: /verified that.*HTTP\/1\.1 only/ });
		await user.click(confirm());
		const review = screen.getByRole<HTMLButtonElement>("button", { name: "Review sandbox" });
		await user.click(review);
		await screen.findByText("Verified fixture");
		await waitFor(() => assert.equal(latest?.kind, "ready"));
		const bindings = () => page.log.calls.filter((call) => call.method === "bind").length;
		const beforeReturning = bindings();
		await choose(page, "Docker host", "First Docker (#1)");
		await screen.findByRole("combobox", { name: "Local Docker image" });
		assert.equal(bindings(), beforeReturning, "returning to the same host choice keeps its Engine pin");
		await waitFor(() => assert.equal(latest?.kind, "missing"));
		assert.equal(confirm().getAttribute("aria-checked"), "false");
		assert.ok(review.disabled);
		assert.equal(screen.queryByText("Verified fixture"), null);
		assert.equal(privileged().getAttribute("aria-checked"), "false");
		await user.click(privileged());
		const manual = () => screen.getByRole("checkbox", { name: "Enter target details manually" });
		await user.click(manual());
		assert.equal(privileged().getAttribute("aria-checked"), "false");
		const manualHost = screen.getByRole("textbox", { name: "Docker environment ID" });
		fireEvent.change(manualHost, { target: { value: "01" } });
		await user.click(manual());
		await waitFor(() =>
			assert.equal(screen.getByRole("combobox", { name: "Docker host" }).textContent, "Docker host"),
		);
		assert.equal(screen.queryByRole("combobox", { name: "Local Docker image" }), null);
		await user.click(privileged());
		await choose(page, "Source Portainer endpoint", "Source A");
		assert.equal(privileged().getAttribute("aria-checked"), "false");
		await screen.findByText("Loading Docker hosts");
		await user.click(confirm());
		await user.click(privileged());
		automaticHosts.resolve();
		await waitFor(() =>
			assert.equal(screen.getByRole("combobox", { name: "Docker host" }).textContent, "Other Docker (#11)"),
		);
		assert.equal(
			confirm().getAttribute("aria-checked"),
			"false",
			"automatic host selection resets transport confirmation",
		);
		assert.equal(privileged().getAttribute("aria-checked"), "false");
		await choose(page, "Local Docker image", `fixture:test · ${"a".repeat(12)}`);
		const beforeModeChange = bindings();
		await user.click(screen.getByRole("button", { name: "Enrol existing container" }));
		await screen.findByRole("combobox", { name: "Prepared container" });
		await user.click(screen.getByRole("button", { name: "Create sandbox" }));
		const imagePicker = await screen.findByRole("combobox", { name: "Local Docker image" });
		assert.equal(imagePicker.textContent, "Local Docker image", "mode changes do not retain the old image");
		assert.equal(bindings(), beforeModeChange, "both modes keep the first verified Engine binding");
		await user.click(screen.getByRole("button", { name: "Refresh Docker hosts" }));
		await waitFor(() =>
			assert.equal(screen.getByRole("combobox", { name: "Docker host" }).textContent, "Docker host"),
		);
		assert.equal(
			screen.queryByRole("combobox", { name: "Local Docker image" }),
			null,
			"refresh does not reselect the old host",
		);
		assert.deepEqual(page.errors, []);
	},
);

it("requires separate registry and build consent and ignores a prepared image from a stale form", async (t) => {
	const late = Promise.withResolvers<void>();
	let checks = 0;
	let prepares = 0;
	let latest: MakeState<Static<typeof MachineMakeInput>> | undefined;
	const digest = `sha256:${"f".repeat(64)}`;
	const page = await fixturePage(
		{
			...options,
			as: { person: ids.person("owner"), name: "Owner", owner: true },
			serve: [
				{
					serve(host) {
						const open = { admit: () => constant(allow({})) };
						host.serve(
							MachineDiscovery,
							() => ({
								hosts: async () => ({ items: [hosts[0]!], limited: false }),
								bind: async () => ({ pin: PIN }),
								targets: async () => ({
									items: [{ id: IMAGE, name: "fixture:test" }],
									limited: false,
									pin: PIN,
								}),
							}),
							open,
						);
						host.serve(
							SandboxPreparation,
							() => ({
								check: async (target) => {
									checks++;
									assert.deepEqual(target, {
										source: endpointA,
										environment: 1,
										reference: "docker.io/nixos/nix:latest",
										hostPin: PIN,
										verifiedHttp1: true,
									});
									return {
										confirmation: checks.toString().repeat(32),
										reference: target.reference,
										registry: "registry-1.docker.io",
										manifestDigest: digest,
										engine: "fixture-engine",
										architecture: "arm64",
										environment: 1,
										recipe: "stock-v1",
										daemonDigest: IMAGE,
										downloadBytes: 12000000,
										expiresAt: Date.now() + 120000,
									};
								},
								prepare: async ({ confirmation }) => {
									assert.equal(confirmation, String(++prepares).repeat(32));
									if (prepares === 2) throw new Error("Fixture build interrupted");
									if (prepares === 3) await late.promise;
									return { imageId: EXTRA_IMAGE };
								},
							}),
							open,
						);
						host.serve(
							SandboxDraft,
							() => ({
								review: async (request) => {
									assert.equal(request.image, EXTRA_IMAGE);
									assert.equal(request.discovery, PIN);
									assert.equal(request.network, "none");
									assert.equal(request.storage, "tmpfs");
									assert.equal(request.docker, false);
									return {
										review: "d".repeat(32),
										instance: "fixture",
										engine: "fixture-engine",
										image: EXTRA_IMAGE,
										imageId: EXTRA_IMAGE,
										preset: "medium",
										summary: "Verified fixture",
										expiresAt: Date.now() + 100000,
										problems: [],
										warnings: [],
										compose: "",
									};
								},
								cleanup: noWrite,
								reconcile: noWrite,
							}),
							open,
						);
					},
				},
			],
		},
		context,
	);
	t.after(async () => {
		late.resolve();
		await page.close(context);
	});
	page.render(
		<ContainerMachineMake
			workspace={pi}
			blocked={false}
			onState={(state) => {
				latest = state;
			}}
		/>,
	);
	const { screen, user } = page;
	const review = () => screen.getByRole<HTMLButtonElement>("button", { name: "Review sandbox" });
	const check = () => screen.getByRole<HTMLButtonElement>("button", { name: "Check Docker Hub digest" });
	const confirm = () => screen.getByRole<HTMLButtonElement>("button", { name: "Pull and prepare image" });
	const confirmHttp = () => screen.getByRole("checkbox", { name: /verified that.*HTTP\/1\.1 only/ });
	const chooseNix = () => choose(page, "Saved image template", "Nix — docker.io/nixos/nix:latest");
	await choose(page, "Source Portainer endpoint", "Source A");
	await screen.findByRole("combobox", { name: "Local Docker image" });
	assert.match(screen.getByRole("combobox", { name: "Docker host" }).textContent ?? "", /First Docker/);
	assert.equal(checks, 0);
	await chooseNix();
	assert.equal(checks, 0);
	assert.equal(prepares, 0);
	assert.equal(check().disabled, true, "transport consent gates the registry check");
	await user.click(confirmHttp());
	await waitFor(() => assert.equal(check().disabled, false));
	await user.click(check());
	await screen.findByText(digest, { selector: "code" });
	assert.equal(checks, 1);
	assert.equal(prepares, 0);
	assert.equal(review().disabled, true);
	assert.notEqual(latest?.kind, "ready");
	assert.ok(screen.getByText(/registry-1\.docker\.io/));
	assert.ok(screen.getByText(/fixture-engine · linux\/arm64/));
	assert.ok(screen.getByText(/host disk.*sandbox expiry/));
	confirm().focus();
	for (const [view, theme] of [
		[PHONE, "dark"],
		[PHONE, "light"],
		[DESKTOP, "light"],
		[DESKTOP, "dark"],
	] as const) {
		await page.behavior.setViewport(view, theme);
		assert.equal(document.activeElement === confirm(), true);
		assert.ok(document.documentElement.scrollWidth <= window.innerWidth);
	}
	await user.keyboard("{Enter}");
	await screen.findByText(/Prepared image selected/);
	assert.equal(prepares, 1);
	assert.notEqual(latest?.kind, "ready", "preparation never makes the Machine ready for Make");
	await waitFor(() => assert.equal(review().disabled, false));
	await user.click(review());
	await waitFor(() => assert.equal(latest?.kind, "ready"));
	await chooseNix();
	await user.click(check());
	await waitFor(() => assert.equal(confirm().disabled, false));
	await user.click(confirm());
	await screen.findByText(/Pulled layers, images or build cache may remain on the host/);
	assert.equal(prepares, 2);
	assert.equal(review().disabled, true);
	assert.equal(screen.queryByText(/Nothing has been pulled or prepared/), null);
	await user.click(check());
	await waitFor(() => assert.equal(confirm().disabled, false));
	await user.click(confirm());
	await waitFor(() => assert.equal(prepares, 3));
	await user.click(screen.getByRole("button", { name: "Enrol existing container" }));
	late.resolve();
	await user.click(screen.getByRole("button", { name: "Create sandbox" }));
	assert.equal(screen.queryByText(/Prepared image selected/), null);
	assert.equal(review().disabled, true);
	assert.notEqual(latest?.kind, "ready");
	assert.equal(page.log.calls.filter((call) => call.method === "makeThing").length, 0);
	assert.deepEqual(page.errors, []);
});
