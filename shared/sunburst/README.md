# Sunburst

Draw a weighted tree as concentric rings: each segment's angle is its share of its parent, deeper rings are smaller parts of the whole. Daisy uses it for storage scans; the same chart fits backup repositories, container layers or any other size breakdown. The caller owns data access, permissions, labels and actions. The chart makes no requests.

1. Build a tree of `{ name, size, children?, kind?, id? }` nodes. `size` is each node's whole weight, including its children; leftover weight stays empty so shares stay honest.
2. In the web facet, import `Sunburst` from `shared/sunburst/sunburst.tsx` and pass the tree plus caller-supplied `labels` (chart name, accessible summary, breadcrumb root, per-segment label, size formatter). Nothing user-visible is hard-coded.
3. React to `onSelect(node, path)` when a segment is chosen and `onHover(node | null)` for hover or keyboard focus. Zoom and the breadcrumb are internal by default; selecting a segment zooms into it, and Escape or a breadcrumb crumb zooms back out. Pass `zoomPath` (node ids) to control zoom from outside — for shared or multiplayer state — plus `selectedId`, `highlightedIds` (changed segments, dashed) and `peerSegments` (other viewers' segments, outlined in their colour). Arrow keys move focus between segments; Home/End jump to the ends.

```tsx
<Sunburst
    root={tree}
    labels={{
        chart: "Storage sunburst for /home",
        summary: "Total 42 GiB. Largest: Videos 18 GiB.",
        root: "/home",
        segment: (node, fraction) => `${node.name}, ${formatBytes(node.size)}`,
        formatSize: formatBytes,
    }}
    onSelect={(node) => setSelected(node)}
/>
```

For layout without React, import `layoutSunburst`, `arcPath` and `sunburstColor` from `shared/sunburst/sunburst.ts`. They are pure functions with no host imports, so server code and tests can use them too. Segments are keyboard-focusable buttons with accessible names; give the chart a text summary beside it, as the component renders one below the SVG.

The layout and interaction are adapted from [rcarmo/daisy](https://github.com/rcarmo/daisy) (MIT), the standalone disk-usage sunburst this component generalises.
