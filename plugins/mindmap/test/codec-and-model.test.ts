import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { Resvg } from "@resvg/resvg-js";
import {
	computeFitTransform,
	computeMindmapLayout,
	ensureNodeVisibleTransform,
	navigateMindmapNode,
} from "../layout.ts";
import {
	addChildNode,
	addCrossLink,
	addSiblingNode,
	captureSubtreeClipboard,
	deleteNode,
	EMPTY_MINDMAP_HISTORY,
	findNode,
	moveNodePosition,
	pasteSubtree,
	promoteNode,
	recordHistory,
	redoHistory,
	removeCrossLink,
	reorderSibling,
	reparentNode,
	resetNodePositions,
	switchMindmapLayout,
	toggleNodeCollapsed,
	undoHistory,
	updateCrossLinkLabel,
	updateNodeText,
	validReparentTargets,
} from "../mindmap-model.ts";
import { computePngExportDimensions, MAX_EXPORT_PNG_SIDE, renderMindmapExportSvg } from "../svg-export.ts";
import { isMindmapPath, MINDMAP_LAYOUTS, parseMindmapYaml, serializeMindmapYaml } from "../yaml-codec.ts";

const sampleYamlUrl = new URL("fixtures/getting-started.mindmap.yaml", import.meta.url);

describe("mindmap YAML codec and suffix matching", () => {
	it("matches .mindmap.yaml and .mindmap.yml case-insensitively while rejecting plain YAML", () => {
		assert.equal(isMindmapPath("getting-started.mindmap.yaml"), true);
		assert.equal(isMindmapPath("/workspace/notes/plan.mindmap.yml"), true);
		assert.equal(isMindmapPath("C:\\repo\\MAP.MINDMAP.YAML"), true);
		assert.equal(isMindmapPath(".hidden.mindmap.yml"), true);

		assert.equal(isMindmapPath("config.yaml"), false);
		assert.equal(isMindmapPath("docker-compose.yml"), false);
		assert.equal(isMindmapPath(".mindmap.yaml"), false);
		assert.equal(isMindmapPath("plan.mindmap.yaml.bak"), false);
		assert.equal(isMindmapPath(""), false);
	});

	it("round-trips the PiClaw getting-started.mindmap.yaml sample preserving hierarchy and order", async () => {
		const raw = await readFile(sampleYamlUrl, "utf8");
		const parsed = parseMindmapYaml(raw);
		assert.equal(parsed.ok, true);
		if (!parsed.ok) return;

		assert.equal(parsed.document.root.text, "Getting Started");
		assert.deepEqual(
			parsed.document.root.children.map((c) => c.text),
			["Install", "Configure", "Explore"],
		);
		assert.deepEqual(
			parsed.document.root.children[2]!.children.map((c) => c.text),
			["Chat", "Editor", "Terminal", "Kanban", "Mindmap"],
		);

		const serialized = serializeMindmapYaml(parsed.document);
		const reparsed = parseMindmapYaml(serialized);
		assert.equal(reparsed.ok, true);
		if (!reparsed.ok) return;

		assert.equal(reparsed.document.root.text, "Getting Started");
		assert.deepEqual(
			reparsed.document.root.children.map((c) => c.text),
			["Install", "Configure", "Explore"],
		);
		assert.deepEqual(
			reparsed.document.root.children[0]!.children.map((c) => c.text),
			["Docker", "Bun (experimental)", "Windows (brave)"],
		);
	});

	it("round-trips canonical PiClaw document envelopes with Markdown, cross-references, BOM, and CRLF", () => {
		const raw = [
			"\uFEFFversion: 1",
			"layout: radial",
			"root:",
			"  id: root",
			"  text: |",
			"    **Architecture**",
			"    See `contract.ts` & <script>alert(1)</script>",
			"  children:",
			"    - id: api",
			"      text: API Gateway",
			"      side: left",
			"      children:",
			"        - id: auth",
			"          text: Auth _middleware_",
			"    - id: db",
			"      text: Primary Store",
			"      side: right",
			"      collapsed: true",
			"      position:",
			"        x: 240.5",
			"        y: -32.25",
			"      children:",
			"        - id: replica",
			"          text: Read replica",
			"links:",
			"  - from: auth",
			"    to: db",
			"    label: Verifies session",
			"",
		].join("\r\n");

		const parsed = parseMindmapYaml(raw);
		assert.equal(parsed.ok, true);
		if (!parsed.ok) return;

		assert.equal(parsed.document.layout, "radial");
		assert.equal(parsed.document.format?.bom, true);
		assert.equal(parsed.document.format?.lineEnding, "\r\n");
		assert.equal(parsed.document.links.length, 1);
		assert.deepEqual(parsed.document.links[0], {
			from: "auth",
			to: "db",
			label: "Verifies session",
		});

		const output = serializeMindmapYaml(parsed.document);
		assert.equal(output.startsWith("\uFEFF"), true);
		assert.equal(output.includes("\r\n"), true);

		const roundTripped = parseMindmapYaml(output);
		assert.equal(roundTripped.ok, true);
		if (!roundTripped.ok) return;
		assert.equal(roundTripped.document.layout, "radial");
		assert.equal(roundTripped.document.root.text, parsed.document.root.text);
		assert.deepEqual(roundTripped.document.links, parsed.document.links);
		assert.deepEqual(roundTripped.document.root.children[1]?.position, { x: 240.5, y: -32.25 });
		assert.equal(roundTripped.document.root.children[1]?.collapsed, true);
	});

	it("preserves exact unrounded coordinates, keeps canonical text key, and rejects comments, anchors, tags, directives, and undeclared link IDs", () => {
		const exactCoordYaml = [
			"version: 1",
			"layout: horizontal-tree",
			"root:",
			"  id: root",
			"  text: Main",
			"  children:",
			"    - id: c1",
			"      title: Imported child 1",
			"      position:",
			"        x: 1.234567",
			"        y: -9.876543",
			"    - id: c2",
			"      title: Imported child 2",
		].join("\n");

		const parsedCoords = parseMindmapYaml(exactCoordYaml);
		assert.equal(parsedCoords.ok, true);
		if (parsedCoords.ok) {
			const serialized = serializeMindmapYaml(parsedCoords.document);
			// Canonical document envelope must keep `text:` rather than rewriting to `title:` by child majority,
			// and must preserve exact source coordinates without rounding.
			assert.match(serialized, /text: Main/);
			assert.equal(serialized.includes("title:"), false);
			assert.match(serialized, /x: 1\.234567/);
			assert.match(serialized, /y: -9\.876543/);
		}

		// Lossy YAML constructs must return read-only diagnostics instead of silently dropping metadata on save
		for (const lossy of [
			"# owner comment\ntitle: Topic\n",
			"title: Topic # inline review note\n",
			"title: &lbl Topic\nchildren:\n  - title: *lbl\n",
			"title: !important Topic\n",
			"%YAML 1.2\n---\ntitle: Topic\n",
			"title: First\n---\ntitle: Second\n",
		]) {
			const res = parseMindmapYaml(lossy);
			assert.equal(res.ok, false, `Expected diagnostic for lossy YAML:\n${lossy}`);
		}

		// Cross-links must require declared endpoint IDs (except implicit `root`) — never bind to fallback `node-1`
		const undeclaredChildLink = parseMindmapYaml(
			["title: Root", "children:", "  - title: Leaf without id", "links:", "  - from: root", "    to: node-1"].join(
				"\n",
			),
		);
		assert.equal(undeclaredChildLink.ok, false);
		if (!undeclaredChildLink.ok) {
			assert.ok(undeclaredChildLink.diagnostics.some((d) => /undeclared target node "node-1"/.test(d.message)));
		}

		const declaredChildLink = parseMindmapYaml(
			[
				"title: Root",
				"children:",
				"  - id: leaf-explicit",
				"    title: Leaf with id",
				"links:",
				"  - from: root",
				"    to: leaf-explicit",
			].join("\n"),
		);
		assert.equal(declaredChildLink.ok, true);

		// Legitimate canonical docs with `---` document marker and `# Markdown headings` inside block scalars remain valid & editable!
		const legitimateWithDocStartAndMdHash = parseMindmapYaml(
			[
				"---",
				"version: 1",
				"layout: horizontal-tree",
				"root:",
				"  id: root",
				"  text: |",
				"    # Project Overview",
				"    Keep **all** Markdown headings & `!tags` inside scalars",
				"  children:",
				"    - id: item-1",
				"      text: First topic",
			].join("\n"),
		);
		assert.equal(legitimateWithDocStartAndMdHash.ok, true);
		// Canonical document envelope requires root id to be "root"
		const customRootId = parseMindmapYaml("version: 1\nroot:\n  id: custom-id\n  text: Root\n");
		assert.equal(customRootId.ok, false);
	});

	it("reports diagnostics for malformed YAML, unrelated YAML, duplicate IDs, and inconsistent cross-references", () => {
		const syntaxBad = parseMindmapYaml("title: Broken\nchildren:\n  - [unclosed\n");
		assert.equal(syntaxBad.ok, false);
		if (!syntaxBad.ok) {
			assert.ok(syntaxBad.diagnostics.length >= 1);
			assert.equal(typeof syntaxBad.diagnostics[0]!.line, "number");
		}

		const unrelatedCompose = parseMindmapYaml("services:\n  web:\n    image: nginx:alpine\n");
		assert.equal(unrelatedCompose.ok, false);
		if (!unrelatedCompose.ok) {
			assert.match(unrelatedCompose.diagnostics[0]!.message, /Unsupported YAML structure/);
		}

		const unknownNodeKey = parseMindmapYaml(
			"version: 1\nlayout: horizontal-tree\nroot:\n  id: root\n  text: Root\n  unexpectedField: 123\n",
		);
		assert.equal(unknownNodeKey.ok, false);
		if (!unknownNodeKey.ok) {
			assert.match(unknownNodeKey.diagnostics[0]!.message, /Unsupported node property "unexpectedField"/);
		}

		const duplicateIds = parseMindmapYaml(
			[
				"version: 1",
				"root:",
				"  id: root",
				"  text: Root",
				"  children:",
				"    - id: dup",
				"      text: First",
				"    - id: dup",
				"      text: Second",
			].join("\n"),
		);
		assert.equal(duplicateIds.ok, false);
		if (!duplicateIds.ok) {
			assert.ok(duplicateIds.diagnostics.some((d) => /Duplicate node id "dup"/.test(d.message)));
		}

		const danglingLink = parseMindmapYaml(
			[
				"version: 1",
				"root:",
				"  id: root",
				"  text: Root",
				"  children:",
				"    - id: alpha",
				"      text: Alpha",
				"links:",
				"  - from: alpha",
				"    to: missing-target",
			].join("\n"),
		);
		assert.equal(danglingLink.ok, false);
		if (!danglingLink.ok) {
			assert.ok(
				danglingLink.diagnostics.some((d) => /unknown or undeclared target node "missing-target"/.test(d.message)),
			);
		}

		const selfLink = parseMindmapYaml(
			["version: 1", "root:", "  id: root", "  text: Root", "links:", "  - from: root", "    to: root"].join("\n"),
		);
		assert.equal(selfLink.ok, false);
		if (!selfLink.ok) {
			assert.ok(selfLink.diagnostics.some((d) => /cannot link node "root" to itself/.test(d.message)));
		}
	});
});

describe("mindmap editing model, cycle-safe reparenting, history, layouts, and SVG export", () => {
	it("creates, renames, reorders, promotes, cuts/pastes, deletes subtrees + cross-links, and blocks cycles", () => {
		const initial = parseMindmapYaml(
			[
				"version: 1",
				"layout: horizontal-tree",
				"root:",
				"  id: root",
				"  text: Platform",
				"  children:",
				"    - id: backend",
				"      text: Backend",
				"      children:",
				"        - id: storage",
				"          text: Storage",
				"          children:",
				"            - id: wal",
				"              text: WAL",
				"    - id: frontend",
				"      text: Frontend",
			].join("\n"),
		);
		assert.equal(initial.ok, true);
		if (!initial.ok) return;

		let doc = initial.document;
		let history = EMPTY_MINDMAP_HISTORY;

		// Attempt cycle: reparent `backend` under its own grandchild `wal`
		const cycleAttempt = reparentNode(doc, "backend", "wal");
		assert.deepEqual(cycleAttempt, { ok: false, reason: "cycle" });

		// Valid targets for `backend` must exclude `backend`, `storage`, `wal`, and current parent `root`
		assert.deepEqual(
			validReparentTargets(doc, "backend").map((t) => t.node.id),
			["frontend"],
		);

		// Valid reparent: move `storage` under `frontend`
		const moved = reparentNode(doc, "storage", "frontend");
		assert.equal(moved.ok, true);
		if (!moved.ok) return;
		history = recordHistory(history, doc, moved.label);
		doc = moved.document;
		assert.equal(findNode(doc.root, "frontend")?.children[0]?.id, "storage");
		assert.equal(findNode(doc.root, "backend")?.children.length, 0);

		// Add cross-link between `wal` and `backend`, then delete `storage` (parent of `wal`)
		const linked = addCrossLink(doc, "wal", "backend", "Replicates");
		assert.ok(linked);
		history = recordHistory(history, doc, linked.label);
		doc = linked.document;
		assert.equal(doc.links.length, 1);

		const relabeled = updateCrossLinkLabel(doc, "wal", "backend", "Syncs");
		assert.ok(relabeled);
		doc = relabeled.document;
		assert.equal(doc.links[0]?.label, "Syncs");

		// Deleting `storage` removes `wal` AND cleans up the cross-link touching `wal`!
		const deleted = deleteNode(doc, "storage");
		assert.ok(deleted);
		history = recordHistory(history, doc, deleted.label);
		doc = deleted.document;
		assert.equal(doc.links.length, 0);
		assert.equal(findNode(doc.root, "wal"), undefined);

		// Undo restores `storage`, `wal`, and the cross-link; redo removes them again
		const undone = undoHistory(history, doc);
		assert.ok(undone.restored);
		doc = undone.restored;
		history = undone.history;
		assert.equal(findNode(doc.root, "wal")?.text, "WAL");
		assert.equal(doc.links.length, 1);

		const redone = redoHistory(history, doc);
		assert.ok(redone.restored);
		doc = redone.restored;
		history = redone.history;
		assert.equal(findNode(doc.root, "wal"), undefined);

		// Add child, sibling, rename, reorder, promote, collapse, paste, remove link
		const childAdded = addChildNode(doc, "frontend", "Router");
		assert.ok(childAdded);
		doc = childAdded.document;
		const sibAdded = addSiblingNode(doc, childAdded.createdId, "State");
		assert.ok(sibAdded);
		doc = sibAdded.document;
		const reordered = reorderSibling(doc, sibAdded.createdId, -1);
		assert.ok(reordered);
		doc = reordered.document;
		assert.equal(findNode(doc.root, "frontend")?.children[0]?.id, sibAdded.createdId);

		const renamed = updateNodeText(doc, sibAdded.createdId, "Shared State");
		assert.ok(renamed);
		doc = renamed.document;

		const promoted = promoteNode(doc, sibAdded.createdId);
		assert.equal(promoted.ok, true);
		if (promoted.ok) doc = promoted.document;
		assert.ok(doc.root.children.some((c) => c.id === sibAdded.createdId));

		const pasted = pasteSubtree(doc, "backend", findNode(doc.root, "frontend")!);
		assert.ok(pasted);
		doc = pasted.document;

		const positioned = moveNodePosition(doc, "backend", { x: 310, y: -90 });
		assert.ok(positioned);
		doc = positioned.document;
		assert.deepEqual(findNode(doc.root, "backend")?.position, { x: 310, y: -90 });

		const reset = resetNodePositions(doc);
		assert.ok(reset);
		doc = reset.document;
		assert.equal(findNode(doc.root, "backend")?.position, undefined);

		const collapsed = toggleNodeCollapsed(doc, "backend");
		assert.ok(collapsed);
		doc = collapsed.document;
		assert.equal(findNode(doc.root, "backend")?.collapsed, true);

		const newLink = addCrossLink(doc, "backend", "frontend", "REST");
		assert.ok(newLink);
		doc = newLink.document;
		const unlinked = removeCrossLink(doc, "backend", "frontend");
		assert.ok(unlinked);
		assert.equal(unlinked.document.links.length, 0);

		// Cut + paste subtree preserves collapsed state, internal subtree links, and external links
		const subChildA = addChildNode(doc, "frontend", "Sub A");
		assert.ok(subChildA);
		doc = subChildA.document;
		const subChildB = addChildNode(doc, subChildA.createdId, "Sub B");
		assert.ok(subChildB);
		doc = subChildB.document;
		const collapsedSub = toggleNodeCollapsed(doc, subChildA.createdId);
		assert.ok(collapsedSub);
		doc = collapsedSub.document;
		const internalLink = addCrossLink(doc, "frontend", subChildA.createdId, "Internal");
		assert.ok(internalLink);
		doc = internalLink.document;
		const externalLink = addCrossLink(doc, subChildA.createdId, "backend", "External");
		assert.ok(externalLink);
		doc = externalLink.document;

		const cutClip = captureSubtreeClipboard(doc, "frontend", true);
		assert.ok(cutClip);
		const afterCut = deleteNode(doc, "frontend");
		assert.ok(afterCut);
		doc = afterCut.document;

		const pastedCut = pasteSubtree(doc, "backend", cutClip);
		assert.ok(pastedCut);
		doc = pastedCut.document;
		const pastedRoot = findNode(doc.root, pastedCut.pastedId);
		assert.ok(pastedRoot);
		const pastedSubA = pastedRoot.children.find((c) => c.text === "Sub A");
		assert.equal(pastedSubA?.collapsed, true);
		assert.ok(doc.links.some((l) => l.label === "Internal"));
		assert.ok(doc.links.some((l) => l.label === "External"));
	});

	it("computes finite, non-overlapping layouts across all four modes and rasterizes light & dark SVG exports", async () => {
		const raw = await readFile(sampleYamlUrl, "utf8");
		const parsed = parseMindmapYaml(raw);
		assert.equal(parsed.ok, true);
		if (!parsed.ok) return;

		const installId = parsed.document.root.children[0]!.id;
		const exploreId = parsed.document.root.children[2]!.id;
		const withLink = addCrossLink(parsed.document, installId, exploreId, "Next step");
		assert.ok(withLink);
		let doc = withLink.document;

		for (const layoutMode of MINDMAP_LAYOUTS) {
			const switched = switchMindmapLayout(doc, layoutMode);
			if (switched) doc = switched.document;

			const layoutResult = computeMindmapLayout(doc);
			assert.equal(layoutResult.layout, layoutMode);
			assert.equal(layoutResult.nodes.length, 15);
			assert.equal(layoutResult.treeEdges.length, 14);
			assert.equal(layoutResult.crossLinks.length, 1);

			// Verify finite coordinates and no two node centers share the exact same point
			for (let i = 0; i < layoutResult.nodes.length; i += 1) {
				const a = layoutResult.nodes[i]!;
				assert.ok(Number.isFinite(a.x) && Number.isFinite(a.y));
				for (let j = i + 1; j < layoutResult.nodes.length; j += 1) {
					const b = layoutResult.nodes[j]!;
					const dist = Math.hypot(a.x - b.x, a.y - b.y);
					assert.ok(dist > 20, `Nodes ${a.id} and ${b.id} collided in ${layoutMode} (dist=${dist})`);
				}
			}

			const fit = computeFitTransform(layoutResult, 900, 600);
			assert.ok(fit.zoom >= 0.005 && fit.zoom <= 3);
			assert.ok(Number.isFinite(fit.panX) && Number.isFinite(fit.panY));

			// Wide maps fit completely inside a narrow 360px viewport without clipping
			const narrowFit = computeFitTransform(layoutResult, 360, 640);
			assert.ok(layoutResult.bounds.width * narrowFit.zoom <= 360);
			assert.ok(layoutResult.bounds.height * narrowFit.zoom <= 640);

			// Focus-following pan brings an off-screen node inside a 390px viewport
			const farNode = layoutResult.nodes.at(-1)!;
			const panned = ensureNodeVisibleTransform({ panX: -4000, panY: -4000, zoom: 1 }, farNode, 390, 500);
			const leftEdge = panned.panX + (farNode.x - farNode.width / 2);
			const rightEdge = leftEdge + farNode.width;
			assert.ok(leftEdge >= 0 && rightEdge <= 390);

			// Keyboard directional navigation from root moves to a visible child
			const nextRight = navigateMindmapNode(doc, layoutResult, doc.root.id, "right");
			const nextDown = navigateMindmapNode(doc, layoutResult, doc.root.id, "down");
			assert.ok(nextRight !== doc.root.id || nextDown !== doc.root.id);

			for (const scheme of ["light", "dark"] as const) {
				const exported = renderMindmapExportSvg(doc, layoutResult, {
					scheme,
					selectedNodeId: installId,
				});
				assert.ok(exported.svg.startsWith("<svg "));
				assert.ok(exported.svg.includes("Next step"));
				assert.ok(exported.svg.includes("Getting Started"));

				// Verify standalone SVG renders to non-empty PNG pixels in Resvg without external resources
				const renderedPng = new Resvg(exported.svg).render().asPng();
				assert.ok(renderedPng.byteLength > 500);
			}
		}

		// Verify PNG rasterization dimension helper strictly enforces the 4096px cap even on huge maps
		const huge = computePngExportDimensions(20176, 8400, 2);
		assert.ok(huge.pixelWidth <= MAX_EXPORT_PNG_SIDE);
		assert.ok(huge.pixelHeight <= MAX_EXPORT_PNG_SIDE);
		assert.equal(huge.pixelWidth, MAX_EXPORT_PNG_SIDE);
	});
});
