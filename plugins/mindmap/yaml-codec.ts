import { isAlias, isMap, isPair, isScalar, isSeq, LineCounter, parseAllDocuments, stringify, type YAMLMap } from "yaml";

export const MINDMAP_LAYOUTS = ["horizontal-tree", "vertical-tree", "radial", "force-directed"] as const;
export type MindmapLayout = (typeof MINDMAP_LAYOUTS)[number];

export type MindmapSide = "left" | "right";

export interface MindmapPosition {
	readonly x: number;
	readonly y: number;
}

export interface MindmapNode {
	readonly id: string;
	readonly text: string;
	readonly children: readonly MindmapNode[];
	readonly side?: MindmapSide | undefined;
	readonly collapsed?: boolean | undefined;
	readonly image?: string | undefined;
	readonly position?: MindmapPosition | undefined;
}

export interface MindmapLink {
	readonly from: string;
	readonly to: string;
	readonly label?: string | undefined;
}

export interface MindmapSourceFormat {
	readonly dialect: "document" | "shorthand";
	readonly textKey: "text" | "title";
	readonly bom: boolean;
	readonly lineEnding: "\n" | "\r\n";
	readonly explicitIds: boolean;
}

export interface MindmapDocument {
	readonly version: 1;
	readonly layout: MindmapLayout;
	readonly root: MindmapNode;
	readonly links: readonly MindmapLink[];
	readonly format?: MindmapSourceFormat | undefined;
}

export interface MindmapDiagnostic {
	readonly severity: "error";
	readonly message: string;
	readonly line?: number | undefined;
	readonly column?: number | undefined;
	readonly path?: string | undefined;
}

export type MindmapParseResult =
	| {
			readonly ok: true;
			readonly document: MindmapDocument;
	  }
	| {
			readonly ok: false;
			readonly diagnostics: readonly MindmapDiagnostic[];
	  };

export const MINDMAP_MAX_BYTES = 2 * 1024 * 1024;
export const MINDMAP_MAX_NODES = 2000;
export const MINDMAP_MAX_LINKS = 2000;
export const MINDMAP_MAX_DEPTH = 64;
export const MINDMAP_MAX_ID_LENGTH = 256;

const DOCUMENT_KEYS = new Set(["version", "layout", "root", "links"]);
const SHORTHAND_ROOT_KEYS = new Set([
	"version",
	"layout",
	"links",
	"id",
	"text",
	"title",
	"children",
	"position",
	"image",
	"collapsed",
	"side",
]);
const NODE_KEYS = new Set(["id", "text", "title", "children", "position", "image", "collapsed", "side"]);
const POSITION_KEYS = new Set(["x", "y"]);
const LINK_KEYS = new Set(["from", "to", "label"]);

/** True when `nameOrPath` ends with `.mindmap.yaml` or `.mindmap.yml` (case-insensitive) with a non-empty stem. */
export function isMindmapPath(nameOrPath: string): boolean {
	const trimmed = nameOrPath.trim();
	if (!trimmed) return false;
	const slash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
	const base = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
	const lower = base.toLowerCase();
	if (lower.endsWith(".mindmap.yaml")) {
		return base.length > ".mindmap.yaml".length;
	}
	if (lower.endsWith(".mindmap.yml")) {
		return base.length > ".mindmap.yml".length;
	}
	return false;
}

function posOf(
	lineCounter: LineCounter,
	offset: number | undefined,
): { readonly line?: number; readonly column?: number } {
	if (offset === undefined || offset < 0) return {};
	try {
		const pos = lineCounter.linePos(offset);
		return { line: pos.line, column: pos.col };
	} catch {
		return {};
	}
}

function nodeOffset(astNode: unknown): number | undefined {
	if (astNode && typeof astNode === "object" && "range" in astNode) {
		const range = (astNode as { range?: readonly [number, number, number?] | null }).range;
		if (Array.isArray(range) && typeof range[0] === "number") {
			return range[0];
		}
	}
	return undefined;
}

function mapEntryAst(map: YAMLMap, key: string): { keyNode: unknown; valueNode: unknown } | undefined {
	for (const pair of map.items) {
		if (isScalar(pair.key) && String(pair.key.value) === key) {
			return { keyNode: pair.key, valueNode: pair.value };
		}
	}
	return undefined;
}

function isLayout(value: unknown): value is MindmapLayout {
	return typeof value === "string" && (MINDMAP_LAYOUTS as readonly string[]).includes(value);
}

function collectExplicitIds(astNode: unknown, out: Set<string>, depth = 0): void {
	if (depth > MINDMAP_MAX_DEPTH || !isMap(astNode)) return;
	const idEntry = mapEntryAst(astNode, "id");
	if (idEntry && isScalar(idEntry.valueNode) && typeof idEntry.valueNode.value === "string") {
		const trimmed = idEntry.valueNode.value.trim();
		if (trimmed) out.add(trimmed);
	}
	const childrenEntry = mapEntryAst(astNode, "children");
	if (childrenEntry && isSeq(childrenEntry.valueNode)) {
		for (const item of childrenEntry.valueNode.items) {
			collectExplicitIds(item, out, depth + 1);
		}
	}
}

/**
 * Inspect the YAML AST for constructs (`#` comments, `&` anchors, `*` aliases, explicit `!tags`)
 * that would be lost if re-serialized from the mind map model. Surfacing diagnostics keeps those
 * files safely read-only with raw source access instead of silently stripping user metadata.
 */
function collectLossyYamlAstDiagnostics(
	astNode: unknown,
	lineCounter: LineCounter,
	diagnostics: MindmapDiagnostic[],
	depth = 0,
): void {
	if (!astNode || typeof astNode !== "object" || depth > MINDMAP_MAX_DEPTH + 8) return;

	const meta = astNode as {
		commentBefore?: string | null;
		comment?: string | null;
		anchor?: string | null;
		tag?: string | null;
	};
	const offset = nodeOffset(astNode);

	if (meta.commentBefore != null || meta.comment != null) {
		diagnostics.push({
			severity: "error",
			message: "YAML comments cannot be preserved when saving a mind map; edit in Files.",
			...posOf(lineCounter, offset),
		});
	}
	if (typeof meta.anchor === "string" && meta.anchor.length > 0) {
		diagnostics.push({
			severity: "error",
			message: `YAML anchor "&${meta.anchor}" cannot be preserved when saving a mind map; edit in Files.`,
			...posOf(lineCounter, offset),
		});
	}
	if (isAlias(astNode)) {
		diagnostics.push({
			severity: "error",
			message: `YAML alias "*${astNode.source}" cannot be preserved when saving a mind map; edit in Files.`,
			...posOf(lineCounter, offset),
		});
		return;
	}
	if (typeof meta.tag === "string" && meta.tag.length > 0) {
		diagnostics.push({
			severity: "error",
			message: `Explicit YAML tag "${meta.tag}" cannot be preserved when saving a mind map; edit in Files.`,
			...posOf(lineCounter, offset),
		});
	}

	if (isPair(astNode)) {
		collectLossyYamlAstDiagnostics(astNode.key, lineCounter, diagnostics, depth + 1);
		collectLossyYamlAstDiagnostics(astNode.value, lineCounter, diagnostics, depth + 1);
		return;
	}
	if (isMap(astNode) || isSeq(astNode)) {
		for (const item of astNode.items) {
			collectLossyYamlAstDiagnostics(item, lineCounter, diagnostics, depth + 1);
		}
	}
}

/**
 * Parse a `.mindmap.yaml` / `.mindmap.yml` document.
 *
 * Accepts both:
 * 1. Canonical document envelopes (`version: 1`, `layout`, `root`, `links`) with `root.id: "root"` and `text`
 * 2. Shorthand root-node files (`title`/`text`, `children`, optional `layout` & `links`)
 *
 * Malformed YAML, non-mindmap mappings, lossy YAML features (comments, directives, anchors/aliases,
 * explicit tags, warnings), duplicate IDs, and undeclared or self-referential cross-links produce
 * structured diagnostics instead of silently overwriting user data.
 */
export function parseMindmapYaml(rawText: string): MindmapParseResult {
	const bom = rawText.startsWith("\uFEFF");
	const lineEnding: "\n" | "\r\n" = rawText.includes("\r\n") ? "\r\n" : "\n";
	const source = bom ? rawText.slice(1) : rawText;

	const byteLength = new TextEncoder().encode(rawText).byteLength;
	if (byteLength > MINDMAP_MAX_BYTES) {
		return {
			ok: false,
			diagnostics: [
				{
					severity: "error",
					message: `Mind map exceeds the 2 MiB size limit (${byteLength} bytes).`,
				},
			],
		};
	}

	if (!source.trim()) {
		return {
			ok: false,
			diagnostics: [
				{
					severity: "error",
					message: "Mind map YAML file is empty.",
					line: 1,
					column: 1,
				},
			],
		};
	}

	const lineCounter = new LineCounter();
	const allDocs = parseAllDocuments(source, {
		lineCounter,
		uniqueKeys: true,
		prettyErrors: false,
	});

	if (allDocs.length !== 1) {
		return {
			ok: false,
			diagnostics: [
				{
					severity: "error",
					message: "Multiple YAML documents in a single mind map file are not supported.",
					line: 1,
					column: 1,
				},
			],
		};
	}

	const yamlDoc = allDocs[0]!;
	const diagnostics: MindmapDiagnostic[] = [];

	for (const err of yamlDoc.errors) {
		const firstPos = err.linePos?.[0] ?? (Array.isArray(err.pos) ? posOf(lineCounter, err.pos[0]) : undefined);
		const line = firstPos && "line" in firstPos ? firstPos.line : undefined;
		const column =
			firstPos && "col" in firstPos ? firstPos.col : firstPos && "column" in firstPos ? firstPos.column : undefined;
		diagnostics.push({
			severity: "error",
			message: err.message.split("\n")[0]?.trim() || "YAML syntax error.",
			...(line !== undefined ? { line } : {}),
			...(column !== undefined ? { column } : {}),
		});
	}

	for (const warn of yamlDoc.warnings) {
		const firstPos = warn.linePos?.[0] ?? (Array.isArray(warn.pos) ? posOf(lineCounter, warn.pos[0]) : undefined);
		const line = firstPos && "line" in firstPos ? firstPos.line : undefined;
		const column =
			firstPos && "col" in firstPos ? firstPos.col : firstPos && "column" in firstPos ? firstPos.column : undefined;
		diagnostics.push({
			severity: "error",
			message: warn.message.split("\n")[0]?.trim() || "YAML warning.",
			...(line !== undefined ? { line } : {}),
			...(column !== undefined ? { column } : {}),
		});
	}

	if (diagnostics.length > 0) {
		return { ok: false, diagnostics };
	}

	const hasCustomTagDirective = Object.entries(yamlDoc.directives.tags).some(([handle, prefix]) =>
		handle === "!" ? prefix !== "!" : handle === "!!" ? prefix !== "tag:yaml.org,2002:" : true,
	);
	if (yamlDoc.directives.yaml.explicit === true || hasCustomTagDirective) {
		diagnostics.push({
			severity: "error",
			message: "YAML directives (%YAML / %TAG) cannot be preserved when saving a mind map; edit in Files.",
			line: 1,
			column: 1,
		});
	}
	if (yamlDoc.commentBefore != null || yamlDoc.comment != null) {
		diagnostics.push({
			severity: "error",
			message: "YAML comments cannot be preserved when saving a mind map; edit in Files.",
			line: 1,
			column: 1,
		});
	}

	collectLossyYamlAstDiagnostics(yamlDoc.contents, lineCounter, diagnostics);
	if (diagnostics.length > 0) {
		return { ok: false, diagnostics };
	}

	const contents = yamlDoc.contents;
	if (!isMap(contents)) {
		return {
			ok: false,
			diagnostics: [
				{
					severity: "error",
					message: "Unsupported YAML root: expected a mapping with 'root' or 'title'/'text'.",
					...posOf(lineCounter, nodeOffset(contents) ?? 0),
				},
			],
		};
	}

	const hasRootKey = mapEntryAst(contents, "root") !== undefined;
	const hasTitleOrText = mapEntryAst(contents, "text") !== undefined || mapEntryAst(contents, "title") !== undefined;

	if (!hasRootKey && !hasTitleOrText) {
		return {
			ok: false,
			diagnostics: [
				{
					severity: "error",
					message: "Unsupported YAML structure: expected a mind map 'root' node or top-level 'title'/'text'.",
					...posOf(lineCounter, nodeOffset(contents) ?? 0),
				},
			],
		};
	}

	const dialect: "document" | "shorthand" = hasRootKey ? "document" : "shorthand";
	const allowedRootKeys = dialect === "document" ? DOCUMENT_KEYS : SHORTHAND_ROOT_KEYS;

	for (const pair of contents.items) {
		const keyStr = isScalar(pair.key) ? String(pair.key.value) : "";
		if (!keyStr || !allowedRootKeys.has(keyStr)) {
			diagnostics.push({
				severity: "error",
				message: `Unsupported top-level property "${keyStr || String(pair.key)}".`,
				path: keyStr || undefined,
				...posOf(lineCounter, nodeOffset(pair.key)),
			});
		}
	}

	let layout: MindmapLayout = "horizontal-tree";
	const versionEntry = mapEntryAst(contents, "version");
	if (versionEntry !== undefined) {
		const rawVersion = isScalar(versionEntry.valueNode) ? versionEntry.valueNode.value : undefined;
		if (rawVersion !== 1) {
			diagnostics.push({
				severity: "error",
				message: `Unsupported mind map version "${String(rawVersion)}": expected version 1.`,
				path: "version",
				...posOf(lineCounter, nodeOffset(versionEntry.valueNode)),
			});
		}
	}

	const layoutEntry = mapEntryAst(contents, "layout");
	if (layoutEntry !== undefined) {
		const rawLayout = isScalar(layoutEntry.valueNode) ? layoutEntry.valueNode.value : undefined;
		if (!isLayout(rawLayout)) {
			diagnostics.push({
				severity: "error",
				message: `Unsupported layout "${String(rawLayout)}": expected one of ${MINDMAP_LAYOUTS.join(", ")}.`,
				path: "layout",
				...posOf(lineCounter, nodeOffset(layoutEntry.valueNode)),
			});
		} else {
			layout = rawLayout;
		}
	}

	const rootAst = dialect === "document" ? mapEntryAst(contents, "root")?.valueNode : contents;
	if (!isMap(rootAst)) {
		diagnostics.push({
			severity: "error",
			message: "Property 'root' must be a YAML mapping.",
			path: "root",
			...posOf(lineCounter, nodeOffset(rootAst)),
		});
		return { ok: false, diagnostics };
	}

	const reservedIds = new Set<string>();
	collectExplicitIds(rootAst, reservedIds);

	const seenIds = new Set<string>();
	// Cross-references may target only explicitly declared node IDs (plus implicit `root` when undeclared on the root node).
	const declaredLinkableIds = new Set<string>();
	let nodeCount = 0;
	let rootUsedTitle = false;
	let explicitIdCount = 0;

	function allocateFallbackId(preferred: string): string {
		if (!reservedIds.has(preferred) && !seenIds.has(preferred)) {
			seenIds.add(preferred);
			return preferred;
		}
		let suffix = 2;
		while (reservedIds.has(`${preferred}-${suffix}`) || seenIds.has(`${preferred}-${suffix}`)) {
			suffix += 1;
		}
		const chosen = `${preferred}-${suffix}`;
		seenIds.add(chosen);
		return chosen;
	}

	function parseNode(
		nodeMap: YAMLMap,
		pathLabel: string,
		idHint: string,
		depth: number,
		isRoot: boolean,
	): MindmapNode {
		nodeCount += 1;
		if (nodeCount > MINDMAP_MAX_NODES) {
			diagnostics.push({
				severity: "error",
				message: `Mind map exceeds the ${MINDMAP_MAX_NODES}-node limit.`,
				path: pathLabel,
				...posOf(lineCounter, nodeOffset(nodeMap)),
			});
			return { id: allocateFallbackId(idHint), text: "", children: [] };
		}
		if (depth > MINDMAP_MAX_DEPTH) {
			diagnostics.push({
				severity: "error",
				message: `Mind map exceeds the maximum nesting depth (${MINDMAP_MAX_DEPTH}).`,
				path: pathLabel,
				...posOf(lineCounter, nodeOffset(nodeMap)),
			});
			return { id: allocateFallbackId(idHint), text: "", children: [] };
		}

		if (!(isRoot && dialect === "shorthand")) {
			for (const pair of nodeMap.items) {
				const keyStr = isScalar(pair.key) ? String(pair.key.value) : "";
				if (!keyStr || !NODE_KEYS.has(keyStr)) {
					diagnostics.push({
						severity: "error",
						message: `Unsupported node property "${keyStr || String(pair.key)}" at ${pathLabel}.`,
						path: `${pathLabel}.${keyStr}`,
						...posOf(lineCounter, nodeOffset(pair.key)),
					});
				}
			}
		}

		let id: string;
		const idEntry = mapEntryAst(nodeMap, "id");
		if (idEntry !== undefined) {
			const rawId = isScalar(idEntry.valueNode) ? idEntry.valueNode.value : undefined;
			if (typeof rawId !== "string" || !rawId.trim()) {
				diagnostics.push({
					severity: "error",
					message: `Node id at ${pathLabel} must be a non-empty string.`,
					path: `${pathLabel}.id`,
					...posOf(lineCounter, nodeOffset(idEntry.valueNode)),
				});
				id = allocateFallbackId(idHint);
			} else if (rawId.trim().length > MINDMAP_MAX_ID_LENGTH) {
				diagnostics.push({
					severity: "error",
					message: `Node id at ${pathLabel} exceeds ${MINDMAP_MAX_ID_LENGTH} characters.`,
					path: `${pathLabel}.id`,
					...posOf(lineCounter, nodeOffset(idEntry.valueNode)),
				});
				id = allocateFallbackId(idHint);
			} else {
				const trimmedId = rawId.trim();
				if (isRoot && dialect === "document" && trimmedId !== "root") {
					diagnostics.push({
						severity: "error",
						message: `Canonical mind map root id must be "root" (got "${trimmedId}").`,
						path: `${pathLabel}.id`,
						...posOf(lineCounter, nodeOffset(idEntry.valueNode)),
					});
				}
				if (seenIds.has(trimmedId)) {
					diagnostics.push({
						severity: "error",
						message: `Duplicate node id "${trimmedId}" at ${pathLabel}.`,
						path: `${pathLabel}.id`,
						...posOf(lineCounter, nodeOffset(idEntry.valueNode)),
					});
					id = allocateFallbackId(idHint);
				} else {
					seenIds.add(trimmedId);
					declaredLinkableIds.add(trimmedId);
					explicitIdCount += 1;
					id = trimmedId;
				}
			}
		} else {
			id = allocateFallbackId(idHint);
			if (isRoot && id === "root") {
				declaredLinkableIds.add("root");
			}
		}

		const textEntry = mapEntryAst(nodeMap, "text");
		const titleEntry = mapEntryAst(nodeMap, "title");
		let text = "";
		if (textEntry !== undefined && titleEntry !== undefined) {
			const tv = isScalar(textEntry.valueNode) ? textEntry.valueNode.value : undefined;
			const lv = isScalar(titleEntry.valueNode) ? titleEntry.valueNode.value : undefined;
			if (typeof tv === "string" && typeof lv === "string" && tv === lv) {
				text = tv;
			} else {
				diagnostics.push({
					severity: "error",
					message: `Node at ${pathLabel} defines conflicting 'text' and 'title' fields.`,
					path: pathLabel,
					...posOf(lineCounter, nodeOffset(titleEntry.keyNode)),
				});
			}
		} else if (textEntry !== undefined) {
			const raw = isScalar(textEntry.valueNode) ? textEntry.valueNode.value : undefined;
			if (typeof raw !== "string") {
				diagnostics.push({
					severity: "error",
					message: `Node 'text' at ${pathLabel} must be a string.`,
					path: `${pathLabel}.text`,
					...posOf(lineCounter, nodeOffset(textEntry.valueNode)),
				});
			} else {
				text = raw;
			}
		} else if (titleEntry !== undefined) {
			const raw = isScalar(titleEntry.valueNode) ? titleEntry.valueNode.value : undefined;
			if (typeof raw !== "string") {
				diagnostics.push({
					severity: "error",
					message: `Node 'title' at ${pathLabel} must be a string.`,
					path: `${pathLabel}.title`,
					...posOf(lineCounter, nodeOffset(titleEntry.valueNode)),
				});
			} else {
				text = raw;
				if (isRoot) rootUsedTitle = true;
			}
		} else {
			diagnostics.push({
				severity: "error",
				message: `Node at ${pathLabel} must include a 'text' or 'title' string.`,
				path: pathLabel,
				...posOf(lineCounter, nodeOffset(nodeMap)),
			});
		}

		let side: MindmapSide | undefined;
		const sideEntry = mapEntryAst(nodeMap, "side");
		if (sideEntry !== undefined) {
			const rawSide = isScalar(sideEntry.valueNode) ? sideEntry.valueNode.value : undefined;
			if (rawSide !== "left" && rawSide !== "right") {
				diagnostics.push({
					severity: "error",
					message: `Node 'side' at ${pathLabel} must be 'left' or 'right'.`,
					path: `${pathLabel}.side`,
					...posOf(lineCounter, nodeOffset(sideEntry.valueNode)),
				});
			} else {
				side = rawSide;
			}
		}

		let collapsed: boolean | undefined;
		const collapsedEntry = mapEntryAst(nodeMap, "collapsed");
		if (collapsedEntry !== undefined) {
			const rawCollapsed = isScalar(collapsedEntry.valueNode) ? collapsedEntry.valueNode.value : undefined;
			if (typeof rawCollapsed !== "boolean") {
				diagnostics.push({
					severity: "error",
					message: `Node 'collapsed' at ${pathLabel} must be a boolean.`,
					path: `${pathLabel}.collapsed`,
					...posOf(lineCounter, nodeOffset(collapsedEntry.valueNode)),
				});
			} else if (rawCollapsed) {
				collapsed = true;
			}
		}

		let image: string | undefined;
		const imageEntry = mapEntryAst(nodeMap, "image");
		if (imageEntry !== undefined) {
			const rawImage = isScalar(imageEntry.valueNode) ? imageEntry.valueNode.value : undefined;
			if (typeof rawImage !== "string") {
				diagnostics.push({
					severity: "error",
					message: `Node 'image' at ${pathLabel} must be a string.`,
					path: `${pathLabel}.image`,
					...posOf(lineCounter, nodeOffset(imageEntry.valueNode)),
				});
			} else if (rawImage.trim()) {
				image = rawImage.trim();
			}
		}

		let position: MindmapPosition | undefined;
		const positionEntry = mapEntryAst(nodeMap, "position");
		if (positionEntry !== undefined) {
			if (!isMap(positionEntry.valueNode)) {
				diagnostics.push({
					severity: "error",
					message: `Node 'position' at ${pathLabel} must be a mapping with numeric x and y.`,
					path: `${pathLabel}.position`,
					...posOf(lineCounter, nodeOffset(positionEntry.valueNode)),
				});
			} else {
				for (const pair of positionEntry.valueNode.items) {
					const k = isScalar(pair.key) ? String(pair.key.value) : "";
					if (!POSITION_KEYS.has(k)) {
						diagnostics.push({
							severity: "error",
							message: `Unsupported position property "${k}" at ${pathLabel}.position.`,
							path: `${pathLabel}.position.${k}`,
							...posOf(lineCounter, nodeOffset(pair.key)),
						});
					}
				}
				const xNode = mapEntryAst(positionEntry.valueNode, "x")?.valueNode;
				const yNode = mapEntryAst(positionEntry.valueNode, "y")?.valueNode;
				const xVal = isScalar(xNode) ? xNode.value : undefined;
				const yVal = isScalar(yNode) ? yNode.value : undefined;
				if (
					typeof xVal !== "number" ||
					!Number.isFinite(xVal) ||
					typeof yVal !== "number" ||
					!Number.isFinite(yVal)
				) {
					diagnostics.push({
						severity: "error",
						message: `Node 'position' at ${pathLabel} requires finite numeric x and y coordinates.`,
						path: `${pathLabel}.position`,
						...posOf(lineCounter, nodeOffset(positionEntry.valueNode)),
					});
				} else {
					position = { x: xVal, y: yVal };
				}
			}
		}

		const children: MindmapNode[] = [];
		const childrenEntry = mapEntryAst(nodeMap, "children");
		if (
			childrenEntry !== undefined &&
			!(isScalar(childrenEntry.valueNode) && childrenEntry.valueNode.value === null)
		) {
			if (!isSeq(childrenEntry.valueNode)) {
				diagnostics.push({
					severity: "error",
					message: `Node 'children' at ${pathLabel} must be a YAML sequence.`,
					path: `${pathLabel}.children`,
					...posOf(lineCounter, nodeOffset(childrenEntry.valueNode)),
				});
			} else {
				for (let index = 0; index < childrenEntry.valueNode.items.length; index += 1) {
					const childAst = childrenEntry.valueNode.items[index];
					const childPath = `${pathLabel}.children[${index}]`;
					const childHint = isRoot ? `node-${index + 1}` : `${idHint}-${index + 1}`;
					if (!isMap(childAst)) {
						diagnostics.push({
							severity: "error",
							message: `Child node at ${childPath} must be a YAML mapping.`,
							path: childPath,
							...posOf(lineCounter, nodeOffset(childAst)),
						});
						continue;
					}
					children.push(parseNode(childAst, childPath, childHint, depth + 1, false));
				}
			}
		}

		return {
			id,
			text,
			children,
			...(side ? { side } : {}),
			...(collapsed ? { collapsed: true } : {}),
			...(image ? { image } : {}),
			...(position ? { position } : {}),
		};
	}

	const root = parseNode(rootAst, "root", "root", 0, true);

	const links: MindmapLink[] = [];
	const linksEntry = mapEntryAst(contents, "links");
	if (linksEntry !== undefined && !(isScalar(linksEntry.valueNode) && linksEntry.valueNode.value === null)) {
		if (!isSeq(linksEntry.valueNode)) {
			diagnostics.push({
				severity: "error",
				message: "Property 'links' must be a YAML sequence.",
				path: "links",
				...posOf(lineCounter, nodeOffset(linksEntry.valueNode)),
			});
		} else if (linksEntry.valueNode.items.length > MINDMAP_MAX_LINKS) {
			diagnostics.push({
				severity: "error",
				message: `Mind map exceeds the ${MINDMAP_MAX_LINKS}-link limit.`,
				path: "links",
				...posOf(lineCounter, nodeOffset(linksEntry.valueNode)),
			});
		} else {
			const seenEdges = new Set<string>();
			for (let i = 0; i < linksEntry.valueNode.items.length; i += 1) {
				const linkAst = linksEntry.valueNode.items[i];
				const linkPath = `links[${i}]`;
				if (!isMap(linkAst)) {
					diagnostics.push({
						severity: "error",
						message: `Cross-reference at ${linkPath} must be a YAML mapping.`,
						path: linkPath,
						...posOf(lineCounter, nodeOffset(linkAst)),
					});
					continue;
				}
				for (const pair of linkAst.items) {
					const k = isScalar(pair.key) ? String(pair.key.value) : "";
					if (!LINK_KEYS.has(k)) {
						diagnostics.push({
							severity: "error",
							message: `Unsupported cross-reference property "${k}" at ${linkPath}.`,
							path: `${linkPath}.${k}`,
							...posOf(lineCounter, nodeOffset(pair.key)),
						});
					}
				}
				const fromEntry = mapEntryAst(linkAst, "from");
				const toEntry = mapEntryAst(linkAst, "to");
				const labelEntry = mapEntryAst(linkAst, "label");

				const fromVal = isScalar(fromEntry?.valueNode) ? fromEntry?.valueNode.value : undefined;
				const toVal = isScalar(toEntry?.valueNode) ? toEntry?.valueNode.value : undefined;

				if (typeof fromVal !== "string" || !fromVal.trim()) {
					diagnostics.push({
						severity: "error",
						message: `Cross-reference at ${linkPath} requires a non-empty 'from' node id.`,
						path: `${linkPath}.from`,
						...posOf(lineCounter, nodeOffset(fromEntry?.valueNode ?? linkAst)),
					});
					continue;
				}
				if (typeof toVal !== "string" || !toVal.trim()) {
					diagnostics.push({
						severity: "error",
						message: `Cross-reference at ${linkPath} requires a non-empty 'to' node id.`,
						path: `${linkPath}.to`,
						...posOf(lineCounter, nodeOffset(toEntry?.valueNode ?? linkAst)),
					});
					continue;
				}

				const from = fromVal.trim();
				const to = toVal.trim();

				if (!declaredLinkableIds.has(from)) {
					diagnostics.push({
						severity: "error",
						message: `Cross-reference at ${linkPath} references unknown or undeclared source node "${from}".`,
						path: `${linkPath}.from`,
						...posOf(lineCounter, nodeOffset(fromEntry?.valueNode ?? linkAst)),
					});
				}
				if (!declaredLinkableIds.has(to)) {
					diagnostics.push({
						severity: "error",
						message: `Cross-reference at ${linkPath} references unknown or undeclared target node "${to}".`,
						path: `${linkPath}.to`,
						...posOf(lineCounter, nodeOffset(toEntry?.valueNode ?? linkAst)),
					});
				}
				if (from === to) {
					diagnostics.push({
						severity: "error",
						message: `Cross-reference at ${linkPath} cannot link node "${from}" to itself.`,
						path: linkPath,
						...posOf(lineCounter, nodeOffset(linkAst)),
					});
				}

				const edgeKey = `${from}\0${to}`;
				if (seenEdges.has(edgeKey)) {
					diagnostics.push({
						severity: "error",
						message: `Duplicate cross-reference from "${from}" to "${to}" at ${linkPath}.`,
						path: linkPath,
						...posOf(lineCounter, nodeOffset(linkAst)),
					});
				}
				seenEdges.add(edgeKey);

				let label: string | undefined;
				if (labelEntry !== undefined && !(isScalar(labelEntry.valueNode) && labelEntry.valueNode.value === null)) {
					const rawLabel = isScalar(labelEntry.valueNode) ? labelEntry.valueNode.value : undefined;
					if (typeof rawLabel !== "string") {
						diagnostics.push({
							severity: "error",
							message: `Cross-reference 'label' at ${linkPath} must be a string.`,
							path: `${linkPath}.label`,
							...posOf(lineCounter, nodeOffset(labelEntry.valueNode)),
						});
					} else if (rawLabel.length > 0) {
						label = rawLabel;
					}
				}

				links.push({
					from,
					to,
					...(label !== undefined ? { label } : {}),
				});
			}
		}
	}

	if (diagnostics.length > 0) {
		return { ok: false, diagnostics };
	}

	// Canonical `document` envelopes always keep `text` (and root id `root`); only `shorthand` files keep `title` when root used `title`.
	const textKey: "text" | "title" = dialect === "shorthand" && rootUsedTitle ? "title" : "text";

	return {
		ok: true,
		document: {
			version: 1,
			layout,
			root,
			links,
			format: {
				dialect,
				textKey,
				bom,
				lineEnding,
				explicitIds: explicitIdCount > 0,
			},
		},
	};
}

/**
 * Validate structural invariants on an in-memory `MindmapDocument` before committing state or writing.
 */
export function validateMindmapDocument(doc: MindmapDocument): readonly MindmapDiagnostic[] {
	const diagnostics: MindmapDiagnostic[] = [];
	if (doc.version !== 1) {
		diagnostics.push({ severity: "error", message: `Unsupported mind map version "${String(doc.version)}".` });
	}
	if (!isLayout(doc.layout)) {
		diagnostics.push({ severity: "error", message: `Unsupported layout "${String(doc.layout)}".` });
	}
	if ((doc.format?.dialect ?? "document") === "document" && doc.root.id !== "root") {
		diagnostics.push({
			severity: "error",
			message: `Canonical mind map root id must be "root" (got "${doc.root.id}").`,
			path: "root.id",
		});
	}

	const ids = new Set<string>();
	let count = 0;

	function walk(node: MindmapNode, pathLabel: string, depth: number): void {
		count += 1;
		if (count > MINDMAP_MAX_NODES) {
			diagnostics.push({
				severity: "error",
				message: `Mind map exceeds ${MINDMAP_MAX_NODES} nodes.`,
				path: pathLabel,
			});
			return;
		}
		if (depth > MINDMAP_MAX_DEPTH) {
			diagnostics.push({
				severity: "error",
				message: `Mind map exceeds depth ${MINDMAP_MAX_DEPTH}.`,
				path: pathLabel,
			});
			return;
		}
		if (!node.id.trim()) {
			diagnostics.push({ severity: "error", message: `Empty node id at ${pathLabel}.`, path: pathLabel });
		} else if (node.id.length > MINDMAP_MAX_ID_LENGTH) {
			diagnostics.push({
				severity: "error",
				message: `Node id at ${pathLabel} exceeds ${MINDMAP_MAX_ID_LENGTH} characters.`,
				path: pathLabel,
			});
		} else if (ids.has(node.id)) {
			diagnostics.push({
				severity: "error",
				message: `Duplicate node id "${node.id}" at ${pathLabel}.`,
				path: pathLabel,
			});
		} else {
			ids.add(node.id);
		}
		if (typeof node.text !== "string") {
			diagnostics.push({
				severity: "error",
				message: `Node text must be a string at ${pathLabel}.`,
				path: pathLabel,
			});
		}
		if (node.position && (!Number.isFinite(node.position.x) || !Number.isFinite(node.position.y))) {
			diagnostics.push({
				severity: "error",
				message: `Invalid node coordinates at ${pathLabel}.`,
				path: `${pathLabel}.position`,
			});
		}
		for (let i = 0; i < node.children.length; i += 1) {
			walk(node.children[i]!, `${pathLabel}.children[${i}]`, depth + 1);
		}
	}

	walk(doc.root, "root", 0);

	if (doc.links.length > MINDMAP_MAX_LINKS) {
		diagnostics.push({
			severity: "error",
			message: `Mind map exceeds ${MINDMAP_MAX_LINKS} cross-references.`,
			path: "links",
		});
		return diagnostics;
	}

	const seenEdges = new Set<string>();
	for (let i = 0; i < doc.links.length; i += 1) {
		const link = doc.links[i]!;
		if (!ids.has(link.from)) {
			diagnostics.push({
				severity: "error",
				message: `Cross-reference links[${i}] references unknown source "${link.from}".`,
				path: `links[${i}].from`,
			});
		}
		if (!ids.has(link.to)) {
			diagnostics.push({
				severity: "error",
				message: `Cross-reference links[${i}] references unknown target "${link.to}".`,
				path: `links[${i}].to`,
			});
		}
		if (link.from === link.to) {
			diagnostics.push({
				severity: "error",
				message: `Cross-reference links[${i}] cannot link "${link.from}" to itself.`,
				path: `links[${i}]`,
			});
		}
		const edgeKey = `${link.from}\0${link.to}`;
		if (seenEdges.has(edgeKey)) {
			diagnostics.push({
				severity: "error",
				message: `Duplicate cross-reference "${link.from}" -> "${link.to}".`,
				path: `links[${i}]`,
			});
		}
		seenEdges.add(edgeKey);
	}

	return diagnostics;
}

/**
 * Serialize a valid `MindmapDocument` back to YAML while preserving its dialect,
 * exact source coordinates (without rounding), BOM, and line-ending style (`\n` vs `\r\n`).
 */
export function serializeMindmapYaml(doc: MindmapDocument): string {
	const problems = validateMindmapDocument(doc);
	if (problems.length > 0) {
		throw new Error(problems[0]!.message);
	}

	const format = doc.format;
	const dialect = format?.dialect ?? "document";
	const textKey: "text" | "title" = dialect === "shorthand" ? (format?.textKey ?? "title") : "text";
	const referencedIds = new Set<string>();
	for (const link of doc.links) {
		referencedIds.add(link.from);
		referencedIds.add(link.to);
	}

	const includeAllIds = dialect === "document" || (format?.explicitIds ?? false) || referencedIds.size > 0;

	function serializeNode(node: MindmapNode, isRoot: boolean): Record<string, unknown> {
		const out: Record<string, unknown> = {};
		if (includeAllIds || referencedIds.has(node.id)) {
			out.id = node.id;
		}
		out[textKey] = node.text;
		if (node.side) out.side = node.side;
		if (node.collapsed) out.collapsed = true;
		if (node.image) out.image = node.image;
		if (node.position) {
			out.position = {
				x: node.position.x,
				y: node.position.y,
			};
		}
		if (node.children.length > 0) {
			out.children = node.children.map((child) => serializeNode(child, false));
		} else if (isRoot && dialect === "document") {
			out.children = [];
		}
		return out;
	}

	const serializedLinks = doc.links.map((link) => ({
		from: link.from,
		to: link.to,
		...(link.label ? { label: link.label } : {}),
	}));

	let payload: Record<string, unknown>;
	if (dialect === "shorthand") {
		payload = {
			...(doc.layout !== "horizontal-tree" ? { layout: doc.layout } : {}),
			...serializeNode(doc.root, true),
			...(serializedLinks.length > 0 ? { links: serializedLinks } : {}),
		};
	} else {
		payload = {
			version: 1,
			layout: doc.layout,
			root: serializeNode(doc.root, true),
			...(serializedLinks.length > 0 ? { links: serializedLinks } : {}),
		};
	}

	let yamlText = stringify(payload, {
		indent: 2,
		lineWidth: 0,
	});

	if (format?.lineEnding === "\r\n") {
		yamlText = yamlText.replace(/\r?\n/g, "\r\n");
	}
	if (format?.bom) {
		yamlText = `\uFEFF${yamlText}`;
	}
	if (new TextEncoder().encode(yamlText).byteLength > MINDMAP_MAX_BYTES) {
		throw new Error(`Serialized mind map exceeds the ${MINDMAP_MAX_BYTES}-byte size limit.`);
	}
	return yamlText;
}
