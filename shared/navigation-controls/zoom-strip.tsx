import { Button, IconButton } from "@earendil-works/elanor-react";
import styles from "./navigation-controls.module.css";

export interface ZoomStripLabels {
	readonly group: string;
	readonly zoomIn: string;
	readonly zoomOut: string;
	readonly fit: string;
	readonly fitSelection?: string;
	readonly reset?: string;
}

/** The consumer owns scale steps, rounding, keyboard bindings and the meaning of Fit. */
export function ZoomStrip({
	value,
	labels,
	onStep,
	onFit,
	onReset,
	onFitSelection,
	canZoomIn = true,
	canZoomOut = true,
}: {
	readonly value: string;
	readonly labels: ZoomStripLabels;
	readonly onStep: (direction: -1 | 1) => void;
	readonly onFit: () => void;
	readonly onReset?: () => void;
	readonly onFitSelection?: () => void;
	readonly canZoomIn?: boolean;
	readonly canZoomOut?: boolean;
}) {
	return (
		// biome-ignore lint/a11y/useSemanticElements: this is a group of viewer actions, not a form.
		<div aria-label={labels.group} className={styles.strip} data-canvas-navigation="" role="group">
			<IconButton
				aria-label={labels.zoomOut}
				disabled={!canZoomOut}
				onClick={() => onStep(-1)}
				title={labels.zoomOut}
			>
				<span aria-hidden="true">−</span>
			</IconButton>
			{onReset && labels.reset ? (
				<Button
					aria-label={`${labels.reset} (${value})`}
					density="compact"
					hierarchy="tertiary"
					onClick={onReset}
					title={labels.reset}
				>
					{value}
				</Button>
			) : (
				<output className={styles.value}>{value}</output>
			)}
			<IconButton aria-label={labels.zoomIn} disabled={!canZoomIn} onClick={() => onStep(1)} title={labels.zoomIn}>
				<span aria-hidden="true">+</span>
			</IconButton>
			<Button density="compact" hierarchy="tertiary" onClick={onFit}>
				{labels.fit}
			</Button>
			{labels.fitSelection && (
				<Button
					density="compact"
					disabled={onFitSelection === undefined}
					hierarchy="tertiary"
					onClick={onFitSelection}
				>
					{labels.fitSelection}
				</Button>
			)}
		</div>
	);
}
