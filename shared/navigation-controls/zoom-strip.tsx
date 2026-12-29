import { Button, IconButton } from "@earendil-works/elanor-react";
import styles from "./navigation-controls.module.css";

export interface ZoomStripLabels {
	readonly group: string;
	readonly zoomIn: string;
	readonly zoomOut: string;
	readonly fit: string;
	readonly fitLabel?: string;
	readonly resetText?: string;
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
			{onReset && labels.reset && !labels.resetText ? (
				<Button
					aria-label={labels.reset}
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
			<Button aria-label={labels.fitLabel} density="compact" hierarchy="tertiary" onClick={onFit}>
				{labels.fit}
			</Button>
			{onReset && labels.resetText && labels.reset && (
				<Button aria-label={labels.reset} density="compact" hierarchy="tertiary" onClick={onReset}>
					{labels.resetText}
				</Button>
			)}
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
