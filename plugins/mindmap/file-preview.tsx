import { Button } from "@earendil-works/elanor-react";
import { BACKGROUND_CONTEXT, isFullPath, type SessionId, withAbortSignal } from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { FILES_TEXT_MAX } from "@earendil-works/pi-roam/v1/files";
import { useHeld, useMessages } from "@earendil-works/pi-roam/v1/web";
import type { FileViewerProps } from "@earendil-works/pi-roam/v1/web/files";
import { useSessionSide } from "@earendil-works/pi-roam/v1/web/transcript";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isMindmapPath, MINDMAP_MAX_BYTES, MindmapService, messages, parseMindmapYaml } from "./contract.ts";
import { MindmapPane } from "./contract.web.ts";
import { computeMindmapLayout } from "./layout.ts";
import styles from "./mindmap.module.css";
import { useActiveColorScheme } from "./mindmap-view.tsx";
import { renderMindmapExportSvg } from "./svg-export.ts";

// Optional host contract in PATCHES.md. Never infer these from the active conversation or page address.
type Location = {
	readonly session: SessionId;
	readonly machine: MachineId;
	readonly area: string;
	readonly path: string;
};
const EMPTY = [] as const;
function preview(text: string) {
	const parsed = parseMindmapYaml(text);
	if (!parsed.ok) return;
	const doc = parsed.document;
	return { text, doc, layout: computeMindmapLayout(doc) };
}
export function MindmapFilePreview({
	file,
	onStatus,
	fileLocation,
}: FileViewerProps & { readonly fileLocation?: Location | undefined }) {
	const { t } = useMessages(messages);
	const scheme = useActiveColorScheme();
	const [result, setResult] = useState<{ file: typeof file; map: NonNullable<ReturnType<typeof preview>> }>();
	useEffect(() => {
		const abort = new AbortController();
		if (file.size > FILES_TEXT_MAX) {
			onStatus({ kind: "failed", text: t("previewLarge") });
			return;
		}
		onStatus({ kind: "loading" });
		setResult(undefined);
		const read = async () => {
			if (file.size > MINDMAP_MAX_BYTES || !isMindmapPath(file.path)) return;
			const text = await file.text(withAbortSignal(abort.signal, BACKGROUND_CONTEXT));
			if (text === undefined || abort.signal.aborted) return;
			return preview(text);
		};
		void read()
			.catch(() => undefined)
			.then((map) => {
				if (abort.signal.aborted) return;
				if (!map) {
					onStatus({ kind: "failed", text: t("previewFailed") });
					return;
				}
				setResult({ file, map });
				onStatus({ kind: "shown" });
			});
		return () => abort.abort();
	}, [file, onStatus, t]);
	const map = result?.file === file ? result.map : undefined;
	const image = useMemo(
		() =>
			map &&
			`data:image/svg+xml;charset=utf-8,${encodeURIComponent(renderMindmapExportSvg(map.doc, map.layout, { scheme }).svg)}`,
		[map, scheme],
	);
	if (!map) return null;
	return (
		<section className={styles.preview} data-mindmap-preview={scheme}>
			{fileLocation && fileLocation.path === file.path && isFullPath(file.path) && file.path === file.path.trim() ? (
				<OpenEditor
					key={JSON.stringify([fileLocation.area, fileLocation.session, fileLocation.machine, file.path])}
					size={file.size}
					location={fileLocation}
					text={map.text}
				/>
			) : (
				<span>{t("previewOnly")}</span>
			)}
			<img src={image} alt={map.doc.root.text} />
		</section>
	);
}

// The Files read authorises only the preview. Require the exact same bytes and a writable,
// canonical Mindmap snapshot both before offering Edit and again at the actual click.
function OpenEditor({ location, text, size }: { location: Location; text: string; size: number }) {
	const { t } = useMessages(messages);
	const side = useSessionSide();
	const hold = useHeld(MindmapService, {}, EMPTY);
	const client = hold.kind === "ready" ? hold.held.plain : undefined;
	const { area, session, machine, path } = location;
	const [state, setState] = useState<"preview" | "ready" | "pending" | "changed">("preview");
	const open = useRef<((button: HTMLButtonElement) => void) | undefined>(undefined);
	useLayoutEffect(() => {
		setState("preview");
		if (!client || !side || side.area !== area) return;
		const controller = new AbortController();
		const ctx = withAbortSignal(controller.signal, BACKGROUND_CONTEXT);
		const check = async () => {
			const snapshot = await client.readFile(
				{ workspace: session, machine, path, expectedCanonicalPath: path },
				ctx,
			);
			return snapshot.valid &&
				snapshot.writable &&
				snapshot.machine === machine &&
				snapshot.path === path &&
				snapshot.size === size &&
				// Files decodes with TextDecoder, which consumes exactly one initial UTF-8 BOM.
				(snapshot.content.startsWith("\uFEFF") ? snapshot.content.slice(1) : snapshot.content) === text
				? snapshot.revision
				: undefined;
		};
		void check()
			.catch(() => undefined)
			.then((revision) => {
				if (!revision || controller.signal.aborted) return;
				setState("ready");
				const action = (button: HTMLButtonElement) => {
					open.current = undefined;
					setState("pending");
					void check()
						.catch(() => undefined)
						.then((current) => {
							if (controller.signal.aborted) return;
							if (
								current !== revision ||
								!button.isConnected ||
								!button.getClientRects().length ||
								button.closest("[hidden],[inert]")
							) {
								setState("changed");
								return;
							}
							open.current = action;
							setState("ready");
							side.open(MindmapPane, { machine, path }, { pending: false, focus: true });
						});
				};
				open.current = action;
			});
		return () => {
			controller.abort();
			open.current = undefined;
		};
	}, [area, client, machine, path, session, side, text, size]);
	if (state === "preview" || state === "changed")
		return <span>{t(state === "changed" ? "previewChanged" : "previewOnly")}</span>;
	return (
		<Button pending={state === "pending"} onClick={(event) => open.current?.(event.currentTarget)}>
			{t("openEditor")}
		</Button>
	);
}
