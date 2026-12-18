import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateMermaid, loadGraph, MAX_DOC_BYTES } from "../../src/index.js";
import { mapLimit } from "../../src/limits.js";

let tmpDir: string;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "okph-size-"));
  for (let i = 1; i <= 501; i++) {
    const content = `---\ntitle: Doc ${i}\n---\n\n[Doc 1](doc1.md)\n`;
    fs.writeFileSync(path.join(tmpDir, `doc${i}.md`), content);
  }
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("size limit", () => {
  it("sanitizes an oversized file path while preserving size details", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "okph-oversized-"));
    const filename = "safe\u202Ecod.md";
    fs.writeFileSync(path.join(dir, filename), Buffer.alloc(MAX_DOC_BYTES + 1));
    try {
      await expect(loadGraph(dir)).rejects.toThrow(
        `File too large: safe\\u202Ecod.md (${MAX_DOC_BYTES + 1} bytes, limit is ${MAX_DOC_BYTES})`
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("throws when a graph exceeds 500 nodes", async () => {
    await expect(generateMermaid(tmpDir)).rejects.toThrow(
      /exceeds the 500 node\/edge limit/
    );
  });

  it("renders anyway with allowLarge", async () => {
    const out = await generateMermaid(tmpDir, { allowLarge: true });
    expect(out).toContain("graph TD");
  });
});

describe("generateMermaid collapse", () => {
  let nested: string;
  beforeAll(() => {
    nested = fs.mkdtempSync(path.join(os.tmpdir(), "okph-collapse-"));
    fs.mkdirSync(path.join(nested, "mod"));
    fs.writeFileSync(path.join(nested, "top.md"), "# Top\n\n[x](mod/p0.md)\n");
    for (let i = 0; i < 501; i++) {
      fs.writeFileSync(path.join(nested, "mod", `p${i}.md`), `# P${i}\n\n[top](../top.md)\n`);
    }
  });
  afterAll(() => {
    fs.rmSync(nested, { recursive: true, force: true });
  });

  it("folds a directory so an oversized graph fits the limit", async () => {
    await expect(generateMermaid(nested)).rejects.toThrow(/exceeds the 500/);
    const out = await generateMermaid(nested, { collapse: ["mod"] });
    expect(out).toContain('(["mod/ (501 docs)"])');
    expect(out).not.toContain("p0.md");
  });

  it("keeps the named file visible when rendering a single file's neighborhood", async () => {
    const out = await generateMermaid(path.join(nested, "top.md"), { collapse: ["mod"] });
    expect(out).toContain('["Top"]');
    expect(out).toContain('(["mod/ (501 docs)"])');
  });

  it("fails on a glob that matches no directory or is unsafe to match", async () => {
    await expect(generateMermaid(nested, { collapse: ["nope"], allowLarge: true })).rejects.toThrow(
      /collapse 'nope' matched no directory/
    );
    await expect(generateMermaid(nested, { collapse: ["*a*a*a*a*b"] })).rejects.toThrow(
      /Invalid collapse glob/
    );
  });
});

describe("mapLimit", () => {
  it("keeps at most `limit` calls in flight and preserves order", async () => {
    let inFlight = 0;
    let peak = 0;
    const items = Array.from({ length: 50 }, (_, i) => i);
    const out = await mapLimit(items, 4, async (n) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      inFlight--;
      return n * 2;
    });
    expect(peak).toBeLessThanOrEqual(4);
    expect(out).toEqual(items.map((n) => n * 2));
  });

  it("stops starting new calls after one rejects", async () => {
    let started = 0;
    await expect(
      mapLimit(Array.from({ length: 200 }, (_, i) => i), 2, async (n) => {
        started++;
        await new Promise((resolve) => setImmediate(resolve));
        if (n === 1) throw new Error("boom");
        return n;
      })
    ).rejects.toThrow("boom");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(started).toBeLessThan(20);
  });

  it("rejects when a call rejects", async () => {
    await expect(
      mapLimit([1, 2, 3], 2, async (n) => {
        if (n === 2) throw new Error("boom");
        return n;
      })
    ).rejects.toThrow("boom");
  });
});

describe("mapLimit edge cases", () => {
  it("returns an empty array for no items", async () => {
    expect(await mapLimit([], 4, async (n: number) => n)).toEqual([]);
  });

  it("runs sequentially with a limit of 1", async () => {
    const order: number[] = [];
    await mapLimit([1, 2, 3], 1, async (n) => {
      order.push(n);
      await new Promise((resolve) => setImmediate(resolve));
      order.push(-n);
    });
    expect(order).toEqual([1, -1, 2, -2, 3, -3]);
  });
});
