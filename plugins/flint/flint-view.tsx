// Flint note viewer + side pane: Obsidian-style live preview / source /
// reading modes over one raw-Markdown buffer, typed properties, outline,
// backlinks, vault search, image insert/crop and hash-checked autosave.

import { Markdown } from "@earendil-works/elanor-markdown/react";
import { Button, Chip, EmptyState, IconButton, Input, SegmentedControl, Stack } from "@earendil-works/elanor-react";
import {
	BACKGROUND_CONTEXT,
	type Context,
	lastName,
	PI_WORKSPACE,
	type SessionId,
	type WorkspaceId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { MyPreferences, readPreferenceValue } from "@earendil-works/pi-roam/v1/preferences";
import {
	CodeIcon,
	EditIcon,
	ErrorLine,
	NotAvailable,
	RowNote,
	SearchIcon,
	useAction,
	useHeld,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { type SessionTabs, useSessionTabs } from "@earendil-works/pi-roam/v1/web/coding";
import { FilePane, FilesPane, type FileViewerProps } from "@earendil-works/pi-roam/v1/web/files";
import { type PaneId, usePaneShown } from "@earendil-works/pi-roam/v1/web/layout";
import { usePreference } from "@earendil-works/pi-roam/v1/web/preferences";
import { useConversationLocation } from "@earendil-works/pi-roam/v1/web/sessions";
import { type SidePartProps, useSessionSide } from "@earendil-works/pi-roam/v1/web/transcript";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { LoadingStatus } from "../../shared/loading-status/loading-status.tsx";
import { closableSidePaneIds } from "../../shared/pane-close/pane-close.ts";
import { usePaneCloseProtection } from "../../shared/pane-close/protection.ts";
import { type SendTarget, SendToAgent } from "../../shared/send-to-agent/send-to-agent.tsx";
import { WorkspacePathFinder } from "../../shared/workspace-finder/path-typeahead.tsx";
import { type FlintHandle, FlintSurface } from "./cm-surface.tsx";
import { collectTags } from "./commands.ts";
import {
	extractMachineFromAddress,
	type FlintAsset,
	FlintAttachmentFolderPreference,
	FlintAutosavePreference,
	FlintDefaultModePreference,
	FlintFontSizePreference,
	FlintLineWrapPreference,
	type FlintMode,
	type FlintNoteSnapshot,
	FlintProseFontPreference,
	FlintReadableLinePreference,
	FlintService,
	type FlintSpot,
	FlintVimPreference,
	FlintWikilinksPreference,
	LruQueryCache,
	parseMarkdownFrontmatter,
	parseMarkdownLinkTarget,
	resolveRelativeMarkdownImagePath,
	slugifyMarkdownHeading,
} from "./contract.ts";
import { FlintPane, flintPaneKey, flintPaneRoute } from "./contract.web.ts";
import styles from "./flint.module.css";
import { applyFrontmatterEdit, type FrontmatterEdit } from "./frontmatter-edit.ts";
import { EditableFrontmatterProperties, type PropertyInput } from "./frontmatter-properties.tsx";
import type { FlintImageEditRequest, FlintLivePreviewHandlers } from "./live-preview.ts";
import { messages } from "./messages.ts";
import {
	attachmentFileName,
	clampCrop,
	countWords,
	dominantLineEnding,
	extractOutline,
	folderOf,
	fromBufferText,
	type LineEnding,
	noteTitleFromPath,
	relativePathFrom,
	toBufferText,
	uniqueFileName,
} from "./note-model.ts";
import { parseImageAltSize, type Wikilink, withImageSize } from "./obsidian-syntax.ts";
import { toReadingMarkdown } from "./reading.ts";
import { mayShareExcerpt } from "./share-context.ts";

const CURRENT = ["current"] as const;
// Vault images/links are not web URLs: route them through a same-site path the
// reading components decode, instead of letting the Markdown safety layer drop them.
const flintUrlTransform = (url: string, kind: "link" | "image", defaultUrl: string | null): string | null => {
	if (defaultUrl) return defaultUrl;
	if (kind === "image") return `/flint-asset/${encodeURIComponent(url)}`;
	return null; // local links keep their raw target for the link component
};
const EMPTY_READ = [] as const;

export interface ResolvedFlintPrefs {
	readonly vimMode: boolean;
	readonly autosave: boolean;
	readonly defaultMode: FlintMode;
	readonly fontSize: (typeof FlintFontSizePreference)["default"];
	readonly proseFont: (typeof FlintProseFontPreference)["default"];
	readonly lineWrap: boolean;
	readonly readableLine: boolean;
	readonly wikilinks: boolean;
	readonly attachmentFolder: string;
	readonly toggleVim: () => void;
	readonly toggleWrap: () => void;
}

export function useFlintPreferences(): ResolvedFlintPrefs {
	const [vimPref, setVimPref] = usePreference(FlintVimPreference);
	const [wrapPref, setWrapPref] = usePreference(FlintLineWrapPreference);
	const [autosave] = usePreference(FlintAutosavePreference);
	const [defaultMode] = usePreference(FlintDefaultModePreference);
	const [readableLine] = usePreference(FlintReadableLinePreference);
	const [wikilinks] = usePreference(FlintWikilinksPreference);
	const [attachmentFolder] = usePreference(FlintAttachmentFolderPreference);
	const fontHold = useHeld(MyPreferences, { key: FlintFontSizePreference.name }, CURRENT);
	const proseHold = useHeld(MyPreferences, { key: FlintProseFontPreference.name }, CURRENT);
	const toggleAction = useAction();
	const toggleVim = useCallback(() => {
		void toggleAction.run((ctx) => setVimPref(!vimPref, ctx));
	}, [setVimPref, toggleAction, vimPref]);
	const toggleWrap = useCallback(() => {
		void toggleAction.run((ctx) => setWrapPref(!wrapPref, ctx));
	}, [setWrapPref, toggleAction, wrapPref]);
	return {
		vimMode: vimPref,
		autosave,
		defaultMode,
		lineWrap: wrapPref,
		readableLine,
		wikilinks,
		attachmentFolder,
		fontSize:
			fontHold.kind === "ready"
				? readPreferenceValue(FlintFontSizePreference, fontHold.held.data.current)
				: FlintFontSizePreference.default,
		proseFont:
			proseHold.kind === "ready"
				? readPreferenceValue(FlintProseFontPreference, proseHold.held.data.current)
				: FlintProseFontPreference.default,
		toggleVim,
		toggleWrap,
	};
}

function resolveAmbientSessionWorkspace(el: HTMLElement | null): WorkspaceId {
	const sessionStr =
		el?.closest<HTMLElement>("[data-coding-session]")?.dataset.codingSession?.trim() ??
		document.querySelector<HTMLElement>("[data-coding-session]")?.dataset.codingSession?.trim();
	return (sessionStr as WorkspaceId | undefined) ?? PI_WORKSPACE;
}

interface RemoteConflictState {
	readonly remoteContent: string;
	readonly remoteSha256: string;
	readonly remoteMtimeMs: number;
	readonly ending: LineEnding;
}

interface PendingProperty {
	readonly input: PropertyInput;
	readonly target: string;
	readonly snapshot: FlintNoteSnapshot;
	readonly source: string;
	readonly epoch: number;
}

type Panel = "none" | "outline" | "backlinks" | "search";

function fileToBase64(file: Blob): Promise<string> {
	return file.arrayBuffer().then((buffer) => {
		const bytes = new Uint8Array(buffer);
		let binary = "";
		for (let i = 0; i < bytes.length; i += 0x8000) {
			binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
		}
		return btoa(binary);
	});
}

export function FlintFileViewer({
	file,
	onStatus,
	line,
	explicitMachine,
	explicitFolder,
	onNavigateWorkspaceFile,
	onGuardChange,
	sendTarget,
	closeKey,
}: FileViewerProps & {
	readonly explicitMachine?: MachineId | undefined;
	readonly explicitFolder?: string | undefined;
	readonly closeKey?: string | undefined;
	readonly sendTarget?: SendTarget | undefined;
	readonly onGuardChange?: (guard: (() => boolean) | undefined) => void;
	readonly onNavigateWorkspaceFile?: (targetPath: string, resolvedMachine?: MachineId, targetLine?: number) => void;
}) {
	const rootRef = useRef<HTMLDivElement>(null);
	const { t } = useMessages(messages);
	const prefs = useFlintPreferences();
	const side = useSessionSide();
	const svcHold = useHeld(FlintService, {}, EMPTY_READ);
	const client = svcHold.kind === "ready" ? svcHold.held.plain : undefined;

	const [loaded, setLoaded] = useState<FlintNoteSnapshot | null>(null);
	const [ending, setEnding] = useState<LineEnding>("\n");
	const [draft, setDraft] = useState("");
	const [dirtyImmediate, setDirtyImmediate] = useState(false);
	const [loadedTarget, setLoadedTarget] = useState<string>();
	const target = JSON.stringify([file.path, explicitMachine, explicitFolder]);
	const [pending, setPending] = useState<PendingProperty | null>(null);
	const [propertyError, setPropertyError] = useState<string>();
	const [propertyBoundary, setPropertyBoundary] = useState<string>();
	const draftProtection = useRef<"property" | "dirty" | "saving" | null>(null);
	const [docEpoch, setDocEpoch] = useState(1);
	const [cursor, setCursor] = useState<{ line: number; col: number }>({ line: 1, col: 1 });
	const [conflict, setConflict] = useState<RemoteConflictState | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | undefined>(undefined);
	const [justSaved, setJustSaved] = useState(false);
	const [chosenMode, setChosenMode] = useState<FlintMode>();
	const mode: FlintMode = chosenMode ?? (line ? "source" : prefs.defaultMode);
	const [panel, setPanel] = useState<Panel>("none");
	const [backlinks, setBacklinks] = useState<{ path: string; line: number; snippet: string }[] | null>(null);
	const [searchQuery, setSearchQuery] = useState("");
	const [searchHits, setSearchHits] = useState<{ path: string; line: number; snippet: string }[] | null>(null);
	const [missingLink, setMissingLink] = useState<Wikilink | null>(null);
	const [cropRequest, setCropRequest] = useState<FlintImageEditRequest | null>(null);
	const cmHandleRef = useRef<FlintHandle>(null);
	const imageInputRef = useRef<HTMLInputElement>(null);
	const notesRef = useRef<string[]>([]);
	const draftRef = useRef("");
	draftRef.current = draft;
	const effectiveFilePath = loaded?.path ?? file.path;
	const workspace = useCallback(() => resolveAmbientSessionWorkspace(rootRef.current), []);

	const loadAssetByPath = useCallback(
		async (path: string): Promise<FlintAsset | null> => {
			if (!client || !loaded?.machine) return null;
			return client.readAsset(
				{
					workspace: workspace(),
					machine: loaded.machine,
					...(explicitFolder !== undefined ? { folder: explicitFolder } : {}),
					path,
				},
				BACKGROUND_CONTEXT,
			);
		},
		[client, loaded?.machine, explicitFolder, workspace],
	);

	const loadImage = useMemo(() => {
		const cache = new LruQueryCache<FlintAsset>(32, 30_000);
		const requests = new Map<string, Promise<FlintAsset | null>>();
		return async (url: string) => {
			if (!client || !loaded?.machine) return null;
			const key = `${effectiveFilePath}\0${url}`;
			const cached = cache.get(key);
			if (cached) return cached;
			let request = requests.get(key);
			if (!request) {
				request = (async () => {
					const relative = resolveRelativeMarkdownImagePath(effectiveFilePath, url);
					if (relative) {
						const asset = await loadAssetByPath(relative).catch(() => null);
						if (asset) return asset;
					}
					// Obsidian resolves bare attachment names anywhere in the vault.
					const resolved = await client
						.resolveWikilink(
							{
								workspace: workspace(),
								machine: loaded.machine,
								...(explicitFolder !== undefined ? { folder: explicitFolder } : {}),
								note: url,
							},
							BACKGROUND_CONTEXT,
						)
						.catch(() => null);
					if (!resolved || resolved.kind !== "file") return null;
					return loadAssetByPath(resolved.resolvedPath).catch(() => null);
				})()
					.then((asset) => {
						if (asset) cache.set(key, asset);
						return asset;
					})
					.finally(() => requests.delete(key));
				requests.set(key, request);
			}
			return request;
		};
	}, [client, effectiveFilePath, loaded?.machine, explicitFolder, loadAssetByPath, workspace]);

	const warnPending = useCallback(() => {
		setPropertyBoundary(t("frontmatterFinishFirst"));
		const form = rootRef.current?.querySelector("[data-flint-frontmatter-pending]");
		if (!form?.contains(document.activeElement)) {
			form
				?.querySelector<HTMLElement>(
					"input:not([type=hidden]), [data-flint-frontmatter-check], [data-flint-frontmatter-cancel]",
				)
				?.focus();
		}
	}, [t]);

	const refuseReplacingFile = useCallback(() => {
		switch (draftProtection.current) {
			case "property":
				warnPending();
				return true;
			case "saving":
				setError(t("finishSaveBeforeOpen"));
				return true;
			case "dirty":
				setError(t("discardBeforeOpen"));
				return true;
			default:
				return false;
		}
	}, [t, warnPending]);

	const openResolved = useCallback(
		(path: string, machine: MachineId, targetLine: number | undefined, modKey: boolean) => {
			if (onNavigateWorkspaceFile && !modKey) {
				onNavigateWorkspaceFile(path, machine, targetLine);
				return;
			}
			side?.open(FlintPane, { machine, path, line: targetLine }, modKey ? { focus: false } : { pending: true });
		},
		[onNavigateWorkspaceFile, side],
	);

	const navigateWikilink = useCallback(
		(link: Wikilink, modKey: boolean) => {
			if (!client || !loaded?.machine) return;
			if (!link.note) {
				if (link.heading) cmHandleRef.current?.jumpToHeading(link.heading);
				return;
			}
			if (!modKey && !onNavigateWorkspaceFile && refuseReplacingFile()) return;
			void (async () => {
				try {
					const resolved = await client.resolveWikilink(
						{
							workspace: workspace(),
							machine: loaded.machine,
							...(explicitFolder !== undefined ? { folder: explicitFolder } : {}),
							note: link.note,
						},
						BACKGROUND_CONTEXT,
					);
					if (resolved.kind === "missing") {
						setMissingLink(link);
						return;
					}
					if (resolved.kind === "directory") {
						side?.open(FilesPane, { spot: { machine: resolved.machine, path: resolved.resolvedPath } });
						return;
					}
					let targetLine: number | undefined;
					if (link.heading) {
						const snap = await client
							.readNote(
								{ workspace: workspace(), machine: resolved.machine, path: resolved.resolvedPath },
								BACKGROUND_CONTEXT,
							)
							.catch(() => null);
						if (snap) {
							const slug = slugifyMarkdownHeading(link.heading);
							targetLine = extractOutline(snap.content).find(
								(h) => slugifyMarkdownHeading(h.text) === slug,
							)?.line;
						}
					}
					if (resolved.resolvedPath === effectiveFilePath && targetLine) {
						cmHandleRef.current?.jumpToLine(targetLine);
						return;
					}
					openResolved(resolved.resolvedPath, resolved.machine, targetLine, modKey);
				} catch (err) {
					setError(err instanceof Error ? err.message : String(err));
				}
			})();
		},
		[
			client,
			loaded?.machine,
			explicitFolder,
			workspace,
			refuseReplacingFile,
			onNavigateWorkspaceFile,
			side,
			openResolved,
			effectiveFilePath,
		],
	);

	const navigateRelativeLink = useCallback(
		(rawHref: string, modKey: boolean) => {
			const parsed = parseMarkdownLinkTarget(effectiveFilePath, rawHref);
			if (!parsed) return;
			if (parsed.kind === "external") {
				window.open(parsed.href, "_blank", "noopener,noreferrer");
				return;
			}
			if (parsed.kind === "anchor") {
				cmHandleRef.current?.jumpToHeading(parsed.fragment);
				return;
			}
			if (!client) return;
			if (!modKey && !onNavigateWorkspaceFile && refuseReplacingFile()) return;
			void (async () => {
				try {
					const resolved = await client.resolveTarget(
						{
							workspace: workspace(),
							...(loaded?.machine ? { machine: loaded.machine } : {}),
							...(explicitFolder !== undefined ? { folder: explicitFolder } : {}),
							path: parsed.path,
						},
						BACKGROUND_CONTEXT,
					);
					if (resolved.kind === "directory") {
						side?.open(FilesPane, { spot: { machine: resolved.machine, path: resolved.resolvedPath } });
						return;
					}
					if (/\.(?:md|markdown|mdx)$/i.test(resolved.resolvedPath)) {
						openResolved(resolved.resolvedPath, resolved.machine, parsed.line, modKey);
					} else {
						side?.open(
							FilePane,
							{ machine: resolved.machine, path: resolved.resolvedPath },
							modKey ? { focus: false } : { pending: true },
						);
					}
				} catch (err) {
					setError(err instanceof Error ? err.message : String(err));
				}
			})();
		},
		[
			client,
			effectiveFilePath,
			explicitFolder,
			loaded?.machine,
			workspace,
			refuseReplacingFile,
			onNavigateWorkspaceFile,
			side,
			openResolved,
		],
	);

	useEffect(() => {
		const el = rootRef.current;
		if (!el) return;
		const onCustomLink = (ev: Event) => {
			const custom = ev as CustomEvent<{ rawUrl?: string; modKey?: boolean }>;
			if (custom.detail?.rawUrl) navigateRelativeLink(custom.detail.rawUrl, custom.detail.modKey === true);
		};
		el.addEventListener("rcarmo-flint-link", onCustomLink);
		return () => el.removeEventListener("rcarmo-flint-link", onCustomLink);
	}, [navigateRelativeLink]);

	const handlers: FlintLivePreviewHandlers = useMemo(
		() => ({
			onWikilink: navigateWikilink,
			onTag: (tag) => {
				setPanel("search");
				setSearchQuery(`#${tag}`);
			},
			onImageEdit: (request) => setCropRequest(request),
			loadEmbed: async (note) => {
				if (!client || !loaded?.machine) return null;
				const resolved = await client.resolveWikilink(
					{
						workspace: workspace(),
						machine: loaded.machine,
						...(explicitFolder !== undefined ? { folder: explicitFolder } : {}),
						note,
					},
					BACKGROUND_CONTEXT,
				);
				if (resolved.kind !== "file") return null;
				const snap = await client.readNote(
					{ workspace: workspace(), machine: resolved.machine, path: resolved.resolvedPath },
					BACKGROUND_CONTEXT,
				);
				const parsed = parseMarkdownFrontmatter(snap.content);
				const body = parsed ? snap.content.split("\n").slice(parsed.endLine).join("\n") : snap.content;
				return { title: noteTitleFromPath(resolved.resolvedPath), text: toBufferText(body).trim().slice(0, 1500) };
			},
		}),
		[navigateWikilink, client, loaded?.machine, explicitFolder, workspace],
	);

	const blockedTarget =
		loadedTarget !== undefined && loadedTarget !== target && (pending !== null || busy || draft !== loaded?.content);
	useEffect(() => {
		if (blockedTarget || svcHold.kind === "loading" || draftProtection.current) return;
		let cancelled = false;
		onStatus({ kind: "loading" });
		const canLoad = () => {
			if (cancelled) return false;
			if (!draftProtection.current) return true;
			onStatus({ kind: "shown" });
			return false;
		};
		const load = async () => {
			const targetMachine = explicitMachine ?? extractMachineFromAddress(window.location.href, file.path);
			if (client) {
				try {
					const snap = await client.readNote(
						{
							workspace: workspace(),
							...(targetMachine !== undefined ? { machine: targetMachine } : {}),
							...(explicitFolder !== undefined ? { folder: explicitFolder } : {}),
							path: file.path,
						},
						BACKGROUND_CONTEXT,
					);
					if (!canLoad()) return;
					setEnding(dominantLineEnding(snap.content));
					const buffer = toBufferText(snap.content);
					setLoadedTarget(target);
					setLoaded({ ...snap, content: buffer });
					setDraft(buffer);
					setDirtyImmediate(false);
					setConflict(null);
					setError(undefined);
					setDocEpoch((n) => n + 1);
					onStatus({ kind: "shown" });
					return;
				} catch (err) {
					if (!canLoad()) return;
					onStatus({ kind: "failed", text: err instanceof Error ? err.message : String(err) });
					return;
				}
			}
			try {
				const text = await file.text(BACKGROUND_CONTEXT);
				if (!canLoad()) return;
				if (text === undefined) {
					onStatus({ kind: "failed", text: "Note cannot be displayed as UTF-8 text." });
					return;
				}
				setEnding(dominantLineEnding(text));
				const buffer = toBufferText(text);
				setLoadedTarget(target);
				setLoaded({
					machine: "readonly" as MachineId,
					path: file.path,
					content: buffer,
					size: file.size,
					mtimeMs: 0,
					sha256: "readonly",
					writable: false,
				});
				setDraft(buffer);
				setDirtyImmediate(false);
				setDocEpoch((n) => n + 1);
				onStatus({ kind: "shown" });
			} catch (err) {
				if (canLoad()) onStatus({ kind: "failed", text: err instanceof Error ? err.message : String(err) });
			}
		};
		void load();
		return () => {
			cancelled = true;
		};
	}, [client, explicitFolder, explicitMachine, file, onStatus, svcHold.kind, target, blockedTarget, workspace]);

	// Completion sources: vault note names, refreshed when the note changes.
	useEffect(() => {
		void effectiveFilePath;
		if (!client || !loaded?.machine) return;
		let cancelled = false;
		void client
			.findFiles(
				{
					workspace: workspace(),
					machine: loaded.machine,
					...(explicitFolder !== undefined ? { folder: explicitFolder } : {}),
					query: "",
					limit: 50,
				},
				BACKGROUND_CONTEXT,
			)
			.then((found) => {
				if (cancelled) return;
				notesRef.current = found.items
					.filter((item) => item.kind === "file" && /\.(?:md|markdown|mdx)$/i.test(item.path))
					.map((item) => item.displayPath.replace(/\.(?:md|markdown|mdx)$/i, ""));
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [client, loaded?.machine, explicitFolder, workspace, effectiveFilePath]);

	const dirty = loaded !== null && (draft !== loaded.content || dirtyImmediate);
	const shown = usePaneShown();
	const protection = pending ? "property" : busy ? "saving" : dirty ? "dirty" : null;
	const blocked = protection !== null;
	usePaneCloseProtection(FlintPane.part, closeKey, blocked);
	useLayoutEffect(() => {
		draftProtection.current = protection;
		onGuardChange?.(blocked ? refuseReplacingFile : undefined);
		return () => onGuardChange?.(undefined);
	}, [blocked, onGuardChange, protection, refuseReplacingFile]);

	const refusePending = useCallback(() => {
		if (!pending) return false;
		warnPending();
		return true;
	}, [pending, warnPending]);

	const cancelProperty = () => {
		setPending(null);
		setPropertyError(undefined);
		setPropertyBoundary(undefined);
	};

	const applyPropertyEdit = useCallback(
		(edit: FrontmatterEdit): boolean => {
			const current = cmHandleRef.current?.documentText() ?? draft;
			const result = applyFrontmatterEdit(current, edit);
			if (!result.ok) {
				setPropertyError(
					result.reason === "duplicate-key"
						? t("frontmatterDuplicateKey", edit.type === "rename" ? edit.newKey : edit.key)
						: result.reason === "invalid-key"
							? t("frontmatterInvalidKey")
							: result.reason === "number-type"
								? t("frontmatterNumberType")
								: t("frontmatterInvalidValue"),
				);
				return false;
			}
			if (result.markdown !== current) {
				cmHandleRef.current?.replaceDocument(result.markdown);
				setDraft(result.markdown);
				setDirtyImmediate(true);
				setJustSaved(false);
			}
			return true;
		},
		[draft, t],
	);

	const applyProperty = (edit: FrontmatterEdit | null): boolean => {
		if (
			!pending ||
			!client ||
			!loaded?.writable ||
			busy ||
			pending.target !== target ||
			loadedTarget !== target ||
			pending.snapshot !== loaded ||
			pending.epoch !== docEpoch
		) {
			setPropertyError(t("frontmatterStale"));
			return false;
		}
		if (edit && !applyPropertyEdit(edit)) return false;
		cancelProperty();
		return true;
	};

	const saveBuffer = useCallback(
		async (force = false) => {
			if (refusePending()) return;
			if (!client || !loaded || !loaded.writable || busy) return;
			const content = cmHandleRef.current?.documentText() ?? draft;
			if (content === loaded.content && !force) {
				setDirtyImmediate(false);
				return;
			}
			setBusy(true);
			setError(undefined);
			try {
				const res = await client.saveNote(
					{
						workspace: workspace(),
						machine: loaded.machine,
						path: loaded.path,
						content: fromBufferText(content, ending),
						expectedSha256: force && conflict ? conflict.remoteSha256 : loaded.sha256,
					},
					BACKGROUND_CONTEXT,
				);
				if (!res.ok) {
					setConflict({
						remoteContent: toBufferText(res.remoteContent),
						remoteSha256: res.remoteSha256,
						remoteMtimeMs: res.remoteMtimeMs,
						ending: dominantLineEnding(res.remoteContent),
					});
					return;
				}
				setConflict(null);
				setLoaded({ ...loaded, content, size: res.size, mtimeMs: res.mtimeMs, sha256: res.sha256 });
				const current = cmHandleRef.current?.documentText() ?? draftRef.current;
				if (current === content) {
					setDraft(content);
					setDirtyImmediate(false);
					setJustSaved(true);
				} else {
					// Typed during the save: keep the newer draft, still dirty.
					setDraft(current);
					setDirtyImmediate(true);
				}
			} catch (err) {
				setError(err instanceof Error ? err.message : String(err));
			} finally {
				setBusy(false);
			}
		},
		[busy, client, conflict, draft, loaded, refusePending, workspace, ending],
	);

	// Autosave: Obsidian writes continuously; Flint debounces and the server
	// still refuses to overwrite a changed file.
	useEffect(() => {
		void draft;
		if (!prefs.autosave || !dirty || !loaded?.writable || pending || conflict || busy) return;
		const timer = setTimeout(() => void saveBuffer(false), 1500);
		return () => clearTimeout(timer);
	}, [prefs.autosave, dirty, draft, loaded?.writable, pending, conflict, busy, saveBuffer]);

	const handleReloadRemote = () => {
		if (refusePending() || !loaded || !conflict || busy) return;
		setEnding(conflict.ending);
		setLoaded({
			...loaded,
			content: conflict.remoteContent,
			sha256: conflict.remoteSha256,
			mtimeMs: conflict.remoteMtimeMs,
			size: new TextEncoder().encode(conflict.remoteContent).byteLength,
		});
		setDraft(conflict.remoteContent);
		setDirtyImmediate(false);
		setConflict(null);
		cmHandleRef.current?.replaceDocument(conflict.remoteContent);
	};

	const handleRevert = () => {
		if (refusePending() || !loaded || busy) return;
		setDraft(loaded.content);
		setDirtyImmediate(false);
		setConflict(null);
		cmHandleRef.current?.replaceDocument(loaded.content);
	};

	const insertImageFiles = useCallback(
		async (files: readonly File[]) => {
			if (!client || !loaded?.writable || !loaded.machine || mode === "reading" || pending) return;
			if (!cmHandleRef.current) return;
			let inserted = 0;
			try {
				const noteFolder = folderOf(effectiveFilePath);
				const sub = prefs.attachmentFolder.trim().replace(/^\/+|\/+$/g, "");
				const destFolder = sub ? `${noteFolder}/${sub}` : noteFolder;
				const existing = await client
					.listFolder(
						{ workspace: workspace(), machine: loaded.machine, path: destFolder || "." },
						BACKGROUND_CONTEXT,
					)
					.catch(() => null);
				const taken = new Set(existing?.entries.map((e) => e.name) ?? []);
				for (const file of files) {
					const name = uniqueFileName(attachmentFileName(file.name, new Date()), taken);
					taken.add(name);
					const path = destFolder ? `${destFolder}/${name}` : name;
					await client.writeAsset(
						{
							workspace: workspace(),
							machine: loaded.machine,
							path,
							base64: await fileToBase64(file),
						},
						BACKGROUND_CONTEXT,
					);
					const insert = prefs.wikilinks
						? `![[${sub ? `${sub}/` : ""}${name}]]\n`
						: `![${name.replace(/\.[^.]+$/, "")}](${encodeURI(sub ? `${sub}/${name}` : name)})\n`;
					cmHandleRef.current?.insertAtCursor(insert);
					inserted++;
				}
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				setError(inserted > 0 ? `${inserted} image(s) inserted; then: ${message}` : message);
			}
		},
		[client, loaded, effectiveFilePath, prefs.attachmentFolder, prefs.wikilinks, workspace, mode, pending],
	);

	const createMissingNote = useCallback(async () => {
		if (!client || !loaded?.machine || !missingLink) return;
		try {
			const name = /\.[A-Za-z0-9]{1,8}$/.test(missingLink.note) ? missingLink.note : `${missingLink.note}.md`;
			const snap = await client.createNote(
				{
					workspace: workspace(),
					machine: loaded.machine,
					...(explicitFolder !== undefined ? { folder: explicitFolder } : {}),
					path: name,
					content: `# ${noteTitleFromPath(name)}\n`,
				},
				BACKGROUND_CONTEXT,
			);
			setMissingLink(null);
			openResolved(snap.path, snap.machine, undefined, false);
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		}
	}, [client, loaded?.machine, missingLink, explicitFolder, workspace, openResolved]);

	useEffect(() => {
		if (panel !== "backlinks" || !client || !loaded?.machine) return;
		let cancelled = false;
		setBacklinks(null);
		const title = noteTitleFromPath(effectiveFilePath);
		void client
			.searchNotes(
				{
					workspace: workspace(),
					machine: loaded.machine,
					...(explicitFolder !== undefined ? { folder: explicitFolder } : {}),
					query: `[[${title}`,
					limit: 100,
				},
				BACKGROUND_CONTEXT,
			)
			.then((res) => {
				if (!cancelled) setBacklinks(res.hits.filter((hit) => hit.path !== effectiveFilePath));
			})
			.catch(() => {
				if (!cancelled) setBacklinks([]);
			});
		return () => {
			cancelled = true;
		};
	}, [panel, client, loaded?.machine, explicitFolder, workspace, effectiveFilePath]);

	useEffect(() => {
		if (panel !== "search" || !client || !loaded?.machine || searchQuery.trim().length < 2) return;
		let cancelled = false;
		const timer = setTimeout(() => {
			void client
				.searchNotes(
					{
						workspace: workspace(),
						machine: loaded.machine,
						...(explicitFolder !== undefined ? { folder: explicitFolder } : {}),
						query: searchQuery.trim(),
						limit: 100,
					},
					BACKGROUND_CONTEXT,
				)
				.then((res) => {
					if (!cancelled) setSearchHits(res.hits);
				})
				.catch(() => {
					if (!cancelled) setSearchHits([]);
				});
		}, 300);
		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
	}, [panel, searchQuery, client, loaded?.machine, explicitFolder, workspace]);

	const live = mode === "live";
	const hasFence = /^\s*(?:---|\+\+\+|%(?:YAML|TAG))/.test(draft);
	const parsedFrontmatter = useMemo(
		() => (hasFence && mode !== "source" ? parseMarkdownFrontmatter(draft) : null),
		[draft, hasFence, mode],
	);
	const outline = useMemo(() => (panel === "outline" ? extractOutline(draft) : []), [panel, draft]);
	const counts = useMemo(() => countWords(draft), [draft]);

	const properties =
		loaded && mode !== "source" ? (
			<EditableFrontmatterProperties
				errors={[propertyError, propertyBoundary].filter((text): text is string => text !== undefined)}
				markdown={hasFence ? (parsedFrontmatter?.rawBlock ?? draft) : ""}
				onApply={applyProperty}
				onBegin={(input) => {
					if (!pending && client && loaded.writable && !busy && loadedTarget === target) {
						setChosenMode(mode);
						setPending({ input, target, snapshot: loaded, source: draft, epoch: docEpoch });
					}
				}}
				onCancel={cancelProperty}
				onDirectEdit={(edit) => {
					if (!pending && loaded.writable && !busy) applyPropertyEdit(edit);
				}}
				onInput={(input) => {
					setPending((current) => current && { ...current, input });
					setPropertyError(undefined);
					setPropertyBoundary(undefined);
				}}
				onInvalid={() => setPropertyError(t("frontmatterInvalidNative"))}
				parsed={parsedFrontmatter}
				pending={pending?.input ?? null}
				writable={Boolean(client) && loaded.writable && !busy && loadedTarget === target}
			/>
		) : null;

	const statusBar = loaded && (
		<Stack direction="row" align="center" wrap="wrap" gap="small" className={styles.footer}>
			<Stack direction="row" gap="small" align="center" wrap="wrap" className={styles.metaCluster}>
				<span className={styles.cursorPos} data-flint-cursor="">
					{t("cursorPosition", cursor.line, cursor.col)}
				</span>
				<span className={styles.cursorPos} data-flint-word-count="">
					{t("wordCount", counts.words)} · {t("characterCount", counts.characters)}
				</span>
				<output
					className={
						!loaded.writable
							? styles.stateText
							: dirty
								? `${styles.stateText} ${styles.stateDirty}`
								: justSaved
									? `${styles.stateText} ${styles.stateSaved}`
									: styles.stateText
					}
					data-flint-status={!loaded.writable ? "readonly" : dirty ? "dirty" : "clean"}
				>
					{!loaded.writable
						? t("statusReadOnly")
						: dirty
							? t("statusModified")
							: justSaved
								? t("statusSaved")
								: ""}
				</output>
			</Stack>
			<Stack direction="row" gap="xSmall" align="center" wrap="wrap" className={styles.headTools}>
				<Button
					density="compact"
					hierarchy={prefs.lineWrap ? "secondary" : "tertiary"}
					className={styles.preference}
					aria-pressed={prefs.lineWrap}
					data-flint-toggle-wrap=""
					onClick={prefs.toggleWrap}
					title={t("wrapToggleTitle")}
				>
					{t("wrapToggleLabel")}
				</Button>
				<Button
					density="compact"
					hierarchy={prefs.vimMode ? "secondary" : "tertiary"}
					className={styles.preference}
					aria-pressed={prefs.vimMode}
					data-flint-toggle-vim=""
					onClick={prefs.toggleVim}
					title={t("vimToggleTitle")}
				>
					{t("vimToggleLabel")}
				</Button>
				<IconButton
					data-flint-find=""
					density="compact"
					hierarchy="tertiary"
					aria-label={t("searchButton")}
					title={t("searchButton")}
					onClick={() => cmHandleRef.current?.openFind()}
				>
					<SearchIcon />
				</IconButton>
			</Stack>
		</Stack>
	);

	const sidePanel =
		panel === "none" ? null : (
			<aside className={styles.sidePanel} data-flint-panel={panel}>
				{panel === "outline" &&
					(outline.length === 0 ? (
						<RowNote>{t("outlineEmpty")}</RowNote>
					) : (
						outline.map((heading) => (
							<Button
								key={`${heading.line}-${heading.text}`}
								className={styles.outlineItem}
								density="compact"
								hierarchy="tertiary"
								onClick={() => {
									setChosenMode(mode === "reading" ? "live" : mode);
									requestAnimationFrame(() => cmHandleRef.current?.jumpToLine(heading.line));
								}}
								type="button"
							>
								<span style={{ paddingLeft: `${(heading.level - 1) * 14}px` }}>{heading.text}</span>
							</Button>
						))
					))}
				{panel === "backlinks" &&
					(backlinks === null ? (
						<RowNote>{t("backlinksLoading")}</RowNote>
					) : backlinks.length === 0 ? (
						<RowNote>{t("backlinksEmpty")}</RowNote>
					) : (
						backlinks.map((hit) => (
							<button
								key={`${hit.path}:${hit.line}`}
								className={styles.searchHit}
								onClick={() => loaded && openResolved(hit.path, loaded.machine, hit.line, false)}
								type="button"
							>
								{noteTitleFromPath(hit.path)}
								<span className={styles.searchSnippet}>{hit.snippet}</span>
							</button>
						))
					))}
				{panel === "search" && (
					<>
						<Input
							aria-label={t("searchVaultPlaceholder")}
							autoComplete="off"
							onValueChange={setSearchQuery}
							placeholder={t("searchVaultPlaceholder")}
							value={searchQuery}
						/>
						{searchHits !== null && searchHits.length === 0 && <RowNote>{t("searchVaultEmpty")}</RowNote>}
						{(searchHits ?? []).map((hit) => (
							<button
								key={`${hit.path}:${hit.line}`}
								className={styles.searchHit}
								onClick={() => loaded && openResolved(hit.path, loaded.machine, hit.line, false)}
								type="button"
							>
								{noteTitleFromPath(hit.path)}
								<span className={styles.searchSnippet}>{hit.snippet}</span>
							</button>
						))}
					</>
				)}
			</aside>
		);

	const commandOptions = useMemo(
		() => ({
			wikilinks: prefs.wikilinks,
			sources: {
				notes: () => notesRef.current,
				tags: () => collectTags(draftRef.current),
			},
			onInsertImage: () => imageInputRef.current?.click(),
		}),
		[prefs.wikilinks],
	);
	const readingComponents = useMemo(
		() => ({
			link: ({ children, target }: { children?: React.ReactNode; target?: unknown }) => {
				const raw =
					target && typeof target === "object" && "raw" in target
						? String((target as { raw?: unknown }).raw ?? "")
						: target && typeof target === "object" && "href" in target
							? String((target as { href?: unknown }).href ?? "")
							: "";
				if (raw.startsWith("#flint-wiki:")) {
					const note = decodeURIComponent(raw.slice("#flint-wiki:".length));
					const hash = note.indexOf("#");
					return (
						<a
							href={raw}
							onClick={(event) => {
								event.preventDefault();
								navigateWikilink(
									{
										from: 0,
										to: 0,
										embed: false,
										target: note,
										note: hash >= 0 ? note.slice(0, hash) : note,
										heading: hash >= 0 ? note.slice(hash + 1) : undefined,
										blockId: undefined,
										alias: undefined,
										width: undefined,
										height: undefined,
										display: note,
									},
									event.metaKey || event.ctrlKey,
								);
							}}
						>
							{children}
						</a>
					);
				}
				if (raw.startsWith("#flint-tag:")) {
					return (
						<a
							href={raw}
							onClick={(event) => {
								event.preventDefault();
								setPanel("search");
								setSearchQuery(`#${decodeURIComponent(raw.slice("#flint-tag:".length))}`);
							}}
						>
							{children}
						</a>
					);
				}
				return (
					<a
						href={raw || "#"}
						onClick={(event) => {
							if (/^https?:/i.test(raw)) return;
							event.preventDefault();
							if (raw.startsWith("#")) {
								const slug = slugifyMarkdownHeading(decodeURIComponent(raw.slice(1)));
								const heading = rootRef.current?.querySelectorAll(
									"[data-flint-reading] h1, [data-flint-reading] h2, [data-flint-reading] h3, [data-flint-reading] h4, [data-flint-reading] h5, [data-flint-reading] h6",
								);
								for (const el of heading ?? []) {
									if (slugifyMarkdownHeading(el.textContent ?? "") === slug) {
										el.scrollIntoView({ block: "start" });
										break;
									}
								}
								return;
							}
							navigateRelativeLink(raw, event.metaKey || event.ctrlKey);
						}}
						rel="noopener noreferrer"
						target={/^https?:/i.test(raw) ? "_blank" : undefined}
					>
						{children}
					</a>
				);
			},
			image: ({ alt, src }: { alt: string; src: unknown }) => (
				<ReadingImage alt={alt} loadImage={loadImage} src={String(src)} />
			),
		}),
		[loadImage, navigateRelativeLink, navigateWikilink],
	);

	return (
		<div
			className={styles.view}
			data-flint-viewer={file.path}
			onKeyDownCapture={(event) => {
				if (
					(event.ctrlKey || event.metaKey) &&
					!event.altKey &&
					event.key.toLowerCase() === "s" &&
					(pending ||
						event.nativeEvent
							.composedPath()
							.some((el) => el instanceof HTMLElement && el.hasAttribute("data-table-editor")))
				) {
					event.preventDefault();
					event.stopPropagation();
					void saveBuffer(false);
				}
				if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "e") {
					event.preventDefault();
					setChosenMode(mode === "reading" ? "live" : "reading");
				}
			}}
			ref={rootRef}
		>
			{loaded ? (
				<>
					<header className={styles.bar} data-flint-bar="">
						<SegmentedControl.Root<FlintMode>
							aria-label={t("markdownMode")}
							data-flint-modes=""
							density="compact"
							value={[mode]}
							onValueChange={([next]) => {
								if (next && next !== mode && !refusePending()) setChosenMode(next);
							}}
						>
							<SegmentedControl.Item value="live" data-flint-mode="live">
								<EditIcon size={14} /> {t("liveMode")}
							</SegmentedControl.Item>
							<SegmentedControl.Item value="source" data-flint-mode="source">
								<CodeIcon size={14} /> {t("sourceMode")}
							</SegmentedControl.Item>
							<SegmentedControl.Item value="reading" data-flint-mode="reading">
								{t("readingMode")}
							</SegmentedControl.Item>
						</SegmentedControl.Root>
						<Stack direction="row" gap="xSmall" align="center" wrap="wrap" className={styles.headTools}>
							<Button
								density="compact"
								hierarchy={panel === "outline" ? "secondary" : "tertiary"}
								onClick={() => setPanel(panel === "outline" ? "none" : "outline")}
								type="button"
							>
								{t("outlineButton")}
							</Button>
							<Button
								density="compact"
								hierarchy={panel === "backlinks" ? "secondary" : "tertiary"}
								onClick={() => setPanel(panel === "backlinks" ? "none" : "backlinks")}
								type="button"
							>
								{t("backlinksButton")}
							</Button>
							<Button
								density="compact"
								hierarchy={panel === "search" ? "secondary" : "tertiary"}
								onClick={() => setPanel(panel === "search" ? "none" : "search")}
								type="button"
							>
								{t("searchButton")}
							</Button>
							{loaded.writable && mode !== "reading" && (
								<Button
									density="compact"
									hierarchy="tertiary"
									onClick={() => imageInputRef.current?.click()}
									type="button"
								>
									{t("insertImageButton")}
								</Button>
							)}
							<input
								accept="image/*"
								hidden
								multiple
								onChange={(event) => {
									const files = [...(event.target.files ?? [])];
									event.target.value = "";
									if (files.length) void insertImageFiles(files);
								}}
								ref={imageInputRef}
								type="file"
							/>
							{sendTarget && (
								<SendToAgent
									compact
									disabled={!shown}
									t={t}
									source={t("paneTitle")}
									target={sendTarget}
									context={() => {
										const fileRef = t("shareFile", file.path);
										if (mode !== "source") return fileRef;
										const selected = cmHandleRef.current?.selectedExcerpt();
										if (
											!selected ||
											!mayShareExcerpt(loaded.path, selected.text) ||
											!mayShareExcerpt(file.path, selected.text)
										)
											return fileRef;
										return [
											fileRef,
											dirty ? t("shareDraft") : null,
											t("shareSelected", selected.firstLine, selected.lastLine),
											selected.text,
											selected.truncated ? t("shareTruncated") : null,
										]
											.filter((line) => line !== null)
											.join("\n");
									}}
								/>
							)}
							{loaded.writable && (dirty || pending) ? (
								<Button
									className={styles.action}
									density="compact"
									disabled={busy}
									hierarchy="tertiary"
									onClick={handleRevert}
								>
									{t("revertButton")}
								</Button>
							) : null}
							{loaded.writable ? (
								<Button
									className={styles.action}
									density="compact"
									pending={busy}
									disabled={!dirty && !pending && conflict === null}
									hierarchy={dirty ? "primary" : "secondary"}
									onClick={() => void saveBuffer(false)}
								>
									{t("saveButton")}
								</Button>
							) : null}
						</Stack>
					</header>

					<ErrorLine text={error ?? (blockedTarget ? t("discardBeforeOpen") : undefined)} />

					{missingLink && (
						<div className={styles.conflictBanner} data-flint-missing-link="" role="alert">
							<span>{t("unresolvedLink", missingLink.note)}</span>
							<div className={styles.conflictActions}>
								<Button density="compact" hierarchy="secondary" onClick={() => setMissingLink(null)}>
									{t("frontmatterCancel")}
								</Button>
								<Button density="compact" onClick={() => void createMissingNote()}>
									{t("createNoteButton")}
								</Button>
							</div>
						</div>
					)}

					{conflict ? (
						<div className={styles.conflictBanner} data-flint-conflict="" role="alert">
							<span>{t("statusConflict")}</span>
							<div className={styles.conflictActions}>
								<Button
									className={styles.action}
									density="compact"
									disabled={busy}
									hierarchy="secondary"
									onClick={handleReloadRemote}
								>
									{t("reloadDiskButton")}
								</Button>
								<Button
									className={styles.action}
									density="compact"
									disabled={busy}
									onClick={() => void saveBuffer(true)}
								>
									{t("overwriteButton")}
								</Button>
							</div>
						</div>
					) : null}

					{mode !== "source" && (
						<div className={styles.liveProperties} data-flint-live-properties="">
							{properties}
						</div>
					)}
					<div className={styles.workspace}>
						{mode === "reading" ? (
							<div
								className={prefs.readableLine ? styles.reading : `${styles.reading} ${styles.readingWide}`}
								data-flint-reading=""
							>
								<Markdown
									components={readingComponents}
									text={toReadingMarkdown(draft)}
									urlTransform={flintUrlTransform}
								/>
							</div>
						) : (
							<div className={styles.buffer}>
								<FlintSurface
									askedLine={line}
									className={styles.cmHost}
									commandOptions={commandOptions}
									fontSize={prefs.fontSize}
									handleRef={cmHandleRef}
									handlers={handlers}
									initialValue={draft}
									label={file.name}
									lineWrap={prefs.lineWrap}
									livePreview={live}
									loadImage={loadImage}
									onChange={(next) => {
										setDraft(next);
										if (loaded && next === loaded.content) setDirtyImmediate(false);
										if (justSaved) setJustSaved(false);
									}}
									onCursorChange={setCursor}
									onDirty={() => {
										setDirtyImmediate(true);
										setJustSaved(false);
									}}
									onImageFiles={(files) => void insertImageFiles(files)}
									onSaveShortcut={() => void saveBuffer(false)}
									propertyLines={live ? (parsedFrontmatter?.endLine ?? 0) : 0}
									proseFont={prefs.proseFont}
									readableLine={prefs.readableLine}
									valueRevision={docEpoch}
									vimMode={prefs.vimMode}
									writable={loaded.writable && !pending}
								/>
							</div>
						)}
						{sidePanel}
					</div>
					{statusBar}
				</>
			) : null}
			{cropRequest && loaded && client && (
				<CropDialog
					loadImage={loadImage}
					onCancel={() => setCropRequest(null)}
					onError={setError}
					onSaved={(nextSource) => {
						const current = cmHandleRef.current?.documentText() ?? draft;
						if (current.slice(cropRequest.from, cropRequest.to) !== cropRequest.source) return false;
						const next = current.slice(0, cropRequest.from) + nextSource + current.slice(cropRequest.to);
						cmHandleRef.current?.replaceDocument(next);
						setDraft(next);
						setDirtyImmediate(true);
						setCropRequest(null);
						return true;
					}}
					request={cropRequest}
					writeAsset={async (path, base64, overwrite) => {
						await client.writeAsset(
							{ workspace: workspace(), machine: loaded.machine, path, base64, overwrite },
							BACKGROUND_CONTEXT,
						);
					}}
					noteFolder={folderOf(effectiveFilePath)}
				/>
			)}
		</div>
	);
}

function ReadingImage({
	alt,
	src,
	loadImage,
}: {
	readonly alt: string;
	readonly src: string;
	readonly loadImage: (url: string) => Promise<FlintAsset | null>;
}) {
	const [blobUrl, setBlobUrl] = useState<string>();
	const decoded = (() => {
		const raw = src.startsWith("/flint-asset/") ? src.slice("/flint-asset/".length) : src;
		try {
			return decodeURIComponent(raw);
		} catch {
			return raw;
		}
	})();
	useEffect(() => {
		let url: string | undefined;
		let cancelled = false;
		void loadImage(decoded).then((asset) => {
			if (!asset || cancelled) return;
			url = URL.createObjectURL(
				new Blob([Uint8Array.from(atob(asset.base64), (c) => c.charCodeAt(0))], { type: asset.mime }),
			);
			setBlobUrl(url);
		});
		return () => {
			cancelled = true;
			if (url) URL.revokeObjectURL(url);
		};
	}, [decoded, loadImage]);
	const { width, alt: cleanAlt } = parseImageAltSize(alt);
	if (!blobUrl) return <span>{cleanAlt || decoded}</span>;
	return <img alt={cleanAlt} src={blobUrl} width={width} />;
}

function CropDialog({
	request,
	loadImage,
	writeAsset,
	noteFolder,
	onCancel,
	onSaved,
	onError,
}: {
	readonly request: FlintImageEditRequest;
	readonly loadImage: (url: string) => Promise<FlintAsset | null>;
	readonly writeAsset: (path: string, base64: string, overwrite: boolean) => Promise<void>;
	readonly noteFolder: string;
	readonly onCancel: () => void;
	readonly onSaved: (nextSource: string) => boolean;
	readonly onError: (message: string) => void;
}) {
	const { t } = useMessages(messages);
	const [blobUrl, setBlobUrl] = useState<string>();
	const [assetPath, setAssetPath] = useState<string | null>(null);
	const [box, setBox] = useState({ x: 0.1, y: 0.1, width: 0.8, height: 0.8 });
	const [replace, setReplace] = useState(false);
	const [alt, setAlt] = useState(parseImageAltSize(request.alt).alt);
	const [width, setWidth] = useState(String(parseImageAltSize(request.alt).width ?? ""));
	const [busy, setBusy] = useState(false);
	const imgRef = useRef<HTMLImageElement>(null);
	const dragRef = useRef<{ mode: "move" | "resize"; startX: number; startY: number; box: typeof box } | null>(null);

	useEffect(() => {
		let url: string | undefined;
		let cancelled = false;
		void (async () => {
			const asset = await loadImage(request.url);
			if (cancelled) return;
			setAssetPath(asset?.path ?? null);
			if (asset) {
				url = URL.createObjectURL(
					new Blob([Uint8Array.from(atob(asset.base64), (c) => c.charCodeAt(0))], { type: asset.mime }),
				);
				setBlobUrl(url);
			}
		})();
		return () => {
			cancelled = true;
			if (url) URL.revokeObjectURL(url);
		};
	}, [loadImage, request.url]);

	const apply = async () => {
		const img = imgRef.current;
		if (!img || !assetPath) return;
		setBusy(true);
		try {
			const ext = assetPath.split(".").at(-1)?.toLowerCase() ?? "";
			const mime =
				ext === "png"
					? "image/png"
					: ext === "jpg" || ext === "jpeg"
						? "image/jpeg"
						: ext === "webp"
							? "image/webp"
							: null;
			if (!mime) throw new Error(t("cropUnsupported"));
			const rect = clampCrop(
				{
					x: box.x * img.naturalWidth,
					y: box.y * img.naturalHeight,
					width: box.width * img.naturalWidth,
					height: box.height * img.naturalHeight,
				},
				img.naturalWidth,
				img.naturalHeight,
			);
			const canvas = document.createElement("canvas");
			canvas.width = rect.width;
			canvas.height = rect.height;
			const ctx = canvas.getContext("2d");
			if (!ctx) throw new Error("Canvas is unavailable in this browser.");
			ctx.drawImage(img, rect.x, rect.y, rect.width, rect.height, 0, 0, rect.width, rect.height);
			const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, mime, 0.92));
			if (!blob || blob.type !== mime) throw new Error(t("cropUnsupported"));
			const base64 = await fileToBase64(blob);
			const parsedWidth = Number(width);
			const hasWidth = Number.isFinite(parsedWidth) && parsedWidth > 0;
			let nextSource: string;
			if (replace) {
				await writeAsset(assetPath, base64, true);
				nextSource = request.source;
				if (!nextSource.startsWith("![[")) {
					const urlMatch = /\]\(([^)]+)\)$/.exec(nextSource);
					if (urlMatch) nextSource = `![${alt}](${urlMatch[1]})`;
				} else if (alt.trim() && !hasWidth) {
					nextSource = nextSource.replace(/\|[^\]]*\]\]$/, `|${alt}]]`);
					if (!nextSource.includes("|")) nextSource = nextSource.replace(/\]\]$/, `|${alt}]]`);
				}
			} else {
				const name = assetPath.split("/").at(-1) ?? "image.png";
				const dot = name.lastIndexOf(".");
				const stem = dot > 0 ? name.slice(0, dot) : name;
				const suffix = dot > 0 ? name.slice(dot) : ".png";
				const folder = folderOf(assetPath) || noteFolder;
				let croppedPath = "";
				for (let attempt = 0; attempt < 100; attempt++) {
					const croppedName = attempt === 0 ? `${stem}-cropped${suffix}` : `${stem}-cropped ${attempt}${suffix}`;
					croppedPath = folder ? `${folder}/${croppedName}` : croppedName;
					try {
						await writeAsset(croppedPath, base64, false);
						break;
					} catch (err) {
						if (!/already exists/i.test(err instanceof Error ? err.message : String(err)) || attempt === 99)
							throw err;
					}
				}
				const rel = relativePathFrom(noteFolder, croppedPath);
				if (request.source.startsWith("![[")) {
					const target = rel.startsWith("../") ? (croppedPath.split("/").at(-1) ?? croppedPath) : rel;
					nextSource = alt.trim() && !hasWidth ? `![[${target}|${alt}]]` : `![[${target}]]`;
				} else {
					nextSource = `![${alt}](${encodeURI(rel)})`;
				}
			}
			if (hasWidth) nextSource = withImageSize(nextSource, parsedWidth);
			else if (width.trim() === "") nextSource = withImageSize(nextSource, undefined);
			if (!onSaved(nextSource)) onError(t("cropSourceChanged"));
		} catch (err) {
			onError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(false);
		}
	};

	const onPointer = (mode: "move" | "resize") => (event: React.PointerEvent) => {
		event.preventDefault();
		event.stopPropagation();
		dragRef.current = { mode, startX: event.clientX, startY: event.clientY, box };
		const move = (e: PointerEvent) => {
			const drag = dragRef.current;
			const stage = imgRef.current?.getBoundingClientRect();
			if (!drag || !stage) return;
			const dx = (e.clientX - drag.startX) / stage.width;
			const dy = (e.clientY - drag.startY) / stage.height;
			if (drag.mode === "move") {
				setBox({
					...drag.box,
					x: Math.max(0, Math.min(1 - drag.box.width, drag.box.x + dx)),
					y: Math.max(0, Math.min(1 - drag.box.height, drag.box.y + dy)),
				});
			} else {
				setBox({
					...drag.box,
					width: Math.max(0.05, Math.min(1 - drag.box.x, drag.box.width + dx)),
					height: Math.max(0.05, Math.min(1 - drag.box.y, drag.box.height + dy)),
				});
			}
		};
		const up = () => {
			dragRef.current = null;
			window.removeEventListener("pointermove", move);
			window.removeEventListener("pointerup", up);
		};
		window.addEventListener("pointermove", move);
		window.addEventListener("pointerup", up);
	};

	return (
		<div className={styles.cropBackdrop} data-flint-crop-dialog="">
			<div className={styles.cropCard} role="dialog" aria-label={t("cropTitle")}>
				<strong>{t("cropTitle")}</strong>
				{blobUrl ? (
					<div className={styles.cropStage}>
						<img alt={alt} ref={imgRef} src={blobUrl} />
						<div
							className={styles.cropBox}
							onPointerDown={onPointer("move")}
							style={{
								left: `${box.x * 100}%`,
								top: `${box.y * 100}%`,
								width: `${box.width * 100}%`,
								height: `${box.height * 100}%`,
							}}
						>
							<span
								onPointerDown={onPointer("resize")}
								style={{
									position: "absolute",
									right: -8,
									bottom: -8,
									width: 16,
									height: 16,
									cursor: "nwse-resize",
									background: "var(--semantic-color-border-information)",
									borderRadius: 3,
								}}
							/>
						</div>
					</div>
				) : (
					<RowNote>{t("loading")}</RowNote>
				)}
				<Stack direction="row" gap="small" align="center" wrap="wrap">
					<Input
						aria-label={t("imageAltLabel")}
						onValueChange={setAlt}
						placeholder={t("imageAltLabel")}
						value={alt}
					/>
					<Input
						aria-label={t("imageWidthLabel")}
						onValueChange={setWidth}
						placeholder={t("imageWidthLabel")}
						value={width}
					/>
					<label>
						<input checked={replace} onChange={(e) => setReplace(e.target.checked)} type="checkbox" />{" "}
						{t("cropReplaceLabel")}
					</label>
				</Stack>
				<Stack direction="row" gap="small" align="center">
					<Button density="compact" hierarchy="tertiary" onClick={onCancel} type="button">
						{t("cropCancel")}
					</Button>
					<Button
						density="compact"
						disabled={!blobUrl || busy}
						pending={busy}
						onClick={() => void apply()}
						type="button"
					>
						{t("cropApply")}
					</Button>
				</Stack>
			</div>
		</div>
	);
}

function flintTabs(tabs: SessionTabs, spot: FlintSpot | undefined) {
	if (!spot)
		return tabs.views
			.filter((view) => view.closable && view.pane === `side:${FlintPane.part}`)
			.map((view) => view.pane);
	const key = flintPaneKey(spot);
	return closableSidePaneIds(tabs.views, FlintPane.part, (piece) => {
		const parsed = flintPaneRoute.parse(piece);
		return !!parsed && flintPaneKey(parsed.value) === key;
	});
}

export function FlintSidePane({ session, conversation, route }: SidePartProps<FlintSpot | undefined>) {
	const { t } = useMessages(messages);
	const hold = useHeld(FlintService, {}, EMPTY_READ);
	const client = hold.kind === "ready" ? hold.held.plain : undefined;
	const tabs = useSessionTabs();
	const side = useSessionSide();
	const convLoc = useConversationLocation(session, conversation);
	const sessionMachine = convLoc.kind === "ready" ? (convLoc.chosen?.machine ?? undefined) : undefined;
	const sessionFolder = convLoc.kind === "ready" ? (convLoc.chosen?.folder ?? undefined) : undefined;

	const routePath = route.value?.path;
	const routeMachine = route.value?.machine;
	const [pathInput, setPathInput] = useState(routePath ?? "");
	const [localSpot, setLocalSpot] = useState<FlintSpot>();
	const [checkedFile, setCheckedFile] = useState<FlintSpot>();
	const [loadErr, setLoadErr] = useState<string>();
	const [loadingFile, setLoadingFile] = useState(false);
	const guard = useRef<(() => boolean) | undefined>(undefined);
	const replacing = useRef<{ from: PaneId; to: FlintSpot } | null>(null);
	const onGuardChange = useCallback((next: (() => boolean) | undefined) => {
		guard.current = next;
	}, []);
	useEffect(() => {
		const move = replacing.current;
		if (!tabs || !move || tabs.shown === move.from) return;
		replacing.current = null;
		if (!guard.current && flintTabs(tabs, move.to).includes(tabs.shown)) tabs.close([move.from]);
	}, [tabs]);
	const onStatus = useCallback((status: Parameters<FileViewerProps["onStatus"]>[0]) => {
		setLoadingFile(status.kind === "loading");
		setLoadErr(status.kind === "failed" ? status.text : undefined);
	}, []);
	const active = localSpot ?? route.value;
	const effectiveMachine = active?.machine ?? sessionMachine;
	const effectiveFolder = effectiveMachine === sessionMachine ? sessionFolder : undefined;

	useEffect(() => {
		setPathInput(routePath ?? "");
		setLocalSpot(undefined);
		setLoadErr(undefined);
	}, [routePath]);

	const resolvePath = useCallback(
		async (path: string, context: Context) => {
			if (!client) return;
			setLoadErr(undefined);
			try {
				const target = await client.resolveTarget(
					{
						workspace: session,
						...(effectiveMachine !== undefined ? { machine: effectiveMachine } : {}),
						...(effectiveFolder !== undefined ? { folder: effectiveFolder } : {}),
						path,
					},
					context,
				);
				if (context.abortSignal?.aborted) return;
				if (target.kind === "missing") {
					setLoadErr(t("missingFile"));
					return;
				}
				return { kind: target.kind, machine: target.machine, path: target.resolvedPath };
			} catch (err) {
				if (!context.abortSignal?.aborted) setLoadErr(err instanceof Error ? err.message : String(err));
			}
		},
		[client, effectiveMachine, effectiveFolder, session, t],
	);

	useEffect(() => {
		if (!client || !routePath || !routeMachine || localSpot) return;
		const controller = new AbortController();
		setLoadingFile(true);
		void resolvePath(routePath, withAbortSignal(controller.signal, BACKGROUND_CONTEXT)).then((target) => {
			if (controller.signal.aborted) return;
			setLoadingFile(false);
			if (target?.kind === "file") setCheckedFile({ machine: routeMachine, path: routePath });
			if (target?.kind === "directory") {
				const directory = target.path.endsWith("/") ? target.path : `${target.path}/`;
				setPathInput((current) => (current === routePath ? directory : current));
			}
		});
		return () => controller.abort();
	}, [routePath, routeMachine, localSpot, client, resolvePath]);

	const activePath =
		localSpot?.path ??
		(checkedFile?.machine === routeMachine && checkedFile?.path === routePath ? routePath : undefined);
	const syntheticFile = useMemo(() => {
		if (activePath === undefined || !client) return undefined;
		return {
			name: lastName(activePath) || activePath,
			path: activePath,
			size: 0,
			text: async () => {
				const snap = await client.readNote(
					{
						workspace: session,
						...(effectiveMachine !== undefined ? { machine: effectiveMachine } : {}),
						...(effectiveFolder !== undefined ? { folder: effectiveFolder } : {}),
						path: activePath,
					},
					BACKGROUND_CONTEXT,
				);
				return snap.content;
			},
			url: async () => "",
			page: async () => "",
		};
	}, [activePath, client, effectiveFolder, effectiveMachine, session]);

	function replaceFile(path: string, machine = effectiveMachine, line?: number) {
		if (!machine || guard.current?.()) return;
		const spot = { machine, path, line };
		setLoadErr(undefined);
		setPathInput(path);
		if (!side || !tabs) {
			setLocalSpot(spot);
			return;
		}
		const sources = flintTabs(tabs, route.value);
		const from = sources.length === 1 ? sources[0] : undefined;
		if (!from) return;
		if (flintPaneKey(route.value) === flintPaneKey(spot)) {
			setCheckedFile(spot);
			return;
		}
		replacing.current = { from, to: spot };
		const existing = flintTabs(tabs, spot)[0];
		if (existing) tabs.show(existing);
		else route.replace(spot);
	}

	const createNote = async (name: string) => {
		if (!client) return;
		try {
			const snap = await client.createNote(
				{
					workspace: session,
					...(effectiveMachine !== undefined ? { machine: effectiveMachine } : {}),
					...(effectiveFolder !== undefined ? { folder: effectiveFolder } : {}),
					path: name,
					content: `# ${noteTitleFromPath(name)}\n`,
				},
				BACKGROUND_CONTEXT,
			);
			replaceFile(snap.path, snap.machine);
		} catch (err) {
			// Daily note may already exist: open it instead.
			const message = err instanceof Error ? err.message : String(err);
			if (/already exists/.test(message)) {
				const resolved = await client
					.resolveTarget(
						{
							workspace: session,
							...(effectiveMachine !== undefined ? { machine: effectiveMachine } : {}),
							...(effectiveFolder !== undefined ? { folder: effectiveFolder } : {}),
							path: name,
						},
						BACKGROUND_CONTEXT,
					)
					.catch(() => null);
				if (resolved?.kind === "file") {
					replaceFile(resolved.resolvedPath, resolved.machine);
					return;
				}
			}
			setLoadErr(message);
		}
	};

	if (hold.kind === "loading") {
		return (
			<div className={styles.view} data-flint-pane="loading">
				<LoadingStatus label={t("loading")} />
			</div>
		);
	}
	if (hold.kind === "unavailable") {
		return (
			<div className={styles.view} data-flint-pane="unavailable">
				<NotAvailable />
				<RowNote>{hold.why ?? t("unavailable")}</RowNote>
			</div>
		);
	}
	if (hold.kind === "failed") {
		return (
			<div className={styles.view} data-flint-pane="failed">
				<ErrorLine text={hold.error} />
			</div>
		);
	}

	const today = new Date();
	const dailyName = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}.md`;

	return (
		<section
			aria-label={t("paneTitle")}
			className={styles.view}
			data-coding-session={session as SessionId}
			data-flint-pane="ready"
		>
			<WorkspacePathFinder
				resolvePath={resolvePath}
				findFiles={hold.held.plain.findFiles}
				folder={effectiveFolder}
				machine={effectiveMachine}
				folderLabel={t("typeaheadFolder")}
				noMatchesLabel={t("typeaheadNoMatches")}
				openLabel={t("openFileButton")}
				placeholder={t("pathPlaceholder")}
				onChange={setPathInput}
				onOpenFile={replaceFile}
				value={pathInput}
				workspace={session}
			/>
			<Stack direction="row" gap="xSmall" align="center" wrap="wrap">
				<Button
					density="compact"
					hierarchy="tertiary"
					onClick={() =>
						void createNote(`Untitled ${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.md`)
					}
					type="button"
				>
					{t("newNoteButton")}
				</Button>
				<Button density="compact" hierarchy="tertiary" onClick={() => void createNote(dailyName)} type="button">
					{t("commandDailyNote")}
				</Button>
				<Chip.Root density="compact" variant="soft">
					<Chip.Label>{dailyName}</Chip.Label>
				</Chip.Root>
			</Stack>
			<ErrorLine text={loadErr} />
			<LoadingStatus label={loadingFile ? t("loading") : undefined} />
			{syntheticFile ? (
				<FlintFileViewer
					explicitFolder={effectiveFolder}
					explicitMachine={effectiveMachine}
					file={syntheticFile}
					key={`${effectiveMachine ?? "auto"}:${activePath}`}
					line={active?.line}
					closeKey={flintPaneKey(route.value)}
					onGuardChange={onGuardChange}
					onNavigateWorkspaceFile={replaceFile}
					onStatus={onStatus}
					sendTarget={{ session, conversation }}
				/>
			) : (
				<EmptyState.Root data-flint-empty="">
					<EmptyState.Body>
						<EmptyState.Copy>
							<EmptyState.Description>{t("emptyPane")}</EmptyState.Description>
						</EmptyState.Copy>
					</EmptyState.Body>
				</EmptyState.Root>
			)}
		</section>
	);
}
