import { IconButton } from "@earendil-works/elanor-react";
import { CloseIcon, Popover } from "@earendil-works/pi-roam/v1/web";
import { type ReactNode, type RefObject, useId, useRef } from "react";
import styles from "./shortcut-reference.module.css";

export type ShortcutRow = {
	readonly id: string;
	readonly action: string;
	/** The host's formatted first key, a local gesture, or null when the command has no binding. */
	readonly shortcut: string | null;
	readonly gesture?: true;
	readonly defaults?: readonly string[];
};

export type ShortcutGroup = {
	readonly id: string;
	readonly title: string;
	readonly rows: readonly ShortcutRow[];
};

const SHIFT_INSIDE = { side: "shift", align: "shift", fallbackAxisSide: "none" } as const;

/** A scrollable lookup table. The caller owns opening, focus return and command resolution. */
export function ShortcutReference({
	pane,
	labels,
	groups,
	notes,
	footerAction,
}: {
	readonly pane: RefObject<HTMLElement | null>;
	readonly labels: {
		readonly title: string;
		readonly close: string;
		readonly action: string;
		readonly shortcut: string;
		readonly unassigned: string;
		readonly defaults: string;
	};
	readonly groups: readonly ShortcutGroup[];
	readonly notes: readonly string[];
	readonly footerAction?: ReactNode;
}) {
	const scroll = useRef<HTMLElement>(null);
	const titleId = useId();
	return (
		<Popover.Portal container={pane}>
			<Popover.Positioner
				anchor={pane}
				className={styles.positioner}
				align="center"
				collisionAvoidance={SHIFT_INSIDE}
				collisionBoundary={pane.current ?? undefined}
				collisionPadding={8}
				positionMethod="fixed"
				side="bottom"
				sideOffset={({ anchor, positioner }) => -(anchor.height + positioner.height) / 2}
			>
				<Popover.Popup
					className={styles.reference}
					data-mindmap-shortcuts=""
					initialFocus={scroll}
					finalFocus={false}
				>
					<header className={styles.header}>
						<Popover.Title id={titleId} className={styles.title}>
							{labels.title}
						</Popover.Title>
						<Popover.Close render={<IconButton aria-label={labels.close} title={labels.close} />}>
							<CloseIcon />
						</Popover.Close>
					</header>
					{/* biome-ignore lint/a11y/noNoninteractiveTabindex: A keyboard user must be able to scroll the reference. */}
					<section aria-labelledby={titleId} className={styles.scroll} ref={scroll} tabIndex={0}>
						<table className={styles.table}>
							<thead>
								<tr>
									<th scope="col">{labels.action}</th>
									<th scope="col">{labels.shortcut}</th>
								</tr>
							</thead>
							{groups.map((group) => (
								<tbody key={group.id}>
									<tr className={styles.group}>
										<th colSpan={2} scope="rowgroup">
											{group.title}
										</th>
									</tr>
									{group.rows.map((row) => (
										<tr key={row.id} data-shortcut-row={row.id}>
											<th scope="row">{row.action}</th>
											<td>
												{row.shortcut === null ? (
													<span className={styles.unassigned} data-shortcut-current="">
														{labels.unassigned}
													</span>
												) : row.gesture ? (
													row.shortcut
												) : (
													<kbd data-shortcut-current="">{row.shortcut}</kbd>
												)}
												{row.defaults?.length ? (
													<div className={styles.defaults} data-shortcut-defaults="">
														{labels.defaults}{" "}
														{row.defaults.map((key, index) => (
															<span key={key}>
																{index > 0 ? ", " : null}
																<kbd>{key}</kbd>
															</span>
														))}
													</div>
												) : null}
											</td>
										</tr>
									))}
								</tbody>
							))}
						</table>
						<footer className={styles.notes}>
							{notes.map((note) => (
								<p key={note}>{note}</p>
							))}
							{footerAction}
						</footer>
					</section>
				</Popover.Popup>
			</Popover.Positioner>
		</Popover.Portal>
	);
}
