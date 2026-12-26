export default {
	group: "inspect",
	summary: "Show an indeterminate wait with a named task, such as loading a report.",
	entry: "Web: [`LoadingStatus`](loading-status.tsx).",
	caption: "The label stays visible when reduced motion stops the spinner.",
	html: `<output class="loading-demo"><span class="loading-ring" aria-hidden="true"></span>Loading usage ledger…</output>`,
};
