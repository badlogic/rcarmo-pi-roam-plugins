// Use native Thing Settings for privacy guidance and live linked records.
import { Button, EmptyState, Stack } from "@earendil-works/elanor-react";
import { defineFacet, type JsonValue, type Static, Translations } from "@earendil-works/pi-roam/v1";
import {
	ErrorLine,
	InputRow,
	type MakeProps,
	NotAvailable,
	RowHeading,
	RowList,
	RowNote,
	type ThingSettingsProps,
	thingPage,
	useAction,
	useMakeState,
	useMessages,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { useState } from "react";
import { LoadingStatus } from "../../shared/loading-status/loading-status.tsx";
import { type ArchiveId, ArchiveKind, ContactKind, OrgKindThing, type PinInput } from "./contract.ts";
import { CrmIcon } from "./icon.tsx";
import { messages } from "./messages.ts";
import styles from "./web.module.css";

const READ = [] as const;

function CrmEmpty({ text }: { readonly text: string }) {
	return (
		<EmptyState.Root data-crm-empty="">
			<EmptyState.Body>
				<EmptyState.Copy>
					<EmptyState.Description>{text}</EmptyState.Description>
				</EmptyState.Copy>
			</EmptyState.Body>
		</EmptyState.Root>
	);
}

function RecordValue({ value }: { readonly value: JsonValue }) {
	const { t } = useMessages(messages);
	const entries: [string, JsonValue][] =
		value !== null && typeof value === "object" ? Object.entries(value) : [["value", value]];
	const fields = entries.filter(([, item]) => item != null);
	if (!fields.length) return <CrmEmpty text={t("noFields")} />;
	return (
		<>
			<RowHeading>{t("recordFields")}</RowHeading>
			<RowList data={{ "data-crm-record": "" }}>
				{fields.map(([field, item]) => (
					<ValueRow
						key={field}
						data={{ "data-crm-record-field": "" }}
						label={field === "value" ? t("recordValue") : field.replaceAll("_", " ")}
						value={
							<span className={styles.recordValue}>
								{typeof item === "object" ? (JSON.stringify(item) ?? String(item)) : String(item)}
							</span>
						}
					/>
				))}
			</RowList>
		</>
	);
}

function ArchiveSettings() {
	const { t } = useMessages(messages);
	return (
		<Stack gap="small" align="stretch">
			<RowNote>{t("archiveNote")}</RowNote>
			<RowNote>{t("operatorNote")}</RowNote>
		</Stack>
	);
}

function PinMake({ onState }: MakeProps<Static<typeof PinInput>>) {
	const { t } = useMessages(messages);
	const [archive, setArchive] = useState("");
	const [row, setRow] = useState("");
	const number = Number(row);
	useMakeState(
		onState,
		() =>
			!archive.trim() || !Number.isSafeInteger(number) || number < 1
				? { kind: "missing", line: t("missingTarget") }
				: // The Thing server verifies the typed ID against the archive kind and Read grant before making the link.
					{ kind: "ready", input: { archive: archive.trim() as ArchiveId, row: number } },
		[archive, number, t],
	);
	return (
		<RowList>
			<InputRow label={t("archiveId")} value={archive} onChange={setArchive} />
			<InputRow label={t("rowId")} value={row} onChange={setRow} />
		</RowList>
	);
}

function ContactSettings({ held }: ThingSettingsProps<typeof ContactKind, typeof READ>) {
	return <RecordSettings read={held.can.read} />;
}
function OrgSettings({ held }: ThingSettingsProps<typeof OrgKindThing, typeof READ>) {
	return <RecordSettings read={held.can.read} />;
}
function RecordSettings({
	read,
}: {
	read: ThingSettingsProps<typeof ContactKind, typeof READ>["held"]["can"]["read"];
}) {
	const { t } = useMessages(messages);
	const action = useAction(read);
	const [value, setValue] = useState<JsonValue>();
	return (
		<Stack gap="small" align="stretch">
			<RowNote>{t("pinNote")}</RowNote>
			{read ? (
				<>
					<Button
						data-crm-read-record=""
						pending={action.pending}
						onClick={() =>
							void action.run(async (ctx) => {
								setValue(undefined);
								setValue((await read.record({}, ctx)).data);
							})
						}
					>
						{value === undefined ? t("openRecord") : t("refresh")}
					</Button>
					<LoadingStatus label={action.pending ? t("loadingRecord") : undefined} />
					<ErrorLine text={action.error} />
					{value === undefined && !action.pending && <RowNote>{t("recordPrompt")}</RowNote>}
					{value === null && <CrmEmpty text={t("noRecord")} />}
					{value !== undefined && value !== null && <RecordValue value={value} />}
				</>
			) : (
				<>
					<NotAvailable />
					<RowNote>{t("recordUnavailable")}</RowNote>
				</>
			)}
		</Stack>
	);
}

export default defineFacet((_host, self) => {
	self.contribute(Translations, messages.translations);
	thingPage(self, ArchiveKind, {
		title: messages.message("archive"),
		icon: CrmIcon,
		views: [],
		configuration: true,
		settings: { component: ArchiveSettings, read: READ },
	});
	thingPage(self, ContactKind, {
		title: messages.message("contact"),
		icon: CrmIcon,
		views: [],
		make: { component: PinMake },
		settings: { component: ContactSettings, read: READ },
	});
	thingPage(self, OrgKindThing, {
		title: messages.message("org"),
		icon: CrmIcon,
		views: [],
		make: { component: PinMake },
		settings: { component: OrgSettings, read: READ },
	});
});
