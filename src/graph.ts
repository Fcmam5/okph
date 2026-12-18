import { createHash } from "node:crypto";
import path from "node:path";
import { isReservedFile } from "./discover.js";
import type { ParsedLink } from "./parse.js";
import { globProblem, own } from "./security.js";

/** Input to the graph builder: a parsed doc plus its root-relative path. */
export interface GraphInput {
  readonly path: string;
  readonly title: string;
  readonly links: readonly ParsedLink[];
}

/** A graph node, one per document. */
export interface GraphNode {
  /** Deterministic, Mermaid-safe identifier derived from `path`. */
  readonly id: string;
  /** Root-relative POSIX path; the canonical node identity. */
  readonly path: string;
  /** Display label (document title). */
  readonly label: string;
}

/** A directed edge: `from` links to `to` (both are node paths). */
export interface GraphEdge {
  readonly from: string;
  readonly to: string;
  /** Set only on collapsed-directory edges whose every folded source was a reserved file. */
  readonly nav?: true;
}

/** Options for the dependent-side traversals. */
export interface TraversalOptions {
  /**
   * Follow links out of reserved files (`index.md`, `log.md`; spec §3.1)
   * too, so they count as dependents of everything they mention.
   * Defaults to `false`: listing or logging a document is not relying on it.
   */
  readonly includeNav?: boolean;
  /**
   * `getAffected` only: stop this many hops from the nearest seed (1 = the
   * seeds plus their direct dependents). Defaults to unlimited.
   */
  readonly depth?: number;
}

/** Edges eligible for a dependent-side walk. */
function reverseEdges(graph: Graph, options: TraversalOptions): readonly GraphEdge[] {
  return own(options, "includeNav")
    ? graph.edges
    : graph.edges.filter((e) => !isReservedFile(e.from));
}

/** A resolved document graph. */
export interface Graph {
  readonly nodes: readonly GraphNode[];
  readonly edges: readonly GraphEdge[];
}

/**
 * Build a directed graph from parsed documents.
 *
 * - One node per input document (sorted by path for deterministic output).
 * - One edge per internal link whose target is a known document.
 * - Links to non-existent targets are dropped (broken links are not edges).
 * - Duplicate edges are collapsed.
 *
 * Pure: no I/O. External links are ignored here (the graph is doc-to-doc).
 *
 * @throws If two document paths produce the same node identifier.
 */
export function buildGraph(docs: readonly GraphInput[]): Graph {
  const known = new Set(docs.map((d) => d.path));

  const nodes: GraphNode[] = docs
    .map((d) => ({ id: nodeId(d.path), path: d.path, label: d.title }))
    .sort((a, b) => a.path.localeCompare(b.path));

  const ids = new Set(nodes.map((n) => n.id));
  if (ids.size !== nodes.length) {
    throw new Error("Node id collision: two documents produced the same node id.");
  }

  const seen = new Set<string>();
  const edges: GraphEdge[] = [];
  for (const doc of docs) {
    for (const link of doc.links) {
      if (link.kind !== "internal") continue;
      if (!known.has(link.target)) continue;
      const key = `${doc.path}\u0000${link.target}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({ from: doc.path, to: link.target });
    }
  }
  edges.sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));

  return { nodes, edges };
}

/**
 * Direct internal dependencies: the paths `file` links to, sorted.
 * Unknown files yield an empty list.
 */
export function getDependencies(graph: Graph, file: string): string[] {
  return graph.edges
    .filter((e) => e.from === file)
    .map((e) => e.to)
    .sort((a, b) => a.localeCompare(b));
}

/**
 * Direct dependents: the paths that cite `file`, sorted.
 * Reserved files (`index.md`, `log.md`) are omitted unless
 * `options.includeNav` is set, since listing or logging a document is not
 * relying on it. Unknown files yield an empty list.
 */
export function getDependents(
  graph: Graph,
  file: string,
  options: TraversalOptions = {}
): string[] {
  return reverseEdges(graph, options)
    .filter((e) => e.to === file)
    .map((e) => e.from)
    .sort((a, b) => a.localeCompare(b));
}

/**
 * Subgraph containing `file` plus its direct dependencies and dependents:
 * the file's immediate neighborhood. Unknown files yield an empty graph.
 */
export function neighborhood(graph: Graph, file: string): Graph {
  if (!graph.nodes.some((n) => n.path === file)) {
    return { nodes: [], edges: [] };
  }
  const keep = new Set([file]);
  for (const e of graph.edges) {
    if (e.from === file) keep.add(e.to);
    if (e.to === file) keep.add(e.from);
  }
  return {
    nodes: graph.nodes.filter((n) => keep.has(n.path)),
    edges: graph.edges.filter((e) => keep.has(e.from) && keep.has(e.to)),
  };
}

/**
 * Directional subgraph: `file` plus its direct dependencies (`"deps"`) or
 * direct dependents (`"dependents"`), with only the edges in that direction.
 * Unknown files yield an empty graph.
 */
export function subgraph(
  graph: Graph,
  file: string,
  direction: "deps" | "dependents",
  options: TraversalOptions = {}
): Graph {
  if (!graph.nodes.some((n) => n.path === file)) {
    return { nodes: [], edges: [] };
  }
  const isDeps = direction === "deps";
  const related = new Set(
    isDeps ? getDependencies(graph, file) : getDependents(graph, file, options)
  );
  const keep = new Set([file, ...related]);
  return {
    nodes: graph.nodes.filter((n) => keep.has(n.path)),
    edges: graph.edges.filter((e) =>
      isDeps ? e.from === file && related.has(e.to) : e.to === file && related.has(e.from)
    ),
  };
}

/**
 * Potentially affected documents: the seeds plus every document that
 * transitively cites them (reverse traversal). Links out of reserved files
 * are not followed unless `options.includeNav` is set, so a directory
 * listing does not make itself affected by everything it lists. Cycle-safe
 * via a visited set. Unknown seeds are ignored; an all-unknown seed list
 * yields [].
 *
 * `options.depth` limits the walk to that many hops from the nearest seed.
 *
 * Reachable ≠ definitely affected — callers should phrase output as
 * "potentially affected".
 */
export function getAffected(
  graph: Graph,
  files: readonly string[],
  options: TraversalOptions = {}
): string[] {
  const incoming = new Map<string, string[]>();
  for (const e of reverseEdges(graph, options)) {
    const list = incoming.get(e.to);
    if (list) list.push(e.from);
    else incoming.set(e.to, [e.from]);
  }

  const maxDepth = own(options, "depth") ?? Infinity;
  if (!(maxDepth >= 0)) throw new RangeError("depth must be a non-negative number.");
  const known = new Set(graph.nodes.map((n) => n.path));
  const affected = new Set<string>();
  let level = files.filter((f) => known.has(f));

  for (let hops = 0; level.length > 0 && hops <= maxDepth; hops++) {
    const next: string[] = [];
    for (const cur of level) {
      if (affected.has(cur)) continue;
      affected.add(cur);
      for (const from of incoming.get(cur) ?? []) {
        if (!affected.has(from)) next.push(from);
      }
    }
    level = next;
  }

  return [...affected].sort((a, b) => a.localeCompare(b));
}

/**
 * Induced subgraph: only the given node paths and the edges between them.
 * Paths that are not nodes are ignored.
 */
export function inducedSubgraph(graph: Graph, paths: readonly string[]): Graph {
  const keep = new Set(paths);
  return {
    nodes: graph.nodes.filter((n) => keep.has(n.path)),
    edges: graph.edges.filter((e) => keep.has(e.from) && keep.has(e.to)),
  };
}

/**
 * Display-only view: every node under a directory matching one of `dirs`
 * (globs against root-relative, /-separated directory paths) is folded into
 * a single cluster node with path `<dir>/` and label `<dir>/ (N docs)`.
 * The shallowest matching ancestor wins; a trailing `/` or `/**` names the
 * directory itself. Edges are redirected to the cluster, deduplicated, and
 * dropped when both ends land in the same cluster. Paths in `keep` are never
 * folded, so seeds stay visible. Globs that matched no directory are
 * appended to `unmatched` (when given), so callers can flag a typo.
 *
 * Use it on a graph about to be rendered, never before a traversal: it
 * changes which paths exist.
 *
 * @throws If a glob is unsafe to match (see `globProblem`), or a cluster id
 * collides with a node id.
 */
export function collapseDirs(
  graph: Graph,
  dirs: readonly string[],
  keep: readonly string[] = [],
  unmatched: string[] = []
): Graph {
  for (const d of dirs) {
    const problem = globProblem(d);
    if (problem) throw new Error(`Invalid collapse glob: ${problem}.`);
  }
  const globs = dirs.map(dirGlob);
  const hit = new Set<number>();
  const memo = new Map<string, boolean>();
  const matches = (dir: string) => {
    let found = memo.get(dir);
    if (found === undefined) {
      found = false;
      globs.forEach((g, i) => {
        if (path.matchesGlob(dir, g)) {
          hit.add(i);
          found = true;
        }
      });
      memo.set(dir, found);
    }
    return found;
  };

  const kept = new Set(keep);
  const clusterOf = new Map<string, string>();
  for (const { path: p } of graph.nodes) {
    const parts = p.split("/");
    let outer: string | undefined;
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      if (matches(dir)) outer ??= dir;
    }
    if (outer !== undefined && !kept.has(p)) clusterOf.set(p, `${outer}/`);
  }
  dirs.forEach((d, i) => hit.has(i) || unmatched.push(d));
  if (clusterOf.size === 0) return graph;

  const counts = new Map<string, number>();
  for (const c of clusterOf.values()) counts.set(c, (counts.get(c) ?? 0) + 1);
  const clusters = [...counts].map(([dir, n]) => ({
    id: nodeId(dir),
    path: dir,
    label: `${dir} (${n} ${n === 1 ? "doc" : "docs"})`,
  }));
  const nodes = [...graph.nodes.filter((n) => !clusterOf.has(n.path)), ...clusters].sort((a, b) =>
    a.path.localeCompare(b.path)
  );
  if (new Set(nodes.map((n) => n.id)).size !== nodes.length) {
    throw new Error("Node id collision: a collapsed directory produced the same node id as another node.");
  }

  const to = (p: string) => clusterOf.get(p) ?? p;
  const merged = new Map<string, { from: string; to: string; nav: boolean }>();
  for (const e of graph.edges) {
    const from = to(e.from);
    const dest = to(e.to);
    if (from === dest && clusterOf.has(e.from)) continue;
    const nav = e.nav === true || isReservedFile(e.from);
    const key = `${from}\u0000${dest}`;
    const prev = merged.get(key);
    if (prev) prev.nav &&= nav;
    else merged.set(key, { from, to: dest, nav });
  }
  const edges: GraphEdge[] = [...merged.values()]
    .map(({ from, to: dest, nav }) =>
      nav && from.endsWith("/")
        ? { from, to: dest, nav: true as const }
        : { from, to: dest }
    )
    .sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
  return { nodes, edges };
}

/** A directory glob without trailing slashes or a trailing `/**`; a loop, not a regex, to stay linear. */
function dirGlob(glob: string): string {
  let end = glob.length;
  while (end > 0 && glob[end - 1] === "/") end--;
  const trimmed = glob.slice(0, end);
  return trimmed.endsWith("/**") ? trimmed.slice(0, -3) : trimmed;
}

/** Deterministic, collision-resistant, Mermaid-safe node id from a path. */
function nodeId(value: string): string {
  const hash = createHash("sha256").update(value).digest("hex").slice(0, 8);
  return `n_${hash}`;
}
