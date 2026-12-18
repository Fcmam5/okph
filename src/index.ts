import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { discover, toPosix } from "./discover.js";
import { MAX_CONCURRENT_READS, MAX_DOC_BYTES, mapLimit } from "./limits.js";
import { parseDoc } from "./parse.js";
import { buildGraph, collapseDirs, neighborhood, type Graph, type GraphInput } from "./graph.js";
import { MAX_GRAPH_SIZE, exceedsGraphSize, renderMermaid, type RenderOptions } from "./mermaid.js";
import { globProblem, own, terminalSafe } from "./security.js";

export { discover, toPosix, resolveDocPath, isReservedFile } from "./discover.js";
export { parseDoc } from "./parse.js";
export {
  buildGraph,
  getAffected,
  getDependencies,
  getDependents,
  inducedSubgraph,
  neighborhood,
  subgraph,
} from "./graph.js";
export { renderMermaid } from "./mermaid.js";
export { safeHref, escapeLabel, terminalSafe } from "./security.js";
export { changedMarkdownFiles } from "./git.js";
export { validate, WARNING_KINDS } from "./validate.js";
export type {
  Diagnostic,
  DiagnosticLevel,
  ValidateOptions,
  ValidateResult,
  WarningKind,
} from "./validate.js";
export type { ParsedDoc, ParsedLink } from "./parse.js";
export type {
  Graph,
  GraphNode,
  GraphEdge,
  GraphInput,
  TraversalOptions,
} from "./graph.js";
export type { RenderOptions } from "./mermaid.js";

/** Options for {@link loadGraph}. */
export interface LoadGraphOptions {
  /**
   * Extra root-relative POSIX paths to include as stub nodes when absent on
   * disk — e.g. deleted documents. Edges from surviving documents to them are
   * kept, so impact analysis can still find their dependents.
   */
  readonly extraPaths?: readonly string[];
  /**
   * Glob patterns matched against root-relative paths; matches are excluded
   * from the graph entirely — no node, no edges, not a seed. E.g.
   * `index.md` or `docs/{index,log}.md`.
   */
  readonly exclude?: readonly string[];
}

export { MAX_DOC_BYTES } from "./limits.js";

/**
 * Read a folder of markdown documents and build the document graph.
 * Offline and read-only: it only reads files under `root`.
 *
 * @throws If a discovered file exceeds {@link MAX_DOC_BYTES}.
 */
export async function loadGraph(root: string, options: LoadGraphOptions = {}): Promise<Graph> {
  const exclude = [...(own(options, "exclude") ?? [])];
  for (const g of exclude) {
    const problem = globProblem(g);
    if (problem) throw new Error(`Invalid exclude glob: ${problem}.`);
  }
  const files = (await discover(root)).filter(
    (rel) => !exclude.some((glob) => path.matchesGlob(rel, glob))
  );
  const docs: GraphInput[] = await mapLimit(files, MAX_CONCURRENT_READS, async (rel) => {
    const abs = path.join(root, rel);
    const info = await stat(abs);
    if (info.size > MAX_DOC_BYTES) {
      throw new Error(
        `File too large: ${terminalSafe(rel)} (${info.size} bytes, limit is ${MAX_DOC_BYTES})`
      );
    }
    const content = await readFile(abs, "utf8");
    const { title, links } = parseDoc(content, rel);
    return { path: rel, title, links };
  });
  const seen = new Set(files);
  for (const p of own(options, "extraPaths") ?? []) {
    if (!seen.has(p) && !exclude.some((glob) => path.matchesGlob(p, glob))) {
      docs.push({ path: p, title: path.posix.basename(p, ".md"), links: [] });
    }
  }
  return buildGraph(docs);
}

/** Options for {@link generateMermaid}. */
export interface GenerateOptions extends RenderOptions {
  /**
   * Directory globs (relative to the scanned root) to draw as one node each,
   * e.g. `systems/mobile/modules`, so a big directory fits the size limit.
   * When rendering a single file, that file stays visible. Display only.
   * A glob that matches no directory is an error.
   */
  readonly collapse?: readonly string[];
}

/**
 * Read markdown documents and render a clickable Mermaid graph.
 *
 * A directory renders its complete document graph. A file renders that
 * document's immediate neighborhood, using its containing directory as the
 * graph root. Navigation edges are kept and drawn dotted.
 * Offline and read-only: it returns a string and sanitizes untrusted content
 * during rendering.
 *
 * @throws If a file is not a discovered markdown document, or if the graph
 * exceeds the size limit unless `options.allowLarge` is enabled.
 */
export async function generateMermaid(
  root: string,
  options: GenerateOptions = {}
): Promise<string> {
  const info = await stat(root);
  let graph: Graph;
  let keep: string[] = [];
  if (info.isFile()) {
    const dir = path.dirname(root);
    const rel = toPosix(path.basename(root));
    graph = neighborhood(await loadGraph(dir), rel);
    keep = [rel];
    if (graph.nodes.length === 0) {
      throw new Error(`Not a known document: ${root}`);
    }
  } else {
    graph = await loadGraph(root);
  }
  const unmatched: string[] = [];
  graph = collapseDirs(graph, own(options, "collapse") ?? [], keep, unmatched);
  if (unmatched.length > 0) {
    throw new Error(
      `collapse '${terminalSafe(unmatched[0]!)}' matched no directory (globs are relative to the scanned root, e.g. 'systems/mobile/modules').`
    );
  }
  if (!own(options, "allowLarge") && exceedsGraphSize(graph)) {
    throw new Error(
      `Graph has ${graph.nodes.length} nodes and ${graph.edges.length} edges, which exceeds the ${MAX_GRAPH_SIZE} node/edge limit. Some renderers (e.g. GitHub) will not display it. Pass allowLarge: true to render anyway.`
    );
  }
  return renderMermaid(graph, options);
}
