import { Button, Field, Input, Stack } from "@earendil-works/elanor-react";
import {
	CheckRow,
	ErrorLine,
	type Held,
	PickRow,
	RowList,
	RowNote,
	useAction,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { useState } from "react";
import type { Change, Folder, Settings, Snapshot, SyncService } from "./contract.ts";
import { messages } from "./messages.ts";
import styles from "./pane.module.css";
export type Client = Held<typeof SyncService, readonly []>["plain"];
export type Edit = Extract<Change, { kind: "settings" | "folder" | "peer" }>;
const directions = ["sendreceive", "sendonly", "receiveonly"] as const;
const policies = ["off", "trashcan", "simple", "staggered"] as const;
export function recipients(s: Snapshot, f: Folder) {
	return s.peers
		.filter((d) => f.peers.includes(d.peer.id))
		.map(({ peer }) => `${peer.name} · ${peer.id.slice(0, 7)}`)
		.join(", ");
}
function Count({
	label,
	value,
	min = 0,
	max,
	onChange,
}: {
	label: string;
	value: number;
	min?: number;
	max: number;
	onChange: (n: number) => void;
}) {
	return (
		<Field.Root>
			<Field.Label>{label}</Field.Label>
			<Field.Control
				required
				className={styles.number}
				type="number"
				min={min}
				max={max}
				defaultValue={String(value)}
				onValueChange={(v) => onChange(Number(v))}
			/>
		</Field.Root>
	);
}
function Network({ s, set }: { s: Settings; set: (v: Settings) => void }) {
	const { t } = useMessages(messages);
	return (
		<Stack gap="small">
			<Field.Root>
				<Field.Label>{t("name")}</Field.Label>
				<Input required value={s.name} maxLength={256} onValueChange={(name) => set({ ...s, name })} />
			</Field.Root>
			<RowList>
				{(["local", "global", "relays", "nat"] as const).map((key) => (
					<CheckRow key={key} label={t(key)} checked={s[key]} onChange={(v) => set({ ...s, [key]: v })} />
				))}
			</RowList>
			<RowNote>{t("privacy")}</RowNote>
			{!s.global && !s.local && <RowNote>{t("isolated")}</RowNote>}
			<RowNote>{t("limits")}</RowNote>
			{(["upload", "download"] as const).map((key) => (
				<Count key={key} label={t(key)} value={s[key]} max={100000000} onChange={(v) => set({ ...s, [key]: v })} />
			))}
		</Stack>
	);
}
export function Editor({
	client,
	initial,
	snapshot,
	save,
	cancel,
	busy,
	stale,
}: {
	client: Client;
	initial: Edit;
	snapshot: Snapshot;
	save: (edit: Edit) => Promise<boolean>;
	cancel: () => void;
	busy: boolean;
	stale: boolean;
}) {
	const { t } = useMessages(messages);
	const [edit, set] = useState(initial);
	const [listing, list] = useState<{ path: string; directories: string[] }>();
	const [review, show] = useState<{ absolute: string; entries: number }>();
	const action = useAction();
	const disabled = busy || action.pending;
	const f = edit.kind === "folder" ? edit.folder : undefined;
	const update = (patch: Partial<Folder>) => {
		if (edit.kind === "folder") set({ ...edit, folder: { ...edit.folder, ...patch } });
	};
	const browse = (path: string) =>
		void action.run(async (ctx) => {
			const result = await client.browse({ path }, ctx);
			list({ path, directories: result.directories });
			update({ path });
		});
	const existing =
		snapshot.folders.some((d) => d.folder.id === f?.id) && initial.kind === "folder" && initial.source !== "new";
	return (
		<form
			className={styles.group}
			onSubmit={(e) => {
				e.preventDefault();
				if (disabled || stale) return;
				if (edit.kind !== "folder") {
					void save(edit);
					return;
				}
				if (review) {
					void save({ ...edit, entries: review.entries }).then((saved) => {
						if (!saved) show(undefined);
					});
					return;
				}
				void action.run(async (ctx) => show(await client.browse({ path: edit.folder.path }, ctx)));
			}}
		>
			<Stack gap="medium" inert={disabled}>
				{edit.kind === "settings" && <Network s={edit.settings} set={(settings) => set({ ...edit, settings })} />}
				{edit.kind === "peer" && (
					<>
						<RowNote>{t("verify")}</RowNote>
						{edit.source === "manual" ? (
							<Field.Root>
								<Field.Label>{t("id")}</Field.Label>
								<Input
									value={edit.peer.id}
									required
									onValueChange={(id) => set({ ...edit, peer: { ...edit.peer, id: id.trim().toUpperCase() } })}
								/>
							</Field.Root>
						) : (
							<div className={styles.code}>{edit.peer.id}</div>
						)}
						<Field.Root>
							<Field.Label>{t("name")}</Field.Label>
							<Input
								value={edit.peer.name}
								maxLength={256}
								onValueChange={(name) => set({ ...edit, peer: { ...edit.peer, name } })}
							/>
						</Field.Root>
						<Field.Root>
							<Field.Label>{t("address")}</Field.Label>
							<Input
								maxLength={320}
								value={edit.peer.address ?? ""}
								onValueChange={(address) => set({ ...edit, peer: { ...edit.peer, address } })}
							/>
						</Field.Root>
						<RowNote>{t("addressHelp")}</RowNote>
					</>
				)}
				{f &&
					edit.kind === "folder" &&
					(review ? (
						<>
							<strong>
								{t("reviewTitle")} · {f.label || f.id}
							</strong>
							<div className={styles.code}>
								{f.id}
								<br />
								{review.absolute}
							</div>
							{!existing && review.entries > 0 && <div role="alert">{t("merge", review.entries)}</div>}
							<div>
								{t(f.direction)} · {t("versioning")}: {t(f.policy)}
							</div>
							{f.policy !== "off" && (
								<div>
									{t("days")}: {f.days}
									{f.policy === "simple" ? ` · ${t("keep")}: ${f.keep}` : ""}
								</div>
							)}
							<div>
								{t("peers")}: {recipients(snapshot, f) || t("unshared")}
							</div>
							{snapshot.peers
								.filter((p) => f.peers.includes(p.peer.id))
								.map(({ peer }) => (
									<div key={peer.id} className={styles.code}>
										{peer.name} · {peer.id}
									</div>
								))}
							<RowNote>{t("shareNote")}</RowNote>
						</>
					) : (
						<>
							{existing && edit.source === "offer" && <RowNote>{t("offerExisting")}</RowNote>}
							<Field.Root>
								<Field.Label>{t("label")}</Field.Label>
								<Input value={f.label} maxLength={256} onValueChange={(label) => update({ label })} />
							</Field.Root>
							{edit.source === "new" ? (
								<Field.Root>
									<Field.Label>{t("folderID")}</Field.Label>
									<Input required maxLength={128} value={f.id} onValueChange={(id) => update({ id })} />
								</Field.Root>
							) : (
								<div className={styles.code}>
									{t("folderID")}: {f.id}
								</div>
							)}
							<div className={styles.code}>
								{snapshot.root}/{f.path}
							</div>
							{!existing && (
								<>
									<RowNote>{t("pick")}</RowNote>
									<Field.Root>
										<Field.Label>{t("path")}</Field.Label>
										<Input
											required
											disabled={disabled}
											value={f.path}
											placeholder={t("placeholder")}
											onValueChange={(path) => {
												list(undefined);
												update({ path });
											}}
										/>
									</Field.Root>
									<div className={styles.bar}>
										<Button type="button" disabled={disabled} onClick={() => browse("")}>
											{t("browse")}
										</Button>
										{listing?.path && (
											<Button
												type="button"
												disabled={disabled}
												onClick={() => browse(listing.path.split("/").slice(0, -1).join("/"))}
											>
												{t("up")}
											</Button>
										)}
									</div>
									{listing && (
										<div className={styles.directory}>
											<Stack gap="small">
												{listing.directories.length === 0 && <RowNote>{t("empty")}</RowNote>}
												{listing.directories.map((name) => (
													<Button
														type="button"
														hierarchy="tertiary"
														disabled={disabled}
														key={name}
														onClick={() => browse([listing.path, name].filter(Boolean).join("/"))}
													>
														{name}/
													</Button>
												))}
											</Stack>
										</div>
									)}
								</>
							)}
							<strong>{t("peers")}</strong>
							{!snapshot.peers.length ? (
								<RowNote>{t("noPeers")}</RowNote>
							) : (
								<RowList>
									{snapshot.peers.map(({ peer }) => (
										<CheckRow
											key={peer.id}
											label={`${peer.name} · ${peer.id.slice(0, 7)}`}
											checked={f.peers.includes(peer.id)}
											disabled={edit.from === peer.id}
											onChange={(checked) =>
												update({
													peers: checked ? [...f.peers, peer.id] : f.peers.filter((p) => p !== peer.id),
												})
											}
										/>
									))}
								</RowList>
							)}
							<RowList>
								<PickRow
									presentation="dropdown"
									label={t("direction")}
									value={f.direction}
									options={directions.map((value) => ({ value, label: t(value) }))}
									onPick={(direction) => update({ direction })}
								/>
							</RowList>
							<RowNote>{t("directionHelp")}</RowNote>
							<RowList>
								<PickRow
									presentation="dropdown"
									label={t("versioning")}
									value={f.policy}
									options={policies.map((value) => ({ value, label: t(value) }))}
									onPick={(policy) => update({ policy })}
								/>
							</RowList>
							{f.policy === "off" ? (
								<RowNote>{t("noArchive")}</RowNote>
							) : (
								<>
									<RowNote>
										{t(
											f.policy === "staggered"
												? "staggerHelp"
												: f.policy === "simple"
													? "simpleHelp"
													: "trashHelp",
										)}{" "}
										{t("retention")}
									</RowNote>
									<Count label={t("days")} value={f.days} max={36500} onChange={(days) => update({ days })} />
									{f.policy === "simple" && (
										<Count
											label={t("keep")}
											value={f.keep}
											min={1}
											max={10000}
											onChange={(keep) => update({ keep })}
										/>
									)}
								</>
							)}
						</>
					))}
				<ErrorLine text={action.error} />
				{stale && <div role="alert">{t("stale")}</div>}
				<div className={styles.bar}>
					<Button type="submit" disabled={disabled || stale} pending={disabled}>
						{t(f && !review ? "review" : edit.kind === "peer" && edit.source !== "edit" ? "acceptPeer" : "save")}
					</Button>
					{review && (
						<Button type="button" disabled={disabled} onClick={() => show(undefined)}>
							{t("back")}
						</Button>
					)}
					<Button type="button" disabled={disabled} hierarchy="tertiary" onClick={cancel}>
						{t("cancel")}
					</Button>
				</div>
			</Stack>
		</form>
	);
}
