import { describe, it, expect } from "vitest";
import { buildGraph, collapseDirs } from "../src/graph.js";

const docs = [
  { path: "a.md", title: "A", links: [{ text: "B", href: "b.md", kind: "internal" as const, target: "b.md" }] },
  { path: "b.md", title: "B", links: [] },
];

describe("buildGraph", () => {
  it("creates one node per doc, sorted by path, with stable ids", () => {
    const g1 = buildGraph(docs);
    const g2 = buildGraph(docs);
    expect(g1.nodes.map((n) => n.path)).toEqual(["a.md", "b.md"]);
    expect(g1.nodes.map((n) => n.label)).toEqual(["A", "B"]);
    expect(g1.nodes.map((n) => n.id)).toEqual(g2.nodes.map((n) => n.id));
    expect(new Set(g1.nodes.map((n) => n.id)).size).toBe(2);
  });

  it("adds internal edges between existing docs", () => {
    const g = buildGraph(docs);
    expect(g.edges).toEqual([{ from: "a.md", to: "b.md" }]);
  });

  it("drops links to non-existent targets", () => {
    const g = buildGraph([
      { path: "a.md", title: "A", links: [{ text: "x", href: "missing.md", kind: "internal" as const, target: "missing.md" }] },
    ]);
    expect(g.edges).toEqual([]);
  });

  it("dedups duplicate edges", () => {
    const g = buildGraph([
      { path: "a.md", title: "A", links: [
        { text: "B", href: "b.md", kind: "internal" as const, target: "b.md" },
        { text: "again", href: "b.md", kind: "internal" as const, target: "b.md" },
      ] },
      { path: "b.md", title: "B", links: [] },
    ]);
    expect(g.edges).toEqual([{ from: "a.md", to: "b.md" }]);
  });

  it("keeps edges out of reserved files — exclusion is a traversal decision", () => {
    const g = buildGraph([
      { path: "index.md", title: "Root", links: [{ text: "B", href: "b.md", kind: "internal" as const, target: "b.md" }] },
      { path: "docs/index.md", title: "Docs", links: [{ text: "B", href: "../b.md", kind: "internal" as const, target: "b.md" }] },
      { path: "log.md", title: "Log", links: [{ text: "B", href: "b.md", kind: "internal" as const, target: "b.md" }] },
      { path: "b.md", title: "B", links: [] },
    ]);
    expect(g.edges).toEqual([
      { from: "docs/index.md", to: "b.md" },
      { from: "index.md", to: "b.md" },
      { from: "log.md", to: "b.md" },
    ]);
  });

  it("keeps links into a reserved file as ordinary edges", () => {
    const g = buildGraph([
      { path: "a.md", title: "A", links: [{ text: "i", href: "index.md", kind: "internal" as const, target: "index.md" }] },
      { path: "index.md", title: "Root", links: [] },
    ]);
    expect(g.edges).toEqual([{ from: "a.md", to: "index.md" }]);
  });
});

describe("buildGraph edge cases", () => {
  it("ignores external links and links to unknown documents", () => {
    const g = buildGraph([
      {
        path: "a.md",
        title: "A",
        links: [
          { text: "x", href: "https://example.com", kind: "external", target: "https://example.com" },
          { text: "n", href: "nope.md", kind: "internal", target: "nope.md" },
        ],
      },
    ]);
    expect(g.edges).toEqual([]);
  });

  it("collapses duplicate links into one edge", () => {
    const link = { text: "b", href: "b.md", kind: "internal" as const, target: "b.md" };
    const g = buildGraph([
      { path: "a.md", title: "A", links: [link, link] },
      { path: "b.md", title: "B", links: [] },
    ]);
    expect(g.edges).toEqual([{ from: "a.md", to: "b.md" }]);
  });

  it("throws when two paths hash to the same node id", () => {
    // Real 32-bit sha256-prefix collision (both map to n_ef7f8f80).
    expect(() =>
      buildGraph([
        { path: "c16665.md", title: "X", links: [] },
        { path: "c159097.md", title: "Y", links: [] },
      ])
    ).toThrow(/Node id collision/);
  });
});

describe("collapseDirs", () => {
  const doc = (p: string, ...targets: string[]) => ({
    path: p,
    title: p,
    links: targets.map((t) => ({ text: t, href: t, kind: "internal" as const, target: t })),
  });
  const g = buildGraph([
    doc("glossary.md"),
    doc("m/a.md", "glossary.md", "m/b.md"),
    doc("m/b.md", "m/a.md", "m/deep/c.md"),
    doc("m/deep/c.md", "m/a.md"),
    doc("p/x.md", "m/a.md", "m/b.md"),
  ]);

  it("folds each matching directory into one node, merging edges and dropping internal ones", () => {
    const c = collapseDirs(g, ["m"]);
    expect(c.nodes.map((n) => [n.path, n.label])).toEqual([
      ["glossary.md", "glossary.md"],
      ["m/", "m/ (3 docs)"],
      ["p/x.md", "p/x.md"],
    ]);
    expect(c.edges).toEqual([
      { from: "m/", to: "glossary.md" },
      { from: "p/x.md", to: "m/" },
    ]);
  });

  it("uses the shallowest matching ancestor, so nested dirs fold into the outer cluster", () => {
    expect(collapseDirs(g, ["m/deep", "m"]).nodes.map((n) => n.path)).toEqual([
      "glossary.md",
      "m/",
      "p/x.md",
    ]);
    expect(collapseDirs(g, ["**/deep"]).nodes.map((n) => n.label)).toContain("m/deep/ (1 doc)");
  });

  it("accepts a trailing slash and leaves non-matching graphs alone", () => {
    expect(collapseDirs(g, ["m/"]).nodes.map((n) => n.path)).toContain("m/");
    expect(collapseDirs(g, ["nope"])).toEqual(g);
    expect(collapseDirs(g, [])).toEqual(g);
  });

  it("never folds kept paths, so seeds stay visible next to their cluster", () => {
    const c = collapseDirs(g, ["m"], ["m/a.md"]);
    expect(c.nodes.map((n) => [n.path, n.label])).toEqual([
      ["glossary.md", "glossary.md"],
      ["m/", "m/ (2 docs)"],
      ["m/a.md", "m/a.md"],
      ["p/x.md", "p/x.md"],
    ]);
    expect(c.edges).toEqual([
      { from: "m/", to: "m/a.md" },
      { from: "m/a.md", to: "glossary.md" },
      { from: "m/a.md", to: "m/" },
      { from: "p/x.md", to: "m/" },
      { from: "p/x.md", to: "m/a.md" },
    ]);
  });

  it("keeps an explicit self-link on a document that is not folded", () => {
    const self = buildGraph([doc("a.md", "a.md", "m/b.md"), doc("m/b.md")]);
    expect(collapseDirs(self, ["m"]).edges).toEqual([
      { from: "a.md", to: "a.md" },
      { from: "a.md", to: "m/" },
    ]);
  });

  it("marks a cluster edge as navigation only when every folded source was a reserved file", () => {
    const nav = buildGraph([
      doc("m/index.md", "t.md"),
      doc("m/a.md", "u.md"),
      doc("m/log.md", "u.md"),
      doc("t.md"),
      doc("u.md"),
    ]);
    expect(collapseDirs(nav, ["m"]).edges).toEqual([
      { from: "m/", to: "t.md", nav: true },
      { from: "m/", to: "u.md" },
    ]);
  });

  it("normalizes trailing slashes, including long runs, in linear time", () => {
    const paths = (globs: string[]) => collapseDirs(g, globs).nodes.map((n) => n.path);
    expect(paths(["m///"])).toContain("m/");
    expect(paths(["m/**/"])).toContain("m/");
    const t = Date.now();
    expect(paths(["/".repeat(200) + "x"])).toEqual(g.nodes.map((n) => n.path));
    expect(Date.now() - t).toBeLessThan(1000);
  });

  it("treats a trailing /** like the directory itself", () => {
    expect(collapseDirs(g, ["m/**"]).nodes.map((n) => n.path)).toEqual(["glossary.md", "m/", "p/x.md"]);
  });

  it("throws rather than merge a cluster with a document whose node id collides", () => {
    const clusterId = collapseDirs(g, ["m"]).nodes.find((n) => n.path === "m/")!.id;
    const forged = {
      nodes: [...g.nodes.filter((n) => n.path === "glossary.md").map((n) => ({ ...n, id: clusterId })), ...g.nodes.filter((n) => n.path.startsWith("m/"))],
      edges: [],
    };
    expect(() => collapseDirs(forged, ["m"])).toThrow(/Node id collision/);
  });

  it("refuses globs that would hang matching", () => {
    expect(() => collapseDirs(g, ["{1..9999999}"])).toThrow(/range/);
  });

  it("gives cluster nodes stable ids distinct from document ids", () => {
    const ids = collapseDirs(g, ["m"]).nodes.map((n) => n.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(collapseDirs(g, ["m"]).nodes[1]!.id).toBe(collapseDirs(g, ["m"]).nodes[1]!.id);
  });
});
