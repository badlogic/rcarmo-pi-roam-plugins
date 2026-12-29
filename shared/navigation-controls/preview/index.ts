export default {
	group: "inspect",
	summary: "Change scale or recenter a diagram from an overview of its visible world.",
	entry: "Web: [`ZoomStrip`](zoom-strip.tsx) and [`OverviewMap`](overview-map.tsx).",
	caption: "Zoom or fit the diagram. Click the overview, or focus it and use the arrow keys to move the view.",
	html: `<div class="navigation-demo">
		<svg viewBox="0 0 188 116" data-world role="img" aria-label="Three example services"><g><rect x="12" y="46" width="40" height="24"/><rect x="73" y="18" width="40" height="24"/><rect x="134" y="66" width="40" height="24"/></g></svg>
		<button type="button" data-overview aria-label="Recenter on services" aria-description="Click to recenter, or pan with the arrow keys"><svg viewBox="0 0 188 116" aria-hidden="true"><rect x="12" y="46" width="40" height="24"/><rect x="73" y="18" width="40" height="24"/><rect x="134" y="66" width="40" height="24"/><rect x="0" y="0" width="188" height="116" data-window/></svg></button>
		<div class="demo-row" role="group" aria-label="Zoom"><button type="button" data-zoom="out" aria-label="Zoom out">−</button><output>100%</output><button type="button" data-zoom="in" aria-label="Zoom in">+</button><button type="button" data-zoom="fit">Fit</button></div>
	</div>`,
};
