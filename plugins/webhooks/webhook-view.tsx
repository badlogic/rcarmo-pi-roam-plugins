// A webhook on the page: its address on every host name, its delivery settings, its script (CodeMirror with
// JavaScript highlighting), a sandboxed test and its 30-day history. Edit decides the controls (none in a read-only
// Settings presentation); the rate limit needs the people-only Limit tick. The token is read from the vault only when a
// person copies it. The script's draft lives here, above the editor and the test, so a test runs what is typed.

import { Button, Field, Input, SegmentedControl, TextArea } from "@earendil-works/elanor-react";
import { formatTime, ThingPlace, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	CheckRow,
	ConfirmSheet,
	ErrorLine,
	RowList,
	RowNote,
	type ThingSettingsProps,
	type ThingViewProps,
	useAction,
	useHeld,
	useMessages,
	useNarrowViewport,
	useWorkspace,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { ModelPicker, useSessionModels } from "@earendil-works/pi-roam/v1/web/providers";
import { LocationPicker } from "@earendil-works/pi-roam/v1/web/sessions";
import { useCallback, useState } from "react";
import { CodeMirrorSource } from "../../shared/markdown-source/code-mirror-source.tsx";
import { bookmarklet } from "./bookmarklet.ts";
import {
	type Invocation,
	type InvocationStatus,
	type ScriptOutcome,
	type WebhookAddress,
	type WebhookKind,
	type WebhookMethod,
	type WebhookSettingsPatch,
	webhookUrl,
} from "./contract.ts";
import { messages } from "./messages.ts";
import { SCRIPT_EXAMPLE, scriptSource } from "./script-source.ts";
import styles from "./webhooks.module.css";

/** What the view reads. */
export const WEBHOOK_SETTINGS_READ = ["settings", "rateLimit", "address"] as const;
export const WEBHOOK_READ = [...WEBHOOK_SETTINGS_READ, "history"] as const;

type Props = ThingViewProps<typeof WebhookKind, typeof WEBHOOK_READ>;
type SettingsProps = ThingSettingsProps<typeof WebhookKind, typeof WEBHOOK_SETTINGS_READ>;
type Held = SettingsProps["held"];
type Edit = NonNullable<Held["can"]["edit"]>;
type Limit = NonNullable<Held["can"]["limit"]>;

const PLACE_READ = ["workspace"] as const;
const INFO_READ = ["info"] as const;

/** The webhook's address below every origin: this page's first, then the Pi's host names. */
function originsOf(address: WebhookAddress): string[] {
	const page = typeof location === "undefined" ? [] : [location.origin];
	return [...new Set([...page, ...address.origins])];
}

/** Writes `text` to the clipboard; refused where the page may not (an insecure origin) or the browser says no. */
async function copy(text: string): Promise<void> {
	if (typeof navigator === "undefined" || navigator.clipboard === undefined) throw new Error("no clipboard");
	await navigator.clipboard.writeText(text);
}

export function WebhookScreen({ held, workspace, thing }: Props) {
	return (
		<div className={styles.screen} data-webhook-view="">
			<WebhookBody held={held} workspace={workspace} thing={thing}>
				<HistorySection held={held} />
			</WebhookBody>
		</div>
	);
}

export function WebhookSettingsPart({ held, workspace, thing, readOnly }: SettingsProps) {
	return <WebhookBody held={held} workspace={workspace} thing={thing} readOnly={readOnly} />;
}

function WebhookBody({
	held,
	workspace,
	thing,
	children,
	readOnly = false,
}: Pick<SettingsProps, "held" | "workspace" | "thing"> & {
	readonly children?: React.ReactNode;
	readonly readOnly?: boolean;
}) {
	const { t } = useMessages(messages);
	const edit = readOnly ? undefined : held.can.edit;
	const limit = readOnly ? undefined : held.can.limit;
	// The script as typed and not saved yet (`undefined`: the editor shows the saved script).
	const [draft, setDraft] = useState<string>();
	return (
		<div className={styles.body}>
			<Placement thing={thing} />
			{edit === undefined ? <RowNote>{t("readOnly")}</RowNote> : null}
			<AddressSection held={held} edit={edit} />
			<DeliverySection held={held} workspace={workspace} edit={edit} limit={limit} />
			<ScriptSection held={held} edit={edit} draft={draft} setDraft={setDraft} />
			{edit !== undefined ? <TestSection held={held} edit={edit} draft={draft} /> : null}
			{children}
		</div>
	);
}

/** A notice when the webhook lives outside a session (moved there): it can't deliver until it is moved back. */
function Placement({ thing }: { readonly thing: Props["thing"] }) {
	const { t } = useMessages(messages);
	const place = useHeld(ThingPlace, { thing }, PLACE_READ);
	const at = place.kind === "ready" ? (place.held.data.workspace as WorkspaceId) : undefined;
	const where = useWorkspace(at, INFO_READ);
	if (where.kind !== "ready" || where.held.data.info.kind === SessionWorkspace.name) return null;
	return (
		<output className={styles.notice} data-webhook-placement="outside">
			{t("notInSessionNotice")}
		</output>
	);
}

function AddressSection({ held, edit }: { readonly held: Held; readonly edit: Edit | undefined }) {
	const { t } = useMessages(messages);
	const { address, settings } = held.data;
	const action = useAction(held);
	const [copied, setCopied] = useState<string | null>(null);
	const [copyFailed, setCopyFailed] = useState(false);
	const [rotating, setRotating] = useState(false);
	const origins = originsOf(address);
	const write = async (key: string, text: string) => {
		setCopied(null);
		try {
			await copy(text);
			setCopyFailed(false);
			setCopied(key);
		} catch {
			setCopyFailed(true);
		}
	};
	const withToken = async (key: string, make: (token: string) => string) => {
		if (edit === undefined) return;
		const result = await action.run((ctx) => edit.token(ctx));
		if (result.kind === "done") await write(key, make(result.value.token));
	};
	return (
		<section className={styles.section} aria-labelledby="webhook-address" data-webhook-address="">
			<h3 className={styles.sectionHeading} id="webhook-address">
				{t("addressHeading")}
			</h3>
			<RowNote>{t("addressLead")}</RowNote>
			{address.origins.length === 0 ? <RowNote>{t("noHosts")}</RowNote> : null}
			<ul className={styles.urls}>
				{origins.map((origin) => {
					const url = webhookUrl(origin, address.path);
					return (
						<li className={styles.urlRow} key={origin} data-webhook-url={url}>
							<code className={styles.endpoint}>{url}</code>
							<div className={styles.rowActions}>
								<Button
									density="compact"
									hierarchy="tertiary"
									onClick={() => void write(`url:${origin}`, url)}
									type="button"
								>
									{copied === `url:${origin}` ? t("copiedLabel") : t("copyUrlButton")}
								</Button>
								{edit !== undefined ? (
									<>
										<Button
											data-webhook-copy-token-url=""
											density="compact"
											hierarchy="tertiary"
											onClick={() =>
												void withToken(`token-url:${origin}`, (token) =>
													webhookUrl(origin, address.path, token),
												)
											}
											type="button"
										>
											{copied === `token-url:${origin}` ? t("copiedLabel") : t("copyTokenUrlButton")}
										</Button>
										<Button
											data-webhook-copy-bookmarklet=""
											density="compact"
											hierarchy="tertiary"
											onClick={() =>
												void withToken(`bookmarklet:${origin}`, (token) =>
													bookmarklet(webhookUrl(origin, address.path, token), settings.methods),
												)
											}
											type="button"
										>
											{copied === `bookmarklet:${origin}` ? t("copiedLabel") : t("copyBookmarkletButton")}
										</Button>
									</>
								) : null}
							</div>
						</li>
					);
				})}
			</ul>
			{edit !== undefined ? (
				<div className={styles.rowActions}>
					<Button
						data-webhook-copy-token=""
						density="compact"
						hierarchy="secondary"
						onClick={() => void withToken("token", (token) => token)}
						type="button"
					>
						{copied === "token" ? t("copiedLabel") : t("copyTokenButton")}
					</Button>
					<Button
						data-webhook-rotate=""
						density="compact"
						hierarchy="secondary"
						onClick={() => setRotating(true)}
						type="button"
					>
						{t("rotateTokenButton")}
					</Button>
				</div>
			) : null}
			<span aria-live="polite" className={styles.liveNote}>
				{copied !== null ? t("copiedLabel") : ""}
			</span>
			<ErrorLine text={copyFailed ? t("copyFailed") : action.error} />
			{rotating && edit !== undefined ? (
				<ConfirmSheet
					act={t("rotateConfirm")}
					data={{ "data-webhook-rotate-confirm": "" }}
					onClose={() => setRotating(false)}
					onConfirm={async (ctx) => {
						await edit.rotateToken(ctx);
						setCopied(null);
						setRotating(false);
					}}
					text={t("rotateConsequence")}
					title={t("rotateQuestion")}
				/>
			) : null}
		</section>
	);
}

function DeliverySection({
	held,
	workspace,
	edit,
	limit,
}: {
	readonly held: Held;
	readonly workspace: Props["workspace"];
	readonly edit: Edit | undefined;
	readonly limit: Limit | undefined;
}) {
	const { t } = useMessages(messages);
	const { settings, rateLimit } = held.data;
	const action = useAction(held);
	const models = useSessionModels(workspace, "own");
	// Turned on here before a folder is chosen; otherwise the saved folder decides (another person's change shows).
	const [folderAsked, setFolderAsked] = useState(false);
	const folderOn = settings.location !== null || folderAsked;
	const [rate, setRate] = useState<string>();
	const configure = (patch: WebhookSettingsPatch) => {
		if (edit === undefined) return;
		void action.overlap((ctx) => edit.configure(patch, ctx));
	};
	const toggleMethod = (method: WebhookMethod, on: boolean) => {
		const next = on ? [...new Set([...settings.methods, method])] : settings.methods.filter((m) => m !== method);
		if (next.length === 0) return;
		configure({ methods: next.sort() });
	};
	const saveRate = async () => {
		if (limit === undefined || rate === undefined) return;
		const parsed = Math.trunc(Number(rate));
		if (!Number.isFinite(parsed)) return setRate(undefined);
		const perMinute = Math.max(0, Math.min(600, parsed));
		const sent = rate;
		const result = await action.overlap((ctx) => limit.setRateLimit({ perMinute }, ctx));
		if (result.kind === "done") setRate((now) => (now === sent ? undefined : now));
	};
	return (
		<section className={styles.section} aria-labelledby="webhook-delivery" data-webhook-delivery="">
			<h3 className={styles.sectionHeading} id="webhook-delivery">
				{t("settingsHeading")}
			</h3>
			<RowList>
				<CheckRow
					checked={settings.enabled}
					data={{ "data-webhook-enabled": "" }}
					description={t("enabledDescription")}
					disabled={edit === undefined}
					label={t("enabledLabel")}
					onChange={(enabled) => configure({ enabled })}
				/>
				<CheckRow
					checked={settings.methods.includes("POST")}
					data={{ "data-webhook-method": "POST" }}
					description={settings.methods.length === 1 ? t("methodsNeedOne") : undefined}
					disabled={edit === undefined || (settings.methods.length === 1 && settings.methods[0] === "POST")}
					label={`${t("methodsLabel")}: ${t("methodPost")}`}
					onChange={(on) => toggleMethod("POST", on)}
				/>
				<CheckRow
					checked={settings.methods.includes("GET")}
					data={{ "data-webhook-method": "GET" }}
					disabled={edit === undefined || (settings.methods.length === 1 && settings.methods[0] === "GET")}
					label={`${t("methodsLabel")}: ${t("methodGet")}`}
					onChange={(on) => toggleMethod("GET", on)}
				/>
			</RowList>
			<RowList data={{ "data-webhook-model": "" }}>
				<ModelPicker
					models={models.kind === "ready" ? models.rows : undefined}
					value={settings.model}
					variant="rows"
					{...(edit === undefined
						? {}
						: { onChange: (model) => configure({ model }), onNone: () => configure({ model: null }) })}
				/>
			</RowList>
			{models.kind === "failed" ? <ErrorLine text={models.error} /> : null}
			<RowNote>{t("modelPersists")}</RowNote>
			<RowList>
				<CheckRow
					checked={folderOn}
					data={{ "data-webhook-folder-enabled": "" }}
					description={t("folderOverrideDescription")}
					disabled={edit === undefined}
					label={t("folderOverrideLabel")}
					onChange={(on) => {
						setFolderAsked(on);
						if (!on && settings.location !== null) configure({ location: null });
					}}
				/>
				{folderOn ? (
					<ValueRow
						label={t("locationLabel")}
						control={
							<LocationPicker
								empty={messages.message("chooseFolder")}
								look="row"
								onChange={(location) => configure({ location })}
								value={settings.location}
								workspace={workspace as WorkspaceId}
								{...(edit === undefined ? { disabled: true } : {})}
							/>
						}
					/>
				) : null}
				{limit === undefined ? (
					<ValueRow label={t("rateLabel")} control={<span>{t("rateValue", rateLimit.perMinute)}</span>} />
				) : (
					<ValueRow
						label={t("rateLabel")}
						control={
							<Input
								aria-label={t("rateLabel")}
								className={styles.numberInput}
								data-webhook-rate=""
								inputMode="numeric"
								onBlur={() => void saveRate()}
								onValueChange={setRate}
								value={rate ?? String(rateLimit.perMinute)}
							/>
						}
					/>
				)}
			</RowList>
			<RowNote>{t("rateDescription")}</RowNote>
			<ErrorLine text={action.error} />
		</section>
	);
}

function ScriptSection({
	held,
	edit,
	draft,
	setDraft,
}: {
	readonly held: Held;
	readonly edit: Edit | undefined;
	readonly draft: string | undefined;
	readonly setDraft: (draft: string | undefined) => void;
}) {
	const { t } = useMessages(messages);
	const saved = held.data.settings.script;
	const action = useAction(held);
	// Phones wrap long lines; wider screens scroll them, as code editors do.
	const narrow = useNarrowViewport();
	// The editor's buffer: replaced (a new key) when the saved script changes under no draft, on Revert and on
	// Insert example; never on a theme change.
	const [buffer, setBuffer] = useState({ key: 0, text: saved });
	if (draft === undefined && buffer.text !== saved) setBuffer({ key: buffer.key + 1, text: saved });
	const save = useCallback(
		async (text: string) => {
			// The keyboard save follows the button: nothing to save without a change.
			if (edit === undefined || text === saved) return;
			const result = await action.run((ctx) => edit.configure({ script: text }, ctx));
			if (result.kind === "done") setDraft(undefined);
		},
		[action, edit, saved, setDraft],
	);
	const dirty = draft !== undefined && draft !== saved;
	return (
		<section className={styles.section} aria-labelledby="webhook-script" data-webhook-script="">
			<h3 className={styles.sectionHeading} id="webhook-script">
				{t("scriptHeading")}
			</h3>
			<RowNote>{t("scriptLead")}</RowNote>
			<CodeMirrorSource
				className={styles.source}
				data-webhook-script-editor=""
				extensions={scriptSource}
				initialValue={buffer.text}
				key={buffer.key}
				label={t("scriptLabel")}
				lineWrap={narrow}
				onChange={(text) => setDraft(text === saved ? undefined : text)}
				onSave={(text) => void save(text)}
				writable={edit !== undefined}
			/>
			{edit !== undefined ? (
				<div className={styles.editorActions}>
					{dirty ? <span className={styles.note}>{t("scriptUnsaved")}</span> : null}
					{(draft ?? saved).trim() === "" ? (
						<Button
							data-webhook-script-example=""
							density="compact"
							hierarchy="tertiary"
							onClick={() => {
								setDraft(SCRIPT_EXAMPLE);
								setBuffer({ key: buffer.key + 1, text: SCRIPT_EXAMPLE });
							}}
							type="button"
						>
							{t("scriptExample")}
						</Button>
					) : null}
					<Button
						density="compact"
						disabled={!dirty}
						hierarchy="tertiary"
						onClick={() => {
							setDraft(undefined);
							setBuffer({ key: buffer.key + 1, text: saved });
						}}
						type="button"
					>
						{t("scriptRevert")}
					</Button>
					<Button
						data-webhook-script-save=""
						density="compact"
						disabled={!dirty}
						hierarchy="primary"
						onClick={() => draft !== undefined && void save(draft)}
						pending={action.pending}
						type="button"
					>
						{t("scriptSave")}
					</Button>
				</div>
			) : null}
			<ErrorLine text={action.error} />
		</section>
	);
}

function TestSection({
	held,
	edit,
	draft,
}: {
	readonly held: Held;
	readonly edit: Edit;
	readonly draft: string | undefined;
}) {
	const { t } = useMessages(messages);
	const action = useAction(held);
	const methods = held.data.settings.methods;
	const [picked, setMethod] = useState<WebhookMethod>();
	// A method no longer accepted (changed meanwhile) falls back to one that is.
	const method: WebhookMethod =
		picked !== undefined && methods.includes(picked) ? picked : methods.includes("POST") ? "POST" : "GET";
	const [query, setQuery] = useState("");
	const [body, setBody] = useState('{"type":"ping"}');
	const [outcome, setOutcome] = useState<{ readonly result: ScriptOutcome; readonly ofDraft: boolean } | null>(null);
	const run = async () => {
		setOutcome(null);
		const request = { method, query, body: method === "GET" ? "" : body };
		const result = await action.run((ctx) =>
			edit.test(draft === undefined ? { request } : { request, script: draft }, ctx),
		);
		if (result.kind === "done") setOutcome({ result: result.value, ofDraft: draft !== undefined });
	};
	return (
		<section className={styles.section} aria-labelledby="webhook-test" data-webhook-test="">
			<h3 className={styles.sectionHeading} id="webhook-test">
				{t("testHeading")}
			</h3>
			<RowNote>{t("testLead")}</RowNote>
			<div className={styles.testGrid}>
				<SegmentedControl.Root<WebhookMethod>
					aria-label={t("testMethodLabel")}
					density="compact"
					onValueChange={([next]) => next && setMethod(next)}
					value={[method]}
				>
					{methods.includes("POST") ? (
						<SegmentedControl.Item value="POST">{t("methodPost")}</SegmentedControl.Item>
					) : null}
					{methods.includes("GET") ? (
						<SegmentedControl.Item value="GET">{t("methodGet")}</SegmentedControl.Item>
					) : null}
				</SegmentedControl.Root>
				<Field.Root>
					<Field.Label>{t("testQueryLabel")}</Field.Label>
					<Input onValueChange={setQuery} placeholder="a=1&b=2" value={query} />
				</Field.Root>
			</div>
			{method === "POST" ? (
				<Field.Root>
					<Field.Label>{t("testBodyLabel")}</Field.Label>
					<TextArea
						className={styles.code}
						data-webhook-test-body=""
						onValueChange={setBody}
						rows={4}
						value={body}
					/>
				</Field.Root>
			) : null}
			<div className={styles.editorActions}>
				{draft !== undefined ? <span className={styles.note}>{t("testDraft")}</span> : null}
				<Button
					data-webhook-test-run=""
					density="compact"
					hierarchy="secondary"
					onClick={() => void run()}
					pending={action.pending}
					type="button"
				>
					{t("testButton")}
				</Button>
			</div>
			<ErrorLine text={action.error} />
			{outcome ? <TestOutcome outcome={outcome.result} ofDraft={outcome.ofDraft} /> : null}
		</section>
	);
}

function TestOutcome({ outcome, ofDraft }: { readonly outcome: ScriptOutcome; readonly ofDraft: boolean }) {
	const { t } = useMessages(messages);
	return (
		<dl
			className={styles.outcome}
			data-webhook-test-outcome={outcome.ok ? "ok" : "failed"}
			data-webhook-test-of={ofDraft ? "draft" : "saved"}
		>
			<dt>{t("testScript")}</dt>
			<dd>{ofDraft ? t("testOfDraft") : t("testOfSaved")}</dd>
			{outcome.error !== null ? (
				<>
					<dt>{t("testError")}</dt>
					<dd className={styles.error}>{outcome.error}</dd>
				</>
			) : null}
			<dt>{t("testPrompt")}</dt>
			<dd>
				{outcome.prompt === null ? (
					<span className={styles.note}>{t("testNoPrompt")}</span>
				) : (
					<pre className={styles.pre}>{outcome.prompt}</pre>
				)}
			</dd>
			{outcome.value !== null ? (
				<>
					<dt>{t("testValue")}</dt>
					<dd>
						<pre className={styles.pre}>{outcome.value}</pre>
					</dd>
				</>
			) : null}
			{outcome.output.length > 0 ? (
				<>
					<dt>{t("testOutput")}</dt>
					<dd>
						<pre className={styles.pre}>{outcome.output.join("\n")}</pre>
					</dd>
				</>
			) : null}
		</dl>
	);
}

type StatusKey = "statusDelivered" | "statusIgnored" | "statusFailed" | "statusDuplicate" | "statusThrottled";

export function statusText(t: (key: StatusKey) => string, status: InvocationStatus): string {
	switch (status) {
		case "delivered":
			return t("statusDelivered");
		case "ignored":
			return t("statusIgnored");
		case "failed":
			return t("statusFailed");
		case "duplicate":
			return t("statusDuplicate");
		case "throttled":
			return t("statusThrottled");
	}
}

export function statusClass(status: InvocationStatus): string | undefined {
	return status === "delivered" ? styles.statusOk : status === "failed" ? styles.statusErr : styles.statusWarn;
}

function HistorySection({ held }: { readonly held: Props["held"] }) {
	const { t } = useMessages(messages);
	const { history } = held.data;
	return (
		<section className={styles.section} aria-labelledby="webhook-history" data-webhook-history="">
			<h3 className={styles.sectionHeading} id="webhook-history">
				{t("historyHeading")}
			</h3>
			<RowNote>{t("historySummary", history.total)}</RowNote>
			{history.rows.length === 0 ? <RowNote>{t("historyEmpty")}</RowNote> : <InvocationList rows={history.rows} />}
		</section>
	);
}

export function InvocationList({ rows }: { readonly rows: readonly Invocation[] }) {
	const { t } = useMessages(messages);
	return (
		<ul className={styles.invocationList} data-webhook-invocations="">
			{rows.map((row) => (
				<li className={styles.invocation} data-invocation-status={row.status} key={row.id}>
					<div className={styles.invocationHead}>
						<span>
							<span className={styles.method}>{row.method}</span> ·{" "}
							<span className={statusClass(row.status)}>{statusText(t, row.status)}</span>
						</span>
						<time dateTime={new Date(row.timestampMs).toISOString()}>
							{formatTime(row.timestampMs, { dateStyle: "medium", timeStyle: "short" })}
						</time>
					</div>
					<div className={styles.invocationMeta}>{t("requestLabel", row.requestId)}</div>
					<div className={styles.payload}>{row.payloadPreview || t("emptyPayload")}</div>
					{row.error ? <span className={styles.error}>{row.error}</span> : null}
				</li>
			))}
		</ul>
	);
}
