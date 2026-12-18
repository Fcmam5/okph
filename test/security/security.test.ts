import { describe, it, expect } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { safeHref, escapeLabel, terminalSafe, globProblem } from "../../src/security.js";
import { loadGraph } from "../../src/index.js";

describe("safeHref", () => {
  it("allows relative paths when no base url", () => {
    expect(safeHref("docs/ledger.md")).toBe("docs/ledger.md");
  });

  it("blocks javascript: scheme", () => {
    expect(safeHref("javascript:alert(1)")).toBeNull();
  });

  it("blocks data: and file: schemes", () => {
    expect(safeHref("data:text/html,<script>")).toBeNull();
    expect(safeHref("file:///etc/passwd")).toBeNull();
  });

  it("allows http/https absolute urls", () => {
    expect(safeHref("https://example.com/x")).toBe("https://example.com/x");
  });

  it("joins relative path onto base url without escaping origin", () => {
    expect(safeHref("docs/a.md", "https://gh.com/o/r/blob/main")).toBe(
      "https://gh.com/o/r/blob/main/docs/a.md"
    );
  });

  it("blocks path traversal that escapes the base url origin", () => {
    expect(safeHref("../../../etc/passwd", "https://gh.com/o/r/blob/main")).toBeNull();
  });

  it("blocks chars that break out of the click directive", () => {
    expect(safeHref('x".md')).toBeNull();
    expect(safeHref("x\n.md")).toBeNull();
    expect(safeHref("x\r.md")).toBeNull();
    expect(safeHref("x`.md")).toBeNull();
    expect(safeHref('x".md', "https://gh.com/o/r")).toBeNull();
  });

  it("blocks bare scheme prefixes that are not real absolute URLs", () => {
    // A file can legitimately be named `https:evil.com.md`; new URL would
    // otherwise parse it as a cross-origin link.
    expect(safeHref("https:evil.com.md")).toBeNull();
    expect(safeHref("http:x")).toBeNull();
  });

  it("percent-encodes segments so encoded traversal cannot escape", () => {
    // `%2e%2e` is a literal directory name; encoding it to `%252e%252e`
    // keeps it in-tree both bare and when joined onto a base URL.
    expect(safeHref("%2e%2e/%2e%2e/x.md")).toBe("%252e%252e/%252e%252e/x.md");
    expect(safeHref("%2e%2e/%2e%2e/x.md", "https://gh.com/o/r/blob/main")).toBe(
      "https://gh.com/o/r/blob/main/%252e%252e/%252e%252e/x.md"
    );
  });

  it("encodes url-significant chars in filenames", () => {
    expect(safeHref("a#b.md")).toBe("a%23b.md");
    expect(safeHref("a b.md")).toBe("a%20b.md");
    expect(safeHref("a%20b.md")).toBe("a%2520b.md");
    expect(safeHref("a?b.md")).toBe("a%3Fb.md");
  });
});

describe("escapeLabel terminal safety", () => {
  it("replaces carriage returns and other control characters, which would forge terminal output", () => {
    expect(escapeLabel("a\rFORGED")).toBe("a FORGED");
    expect(escapeLabel("x\u001b[31my")).toBe("x #91;31my");
    expect(escapeLabel("p\u0085q\u007fr")).toBe("p q r");
    expect(escapeLabel("one\r\ntwo")).toBe("one two");
  });

  it("makes bidi overrides visible instead of reordering the label", () => {
    expect(escapeLabel("a\u202Eb")).toBe("a#92;u202Eb");
    expect(escapeLabel("a\u2066b")).toBe("a#92;u2066b");
  });
});

describe("escapeLabel", () => {
  it("escapes quotes and collapses newlines", () => {
    expect(escapeLabel('a "b"\nc')).toBe('a #quot;b#quot; c');
  });

  it("neutralizes brackets used for mermaid node syntax", () => {
    expect(escapeLabel("x[y]z")).toBe("x#91;y#93;z");
  });

  it("neutralizes html and entity injection", () => {
    expect(escapeLabel("<img src=x>")).toBe("#60;img src=x#62;");
    // `&#60;` would decode to `<` in html renderers; `#60;` too.
    expect(escapeLabel("&#60;")).toBe("#38;#35;60;");
    expect(escapeLabel("a\\nb")).toBe("a#92;nb");
  });
});

describe("terminalSafe", () => {
  it("passes plain names through", () => {
    expect(terminalSafe("docs/a.md")).toBe("docs/a.md");
  });

  it("quotes names containing terminal control chars", () => {
    expect(terminalSafe("a\x1b[31m.md")).toBe(JSON.stringify("a\x1b[31m.md"));
    expect(terminalSafe("a\nb.md")).toBe(JSON.stringify("a\nb.md"));
  });

  it("renders bidirectional controls as visible Unicode escapes", () => {
    expect(terminalSafe("safe\u202Ecod.exe")).toBe("safe\\u202Ecod.exe");
  });
});

describe("safeHref remaining branches", () => {
  it("rejects an http(s) URL the URL parser cannot read", () => {
    expect(safeHref("https://")).toBeNull();
    expect(safeHref("http://[bad")).toBeNull();
  });

  it("rejects any non-http(s) scheme written with //", () => {
    for (const bad of ["ftp://example.com/x", "javascript://x", "file:///etc/passwd", "ws://h/x"]) {
      expect(safeHref(bad)).toBeNull();
      expect(safeHref(bad, "https://example.com/docs")).toBeNull();
    }
  });

  it("accepts http and https URLs case-insensitively, normalized", () => {
    expect(safeHref("HTTP://Example.com/a b")).toBe("http://example.com/a%20b");
    expect(safeHref("https://example.com/x")).toBe("https://example.com/x");
  });

  it("rejects protocol-relative targets", () => {
    expect(safeHref("//evil.example/x")).toBeNull();
    expect(safeHref("//evil.example/x", "https://example.com/docs")).toBeNull();
  });

  it("rejects absolute and escaping paths when no base url is given", () => {
    expect(safeHref("/etc/passwd")).toBeNull();
    expect(safeHref("../outside.md")).toBeNull();
    expect(safeHref("a/../../outside.md")).toBeNull();
  });

  it("rejects an unusable or non-http base url", () => {
    expect(safeHref("a.md", "not a url")).toBeNull();
    expect(safeHref("a.md", "ftp://example.com/docs")).toBeNull();
    expect(safeHref("a.md", "javascript:alert(1)")).toBeNull();
  });

  it("joins onto a base with or without a trailing slash, and blocks traversal", () => {
    expect(safeHref("a.md", "https://example.com/docs")).toBe("https://example.com/docs/a.md");
    expect(safeHref("a.md", "https://example.com/docs/")).toBe("https://example.com/docs/a.md");
    expect(safeHref("../x.md", "https://example.com/docs")).toBeNull();
    expect(safeHref("%2e%2e/x.md", "https://example.com/docs")).toBe(
      "https://example.com/docs/%252e%252e/x.md"
    );
  });
});

describe("globProblem", () => {
  it("accepts ordinary and modestly braced globs", () => {
    for (const g of ["a.md", "**/{index,log}.md", "systems/mobile/modules", "{a,b}/{c,d}", "m/**", "**/deep", "**/mod*"]) {
      expect(globProblem(g)).toBeNull();
    }
  });

  it("rejects over-long globs", () => {
    expect(globProblem("x".repeat(257))).toBe("exceeds 256 characters");
  });

  it("rejects numeric brace ranges and brace explosions that would hang matching", () => {
    expect(globProblem("{1..9999999}")).toContain("range");
    expect(globProblem("{a,b}".repeat(16))).toContain("braces");
    expect(globProblem("*(a|aa)b")).toContain("extglob");
    expect(globProblem("*a*a*a*b")).toContain("single-star");
    expect(globProblem("**a**a**a**a**a**a**a**b")).toContain("single-star");
    expect(globProblem("{" + "a,".repeat(40) + "b}")).toContain("braces");
  });
});

describe("loadGraph exclude globs", () => {
  it("refuses a glob that would hang matching instead of running it", async () => {
    await expect(loadGraph(".", { exclude: ["*a*a*a*a*b"] })).rejects.toThrow(/Invalid exclude glob/);
  });
});

describe("loadGraph exclude snapshot", () => {
  it("applies the exclude list as it was when the call started", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "okph-snap-"));
    try {
      await writeFile(path.join(dir, "a.md"), "# A\n");
      await writeFile(path.join(dir, "b.md"), "# B\n");
      const exclude = ["a.md"];
      const pending = loadGraph(dir, { exclude });
      exclude.push("b.md", "*a*a*a*a*b");
      expect((await pending).nodes.map((n) => n.path)).toEqual(["b.md"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("getAffected depth", () => {
  it("rejects a negative or NaN depth instead of silently returning nothing", async () => {
    const { buildGraph, getAffected } = await import("../../src/graph.js");
    const g = buildGraph([{ path: "a.md", title: "A", links: [] }]);
    expect(() => getAffected(g, ["a.md"], { depth: -1 })).toThrow(RangeError);
    expect(() => getAffected(g, ["a.md"], { depth: NaN })).toThrow(RangeError);
    expect(getAffected(g, ["a.md"], { depth: 0 })).toEqual(["a.md"]);
  });
});
