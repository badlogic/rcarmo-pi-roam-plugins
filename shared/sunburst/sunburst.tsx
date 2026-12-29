// Web sunburst chart: an SVG partition diagram with hover, click-to-zoom and a
// breadcrumb. Tree data in, callbacks out; the caller supplies every label and owns
// data access, permissions and actions. The component makes no requests.
//
// Provenance: interaction model adapted from rcarmo/daisy (MIT, © Rui Carmo) at
// 011ae038cccc00defc0875079e435082452267f1 (`public/sunburst.js`).

import { useMemo, useState } from "react";
import styles from "./sunburst.module.css";
import {
	arcPath,
	layoutSunburst,
	resolveZoomPath,
	type SunburstNode,
	type SunburstSegment,
	sunburstColor,
	sunburstDepth,
} from "./sunburst.ts";

export type { SunburstNode, SunburstSegment } from "./sunburst.ts";
export { resolveZoomPath } from "./sunburst.ts";

/** Caller-supplied words. Nothing user-visible is hard-coded in the component. */
export interface SunburstLabels {
	/** Accessible name for the whole chart. */
	readonly chart: string;
	/** Accessible summary, e.g. total and largest entries, for screen readers. */
	readonly summary: string;
	/** Breadcrumb root label (the whole tree). */
	readonly root: string;
	/** Label for one segment, used as its accessible name and tooltip. */
	readonly segment: (node: SunburstNode, fraction: number) => string;
	/** Formats a size for the centre label. */
	readonly formatSize: (size: number) => string;
}

export interface SunburstProps {
	readonly root: SunburstNode;
	readonly labels: SunburstLabels;
	/** Rings below the zoom root. Default 6. */
	readonly maxDepth?: number | undefined;
	/** Rendered edge length in CSS pixels; the SVG scales to its container. Default 420. */
	readonly size?: number | undefined;
	/** A segment was chosen (click, Enter or Space). Zoom follows the choice. */
	readonly onSelect?: ((node: SunburstNode, path: readonly SunburstNode[]) => void) | undefined;
	/** The hovered or focused segment changed; `null` when none. */
	readonly onHover?: ((node: SunburstNode | null) => void) | undefined;
	/**
	 * Controlled zoom: node ids from below the root to the zoom focus. When given,
	 * the caller owns zoom (e.g. shared/multiplayer state); selection still reports
	 * through `onSelect` and the caller feeds the new path back.
	 */
	readonly zoomPath?: readonly string[] | undefined;
	/** Segment id to draw as selected (thicker outline). */
	readonly selectedId?: string | undefined;
	/** Segment ids to mark as changed (dashed outline). */
	readonly highlightedIds?: readonly string[] | undefined;
	/** Other viewers' segments: id plus the colour to outline them with. */
	readonly peerSegments?: readonly { readonly id: string; readonly color: string }[] | undefined;
}

export function Sunburst({
	root,
	labels,
	maxDepth = 6,
	size = 420,
	onSelect,
	onHover,
	zoomPath,
	selectedId,
	highlightedIds,
	peerSegments,
}: SunburstProps) {
	// Zoom path as node identities from the root; reset when the tree itself changes.
	// A controlled `zoomPath` (ids) wins and survives tree replacement by identity.
	const [localZoom, setLocalZoom] = useState<readonly SunburstNode[]>([]);
	const [focusedId, setFocusedId] = useState<string | undefined>(undefined);
	const [zoomRoot, setZoomRoot] = useState(root);
	if (zoomRoot !== root) {
		setZoomRoot(root);
		setLocalZoom([]);
	}
	const zoom = zoomPath ? resolveZoomPath(root, zoomPath) : localZoom;
	const setZoom = (next: readonly SunburstNode[]) => {
		if (!zoomPath) setLocalZoom(next);
	};
	const highlighted = new Set(highlightedIds ?? []);
	const peerColor = new Map((peerSegments ?? []).map((peer) => [peer.id, peer.color]));
	const focus = zoom.at(-1) ?? root;
	const segments = useMemo(() => layoutSunburst(focus, { maxDepth }), [focus, maxDepth]);
	const segmentIdOf = (node: SunburstNode) => node.id ?? node.name;
	const focusableId = segments.some((segment) => segmentIdOf(segment.node) === focusedId)
		? focusedId
		: segments[0]
			? segmentIdOf(segments[0].node)
			: undefined;
	const centreName = focus.name.length > 28 ? `${focus.name.slice(0, 27)}…` : focus.name;
	const rings = Math.max(1, sunburstDepth(segments));
	const centre = size / 2;
	const inner = size * 0.16;
	const ringWidth = (centre - inner - 2) / rings;

	const choose = (segment: SunburstSegment) => {
		const path = [...zoom, ...segment.path];
		setZoom(path);
		onSelect?.(segment.node, path);
	};
	const zoomTo = (depth: number) => {
		const path = zoom.slice(0, depth);
		setZoom(path);
		onSelect?.(path.at(-1) ?? root, path);
	};

	return (
		<div className={styles.sunburst} data-sunburst="">
			<nav aria-label={labels.chart} className={styles.breadcrumb}>
				<button
					type="button"
					className={styles.crumb}
					aria-current={zoom.length === 0 ? "true" : undefined}
					onClick={() => zoomTo(0)}
				>
					{labels.root}
				</button>
				{zoom.map((node, index) => (
					<span key={`${node.id ?? node.name}-${index}`} className={styles.crumbGroup}>
						<span aria-hidden="true" className={styles.crumbSep}>
							/
						</span>
						<button
							type="button"
							className={styles.crumb}
							aria-current={index === zoom.length - 1 ? "true" : undefined}
							onClick={() => zoomTo(index + 1)}
						>
							{node.name}
						</button>
					</span>
				))}
			</nav>
			{/* biome-ignore lint/a11y/useSemanticElements: an SVG chart group has no fieldset equivalent. */}
			<svg className={styles.chart} viewBox={`0 0 ${size} ${size}`} role="group" aria-label={labels.chart}>
				<title>{labels.summary}</title>
				{segments.map((segment) => {
					const r0 = inner + (segment.depth - 1) * ringWidth;
					const r1 = r0 + ringWidth - 1;
					const label = labels.segment(segment.node, segment.fraction);
					return (
						// biome-ignore lint/a11y/useSemanticElements: an SVG segment cannot be a <button>.
						<path
							key={`${segment.depth}-${segment.node.id ?? segment.node.name}-${segment.startAngle}`}
							className={styles.segment}
							d={arcPath(centre, centre, r0, r1, segment.startAngle, segment.endAngle)}
							fill={sunburstColor(segment.startAngle, segment.depth)}
							data-sunburst-selected={segment.node.id === selectedId ? "" : undefined}
							data-sunburst-changed={
								segment.node.id !== undefined && highlighted.has(segment.node.id) ? "" : undefined
							}
							style={
								segment.node.id !== undefined && peerColor.has(segment.node.id)
									? { stroke: peerColor.get(segment.node.id), strokeWidth: 2.5 }
									: undefined
							}
							tabIndex={segmentIdOf(segment.node) === focusableId ? 0 : -1}
							role="button"
							aria-label={label}
							data-sunburst-segment={segment.node.name}
							onClick={() => choose(segment)}
							onMouseEnter={() => onHover?.(segment.node)}
							onMouseLeave={() => onHover?.(null)}
							onFocus={() => {
								setFocusedId(segmentIdOf(segment.node));
								onHover?.(segment.node);
							}}
							onBlur={() => onHover?.(null)}
							onKeyDown={(event) => {
								if (event.key === "Enter" || event.key === " ") {
									event.preventDefault();
									choose(segment);
								} else if (event.key === "Escape" && zoom.length > 0) {
									event.preventDefault();
									zoomTo(zoom.length - 1);
								} else if (
									event.key === "ArrowRight" ||
									event.key === "ArrowDown" ||
									event.key === "ArrowLeft" ||
									event.key === "ArrowUp" ||
									event.key === "Home" ||
									event.key === "End"
								) {
									// Roving focus across the drawn segments in layout order.
									event.preventDefault();
									const chart = event.currentTarget.closest("svg");
									const paths = chart
										? [...chart.querySelectorAll<SVGPathElement>("[data-sunburst-segment]")]
										: [];
									const index = paths.indexOf(event.currentTarget);
									const next =
										event.key === "Home"
											? paths[0]
											: event.key === "End"
												? paths.at(-1)
												: paths[
														(index +
															(event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1) +
															paths.length) %
															paths.length
													];
									next?.focus();
								}
							}}
						>
							<title>{label}</title>
						</path>
					);
				})}
				<text className={styles.centreSize} x={centre} y={centre - 4} textAnchor="middle">
					{labels.formatSize(focus.size)}
				</text>
				<text className={styles.centreName} x={centre} y={centre + 16} textAnchor="middle">
					{centreName}
				</text>
			</svg>
			<p className={styles.summary}>{labels.summary}</p>
		</div>
	);
}
