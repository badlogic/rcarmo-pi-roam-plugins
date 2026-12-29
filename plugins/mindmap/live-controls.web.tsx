import { Button } from "@earendil-works/elanor-react";
import { callerKeyOf } from "@earendil-works/pi-roam/v1";
import { Popover, RowNote, useMessages, usePopup } from "@earendil-works/pi-roam/v1/web";
import { PresenceCursor } from "../../shared/presence-cursor/presence-cursor.tsx";
import { type MindmapChangeRecord, type MindmapPoint, type MindmapViewer, messages } from "./contract.ts";
import type { MindmapLayoutResult, MindmapViewportTransform } from "./layout.ts";
import styles from "./mindmap.module.css";
import { type MindmapRoomRead, useMindmapCursors } from "./presence.web.tsx";

export const viewerKey = (viewer: MindmapViewer): string => JSON.stringify([callerKeyOf(viewer.by), viewer.tab]);

export function MindmapLiveControls({
	people,
	following,
	onFollow,
	activity,
	activeChange,
	canInspect,
	onHighlight,
	guide,
	onDismissGuide,
}: {
	readonly people: readonly MindmapViewer[];
	readonly following: string | null;
	readonly onFollow: (key: string | null) => void;
	readonly activity: readonly MindmapChangeRecord[];
	readonly activeChange: string | null;
	readonly canInspect: (entry: MindmapChangeRecord) => boolean;
	readonly onHighlight: (change: MindmapChangeRecord | null) => void;
	readonly guide: MindmapViewer | undefined;
	readonly onDismissGuide: () => void;
}) {
	const { t } = useMessages(messages);
	const participants = usePopup();
	const changes = usePopup();
	return (
		<div className={styles.toolbarGroup} data-mindmap-live-controls="">
			<Popover.Root popup={participants}>
				<Popover.Trigger render={<Button density="compact" hierarchy="secondary" data-mindmap-people="" />}>
					{t("participantsCount", people.length)}
				</Popover.Trigger>
				<Popover.Portal>
					<Popover.Positioner align="start" side="bottom" sideOffset={4}>
						<Popover.Popup aria-label={t("participantsHeading")} className={styles.popoverBody}>
							<h4 className={styles.popoverHeading}>{t("participantsHeading")}</h4>
							{people.length === 0 ? (
								<RowNote>{t("participantsEmpty")}</RowNote>
							) : (
								<ul className={styles.liveList}>
									{people.map((one) => {
										const key = viewerKey(one);
										return (
											<li key={key}>
												<Button
													aria-pressed={key === following}
													disabled={!one.viewport}
													density="compact"
													hierarchy="secondary"
													data-mindmap-follow={key}
													onClick={() => onFollow(key === following ? null : key)}
												>
													{key === following
														? t("followingParticipant", one.name)
														: t("followParticipant", one.name)}
												</Button>
											</li>
										);
									})}
								</ul>
							)}
						</Popover.Popup>
					</Popover.Positioner>
				</Popover.Portal>
			</Popover.Root>
			{following ? (
				<Button density="compact" hierarchy="secondary" onClick={() => onFollow(null)}>
					{t("stopFollowing")}
				</Button>
			) : null}
			<Popover.Root popup={changes}>
				<Popover.Trigger render={<Button density="compact" hierarchy="secondary" data-mindmap-activity="" />}>
					{t("activityButton")}
				</Popover.Trigger>
				<Popover.Portal>
					<Popover.Positioner align="start" side="bottom" sideOffset={4}>
						<Popover.Popup aria-label={t("activityHeading")} className={styles.popoverBody}>
							<h4 className={styles.popoverHeading}>{t("activityHeading")}</h4>
							<RowNote>{t("activityScope")}</RowNote>
							{activeChange ? (
								<Button density="compact" hierarchy="secondary" onClick={() => onHighlight(null)}>
									{t("activityClearHighlights")}
								</Button>
							) : null}
							{activity.length === 0 ? (
								<RowNote>{t("activityEmpty")}</RowNote>
							) : (
								<ol className={styles.liveList}>
									{[...activity].reverse().map((entry) => {
										const actor =
											entry.actor.kind === "external" ? t("externalUpdateActor") : entry.actor.name;
										return (
											<li className={styles.liveEntry} key={entry.id}>
												<strong>{actor}</strong>
												<span>{entry.summary}</span>
												{entry.deletedNodes.length > 0 ? (
													<RowNote>
														{t(
															"activityDeleted",
															entry.deletedNodes
																.slice(0, 5)
																.map((node) => node.title)
																.join(", "),
														)}
													</RowNote>
												) : null}
												<Button
													aria-label={t("activityInspectNamed", entry.summary)}
													aria-pressed={entry.id === activeChange}
													disabled={!canInspect(entry)}
													density="compact"
													hierarchy="secondary"
													data-mindmap-activity-item={entry.id}
													onClick={() => onHighlight(entry.id === activeChange ? null : entry)}
												>
													{t("activityInspect")}
												</Button>
											</li>
										);
									})}
								</ol>
							)}
						</Popover.Popup>
					</Popover.Positioner>
				</Popover.Portal>
			</Popover.Root>
			{guide ? (
				<Button density="compact" hierarchy="secondary" onClick={onDismissGuide}>
					{t("dismissGuidance")}
				</Button>
			) : null}
		</div>
	);
}

function resolvePoint(point: MindmapPoint, layout: MindmapLayoutResult, toLocal: ReadonlyMap<string, string>) {
	if (!point.nodeId) return point;
	const id = toLocal.get(point.nodeId),
		node = id ? layout.nodeById.get(id) : undefined;
	return node ? { x: node.x + (point.offsetX ?? 0), y: node.y + (point.offsetY ?? 0) } : undefined;
}

// Owns motion subscriptions so high-frequency cursor updates do not rerender the editable tree.
export function MindmapLiveOverlay({
	read,
	visible,
	myTab,
	toLocal,
	revision,
	layout,
	transform,
	guide,
}: {
	readonly read: MindmapRoomRead;
	readonly visible: boolean;
	readonly myTab: string;
	readonly toLocal: ReadonlyMap<string, string>;
	readonly revision: string;
	readonly layout: MindmapLayoutResult;
	readonly transform: MindmapViewportTransform;
	readonly guide: MindmapViewer | undefined;
}) {
	const cursors = useMindmapCursors(read, myTab);
	if (!visible) return null;
	const anchored = guide?.point ? layout.nodeById.get(guide.point) : undefined;
	const position = (point: Pick<MindmapPoint, "x" | "y">) => ({
		left: transform.panX + point.x * transform.zoom,
		top: transform.panY + point.y * transform.zoom,
	});
	return (
		<div className={styles.liveOverlay}>
			<div aria-hidden="true">
				{[...cursors].map(([key, { name, cursor, pulse, who, revision: pointRevision }]) => {
					if (!cursor || pointRevision !== revision) return null;
					const p = resolvePoint(cursor, layout, toLocal);
					return p ? (
						<PresenceCursor
							key={key}
							identity={key}
							name={name}
							x={transform.panX + p.x * transform.zoom}
							y={transform.panY + p.y * transform.zoom}
							shape={who.kind === "agent" ? "arrow" : "dot"}
							{...(pulse !== undefined ? { pulseKey: pulse } : {})}
						/>
					) : null;
				})}
				{anchored ? (
					<span className={styles.guidePoint} data-mindmap-guide-point="" style={position(anchored)} />
				) : null}
			</div>
			{guide?.callouts?.map((callout, i) => {
				const node = layout.nodeById.get(callout.nodeId);
				if (!node) return null;
				return (
					<div
						className={styles.liveCallout}
						data-mindmap-guide-callout=""
						data-tone={callout.tone}
						key={`${callout.nodeId}:${i}`}
						style={position({ x: node.x, y: node.y + node.height / 2 })}
					>
						<strong>{callout.label}</strong>
						{callout.detail ? <span>{callout.detail}</span> : null}
					</div>
				);
			})}
		</div>
	);
}
