#!/usr/bin/env node
import { constants, realpathSync } from "node:fs";
import { lstat, open, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { MAX_GRAPH_SIZE, exceedsGraphSize } from "../src/mermaid.js";
import { collapseDirs } from "../src/graph.js";
import { globProblem } from "../src/security.js";
import { injectGraph, writeFileAtomic } from "../src/readme.js";
import {
  MAX_DOC_BYTES,
  changedMarkdownFiles,
  generateMermaid,
  getAffected,
  getDependencies,
  getDependents,
  inducedSubgraph,
  loadGraph,
  renderMermaid,
  resolveDocPath,
  safeHref,
  subgraph,
  terminalSafe,
  toPosix,
  validate,
  WARNING_KINDS,
  type Graph,
  type RenderOptions,
  type WarningKind,
} from "../src/index.js";

const DOC_COMMANDS = new Set(["deps", "dependents", "affected"]);
const KNOWN_COMMANDS = new Set([...DOC_COMMANDS, "graph", "validate", "readme"]);

/** Quote `arg` for a POSIX shell when it has anything but plain path characters. */
export const shellArg = (arg: string) =>
  /^[\w./@:+=-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`;

/** `- [Title](path)` lines for `--md` output. */
export function mdLines(
  graph: Graph,
  paths: readonly string[],
  display: (rel: string) => string,
  baseUrl?: string
): string[] {
  const labelOf = new Map(graph.nodes.map((n) => [n.path, n.label]));
  return paths.map((rel) => {
    const label = terminalSafe(labelOf.get(rel) ?? rel)
      .replace(/[[\]]/g, "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
    const href = safeHref(display(rel), baseUrl);
    if (href === null) return `- ${label}`;
    // Angle-wrapped destinations are the CommonMark escape for parens in
    // filenames — encodeURIComponent leaves `()` alone.
    const dest = /[()]/.test(href) ? `<${href}>` : href;
    return `- [${label}](${dest})`;
  });
}

/**
 * Graph of `root` plus the changed docs that exist in it as seeds. Deleted
 * docs are kept as stub nodes (unless excluded) so edges pointing at them
 * survive and their dependents show up as affected.
 */
async function seedGraph(
  root: string,
  changed: Awaited<ReturnType<typeof changedMarkdownFiles>>,
  exclude: string[] = []
): Promise<{ graph: Graph; seeds: string[] }> {
  const graph = await loadGraph(root, { extraPaths: changed.deleted, exclude });
  const known = new Set(graph.nodes.map((n) => n.path));
  const seeds = [...changed.added, ...changed.modified, ...changed.deleted].filter((s) =>
    known.has(s)
  );
  return { graph, seeds };
}

/** Print a Mermaid diagram, refusing (exit 1) one too large to render unless allowLarge is set. */
function emitGraph(input: Graph, renderOpts: RenderOptions, collapse: string[] = []): number {
  const keep = [
    ...(renderOpts.highlight ?? []),
    ...(renderOpts.added ?? []),
    ...(renderOpts.deleted ?? []),
  ];
  const unmatched: string[] = [];
  const graph = collapseDirs(input, collapse, keep, unmatched);
  for (const g of unmatched) {
    process.stderr.write(
      `Note: --collapse '${terminalSafe(g)}' matched no directory (globs are relative to --root, e.g. 'systems/mobile/modules').\n`
    );
  }
  if (!renderOpts.allowLarge && exceedsGraphSize(graph)) {
    process.stderr.write(
      `Error: graph has ${graph.nodes.length} nodes and ${graph.edges.length} edges, over the ${MAX_GRAPH_SIZE} node/edge limit (GitHub will not render it). Drop the --graph flag for the full list, fold folders with --collapse <dir-glob>, drop files with --exclude <glob>, or pass --allow-large to render anyway.\n`
    );
    return 1;
  }
  process.stdout.write(renderMermaid(graph, renderOpts) + "\n");
  return 0;
}

/** Print the affected set as a Mermaid subgraph, markdown list, or sorted path list. */
function emitAffected(
  graph: Graph,
  affected: string[],
  useGraph: boolean,
  renderOpts: RenderOptions,
  display: (rel: string) => string,
  md: boolean,
  collapse: string[],
  omitted = 0,
  depth = 0
): number {
  if (useGraph) {
    if (omitted > 0) {
      process.stderr.write(
        `Note: ${omitted} more affected ${omitted === 1 ? "doc" : "docs"} beyond depth ${depth} (drop --graph for the full list).\n`
      );
    }
    return emitGraph(inducedSubgraph(graph, affected), renderOpts, collapse);
  }
  process.stderr.write("Potentially affected documents:\n");
  const lines = md
    ? mdLines(graph, affected, display, renderOpts.baseUrl)
    : affected.map((p) => terminalSafe(display(p)));
  process.stdout.write(lines.join("\n") + "\n");
  return 0;
}

const USAGE = `okph - generate a Mermaid graph of a markdown knowledge base

Usage:
  okph graph <path> [--base-url <url>] [--collapse <glob>...] [--allow-large]
  okph deps <file> [--root <dir>] [--graph [--collapse <glob>...] [--allow-large]] [--md] [--exclude <glob>...]
  okph dependents <file> [--root <dir>] [--graph [--collapse <glob>...] [--allow-large]] [--md] [--exclude <glob>...]
  okph affected <file> [--root <dir>] [--graph [--depth <n>] [--collapse <glob>...] [--allow-large]] [--md] [--exclude <glob>...]
  okph affected --git <base> [--root <dir>] [--graph [--depth <n>] [--collapse <glob>...] [--allow-large]] [--md] [--exclude <glob>...]
  okph validate [path] [--git <base>] [--strict] [--ignore <kind>...]
  okph readme <file.md> [--root <dir>] [--base-url <url>] [--collapse <glob>...] [--allow-large] [--write | --check]

Options:
  --base-url <url>  Emit absolute links joined onto <url> (graph clicks and
                    --md links). Omit for relative links.
  --allow-large     Bypass the 500 node/edge limit and render anyway.
  --root <dir>      Scan <dir> instead of the current directory, so files
                    outside it (a repo README, CONTRIBUTING, .github/) are
                    not part of the graph. <file> is still written relative
                    to where you are, and results are printed that way too.
  --graph           Render deps/dependents/affected as a Mermaid subgraph instead of a list.
  --md              Print deps/dependents/affected as a markdown link list (\`- [Title](path)\`).
  --exclude <glob>  Drop matching files from the graph (repeatable, matched
                    against root-relative, /-separated paths).
                    E.g. '**/{index,log}.md'.
  --collapse <glob> Draw each matching directory as one dashed node
                    (\`dir/ (N docs)\`) instead of every file in it, so a big
                    folder fits the size limit. Repeatable; matched against
                    root-relative directory paths, e.g. 'systems/mobile/modules'.
                    deps/dependents/affected: needs --graph; the queried or
                    changed files stay visible; lists and --md are unaffected.
                    graph/readme: a glob matching no directory is an error.
  --depth <n>       affected --graph: draw only documents within <n> links of
                    the changed or queried files (1 = direct dependents). A
                    stderr note says how many were left out; lists and --md
                    always name every affected file.
  --include-nav     Count index.md/log.md links as dependencies in dependents
                    and affected. Off by default (OKF §3.1); deps always
                    lists every link.
  --git <base>      Seed affected from markdown files changed or deleted
                    since <base> (commits, working tree, and untracked files).
                    <base> may be any revision or range, e.g. HEAD~1, main..HEAD.
                    With validate: the whole bundle is still scanned and every
                    error is reported, but warnings are limited to changed
                    docs and their dependents (orphans, index and version
                    warnings are always kept). Not a substitute for a full run.
  --strict          validate: exit non-zero on warnings too (CI gate).
  --ignore <kind>   validate: suppress a warning kind (repeatable). Ignored
                    findings are not printed or counted. Errors can't be ignored.
                    E.g. --ignore prefer-absolute-links.
                    Kinds: ${WARNING_KINDS.join(", ")}.
  --write           readme: rewrite <file.md> in place. Without it, the updated
                    file is printed to stdout and nothing on disk changes.
  --check           readme: exit non-zero if the generated block is stale (CI gate).
                    The block sits between <!-- okph:start --> and <!-- okph:end -->
                    marker lines; <file.md>'s directory is scanned unless --root is given.
  -h, --help        Show this help.
`;

/**
 * Handle one CLI invocation, writing results or usage errors to standard streams.
 * Returns `0` on success and `1` for invalid commands, targets, or documents.
 * Argument-parsing, filesystem, and graph-rendering errors propagate to the caller.
 */
export async function run(argv: string[], cwd: string = process.cwd()): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      "base-url": { type: "string" },
      "allow-large": { type: "boolean" },
      git: { type: "string" },
      graph: { type: "boolean" },
      "include-nav": { type: "boolean" },
      md: { type: "boolean" },
      exclude: { type: "string", multiple: true },
      collapse: { type: "string", multiple: true },
      depth: { type: "string" },
      ignore: { type: "string", multiple: true },
      root: { type: "string" },
      strict: { type: "boolean" },
      write: { type: "boolean" },
      check: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (values.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  const [command, target] = positionals;
  const isDocCommand = DOC_COMMANDS.has(command ?? "");

  if (!KNOWN_COMMANDS.has(command ?? "")) {
    process.stderr.write(
      `Unknown or missing command: ${command === undefined ? "(none)" : terminalSafe(command)}\n\n${USAGE}`
    );
    return 1;
  }
  if (values["include-nav"] && !isDocCommand) {
    process.stderr.write(
      `Error: --include-nav is only supported by the deps, dependents, and affected commands.\n\n${USAGE}`
    );
    return 1;
  }
  if (values.md && !isDocCommand) {
    process.stderr.write(
      `Error: --md is only supported by the deps, dependents, and affected commands.\n\n${USAGE}`
    );
    return 1;
  }
  if (values.exclude !== undefined && !isDocCommand) {
    process.stderr.write(
      `Error: --exclude is only supported by the deps, dependents, and affected commands.\n\n${USAGE}`
    );
    return 1;
  }
  const exclude = values.exclude ?? [];
  const collapsesWholeBundle = command === "graph" || command === "readme";
  if (values.collapse !== undefined && !isDocCommand && !collapsesWholeBundle) {
    process.stderr.write(
      `Error: --collapse is only supported by the graph, readme, deps, dependents, and affected commands.\n\n${USAGE}`
    );
    return 1;
  }
  if (values.collapse !== undefined && isDocCommand && !values.graph) {
    process.stderr.write(
      `Error: --collapse needs --graph; lists and --md always name every file.\n\n${USAGE}`
    );
    return 1;
  }
  if (values.depth !== undefined && command !== "affected") {
    process.stderr.write(
      `Error: --depth is only supported by the affected command.\n\n${USAGE}`
    );
    return 1;
  }
  const depth = values.depth === undefined ? undefined : Number(values.depth);
  if (depth !== undefined && !(/^\d+$/.test(values.depth!) && Number.isSafeInteger(depth) && depth >= 1)) {
    process.stderr.write(`Error: --depth must be a whole number of 1 or more.\n\n${USAGE}`);
    return 1;
  }
  if (depth !== undefined && !values.graph) {
    process.stderr.write(
      `Error: --depth needs --graph; lists and --md always name every affected file.\n\n${USAGE}`
    );
    return 1;
  }
  if (values["allow-large"] && isDocCommand && !values.graph) {
    process.stderr.write(
      `Error: --allow-large needs --graph on the deps, dependents, and affected commands.\n\n${USAGE}`
    );
    return 1;
  }
  const collapse = values.collapse ?? [];
  // Glob matching backtracks and can hang on pathological patterns.
  for (const [flag, globs] of [["--exclude", exclude], ["--collapse", collapse]] as const) {
    for (const g of globs) {
      const problem = globProblem(g);
      if (problem) {
        process.stderr.write(`Error: ${flag} glob ${problem}.\n\n${USAGE}`);
        return 1;
      }
    }
  }
  const ignore = values.ignore ?? [];
  if (ignore.length > 0 && command !== "validate") {
    process.stderr.write(`Error: --ignore is only supported by the validate command.\n\n${USAGE}`);
    return 1;
  }
  const badKind = ignore.find((k) => !(WARNING_KINDS as readonly string[]).includes(k));
  if (badKind !== undefined) {
    const shown = badKind.length > 64 ? `${badKind.slice(0, 64)}…` : badKind;
    process.stderr.write(
      `Error: --ignore: '${terminalSafe(shown)}' is not an ignorable warning kind (errors can't be ignored). Use one of: ${WARNING_KINDS.join(", ")}.\n`
    );
    return 1;
  }
  if (values.root !== undefined && !isDocCommand && command !== "readme") {
    process.stderr.write(
      `Error: --root is only supported by the deps, dependents, and affected commands. Pass the directory to graph instead.\n\n${USAGE}`
    );
    return 1;
  }
  for (const flag of ["write", "check"] as const) {
    if (values[flag] && command !== "readme") {
      process.stderr.write(`Error: --${flag} is only supported by the readme command.\n\n${USAGE}`);
      return 1;
    }
  }
  if (values.write && values.check) {
    process.stderr.write(`Error: --write and --check cannot be combined.\n\n${USAGE}`);
    return 1;
  }
  const gitMode = command === "affected" && values.git !== undefined;
  if (values.git !== undefined && !gitMode && command !== "validate") {
    process.stderr.write(
      `Error: --git is only supported by the affected and validate commands.\n\n${USAGE}`
    );
    return 1;
  }
  if (gitMode && target) {
    process.stderr.write(`Error: affected accepts either <file> or --git, not both.\n\n${USAGE}`);
    return 1;
  }

  if (isDocCommand) {
    const root = values.root === undefined ? cwd : path.resolve(cwd, values.root);
    if (values.root !== undefined) {
      const problem = await rootError(root, values.root);
      if (problem) {
        process.stderr.write(problem);
        return 1;
      }
    }
    const baseUrl = values["base-url"];
    const renderOpts: RenderOptions = {
      ...(baseUrl && { baseUrl }),
      ...(values["allow-large"] && { allowLarge: true }),
    };
    const walkOpts = { includeNav: values["include-nav"] === true };
    const walk = (graph: Graph, seeds: string[]) => {
      const all = getAffected(graph, seeds, walkOpts);
      if (depth === undefined) return { shown: all, omitted: 0 };
      const shown = getAffected(graph, seeds, { ...walkOpts, depth });
      return { shown, omitted: all.length - shown.length };
    };
    // Paths are root-relative inside the graph, but echoed back the way the
    // user types them: relative to the directory they are standing in.
    const display = (rel: string) => toPosix(path.relative(cwd, path.join(root, rel)));

    if (command === "affected" && values.git !== undefined) {
      const changed = await changedMarkdownFiles(values.git, root);
      const { added, modified, deleted } = changed;
      const { graph, seeds } = await seedGraph(root, changed, exclude);
      if (deleted.length > 0) {
        process.stderr.write(
          `Deleted since ${terminalSafe(values.git)}: ${deleted.map((p) => terminalSafe(display(p))).join(", ")}\n`
        );
      }
      if (seeds.length === 0) {
        process.stderr.write(
          `No markdown files changed since ${terminalSafe(values.git)} (or all were excluded).\n`
        );
        return 0;
      }
      const { shown, omitted } = walk(graph, seeds);
      return emitAffected(
        graph,
        shown,
        values.graph === true,
        { ...renderOpts, highlight: modified, added, deleted },
        display,
        values.md === true,
        collapse,
        omitted,
        depth
      );
    }

    if (!target) {
      process.stderr.write(`Missing <path>.\n\n${USAGE}`);
      return 1;
    }
    const rel = resolveDocPath(root, target, cwd);
    if (!rel || !rel.toLowerCase().endsWith(".md")) {
      const scope = values.root === undefined ? "the working directory" : terminalSafe(values.root);
      process.stderr.write(
        `Error: ${terminalSafe(target)} is not a markdown file inside ${scope}.\n`
      );
      return 1;
    }
    const graph = await loadGraph(root, { exclude });
    if (!graph.nodes.some((n) => n.path === rel)) {
      process.stderr.write(`Error: not a known document: ${terminalSafe(display(rel))}\n`);
      return 1;
    }

    if (command === "affected") {
      const { shown, omitted } = walk(graph, [rel]);
      return emitAffected(
        graph,
        shown,
        values.graph === true,
        { ...renderOpts, highlight: [rel] },
        display,
        values.md === true,
        collapse,
        omitted,
        depth
      );
    }

    if (values.graph) {
      return emitGraph(
        subgraph(graph, rel, command === "deps" ? "deps" : "dependents", walkOpts),
        { ...renderOpts, highlight: [rel] },
        collapse
      );
    }
    const result =
      command === "deps" ? getDependencies(graph, rel) : getDependents(graph, rel, walkOpts);
    if (result.length > 0) {
      const lines = values.md === true
        ? mdLines(graph, result, display, renderOpts.baseUrl)
        : result.map((p) => terminalSafe(display(p)));
      process.stdout.write(lines.join("\n") + "\n");
    }
    return 0;
  }

  if (command === "validate") {
    const root = path.resolve(cwd, target ?? ".");
    const problem = await rootError(root, target ?? ".", "path");
    if (problem) {
      process.stderr.write(problem);
      return 1;
    }
    let scope: string[] | undefined;
    if (values.git !== undefined) {
      const changed = await changedMarkdownFiles(values.git, root);
      try {
        const { graph, seeds } = await seedGraph(root, changed);
        // includeNav: a broken link in index.md/log.md is still a finding.
        scope = seeds.length > 0 ? getAffected(graph, seeds, { includeNav: true }) : [];
      } catch (err) {
        process.stderr.write(
          `Could not scope to changed docs (${terminalSafe(messageOf(err))}); validating the whole bundle.\n`
        );
      }
    }
    const { diagnostics, version, errorCount, warningCount, docCount, scopedCount } =
      await validate(root, { ignore: ignore as WarningKind[], ...(scope && { scope }) });
    for (const d of diagnostics) {
      const where = d.target === undefined ? d.path : `${d.path} -> ${d.target}`;
      process.stdout.write(`${terminalSafe(where)}  [${d.level}] ${d.kind}: ${d.message}\n`);
    }
    if (scopedCount !== undefined) {
      process.stderr.write(
        `Scoped to ${scopedCount} of ${docCount} docs (warnings only; errors cover the whole bundle).\n`
      );
    }
    if (diagnostics.length === 0) {
      process.stderr.write(`OKF ${version}: no problems found.\n`);
    } else {
      process.stderr.write(
        `OKF ${version}: ${errorCount} error(s), ${warningCount} warning(s).\n`
      );
    }
    if (errorCount > 0) return 1;
    return values.strict === true && warningCount > 0 ? 1 : 0;
  }

  if (!target) {
    process.stderr.write(`Missing <path>.\n\n${USAGE}`);
    return 1;
  }
  const options: { baseUrl?: string; allowLarge?: boolean; collapse?: string[] } = {};
  if (collapse.length > 0) options.collapse = collapse;
  if (values["base-url"]) options.baseUrl = values["base-url"];
  if (values["allow-large"]) options.allowLarge = true;

  if (command === "readme") {
    const file = path.resolve(cwd, target);
    const shown = terminalSafe(target);
    if (!file.toLowerCase().endsWith(".md")) {
      process.stderr.write(`Error: ${shown} is not a markdown file.\n`);
      return 1;
    }
    let info;
    try {
      info = await lstat(file);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      process.stderr.write(
        code === "ENOENT"
          ? `Error: ${shown} does not exist.\n`
          : `Error: cannot read ${shown}: ${code ?? "unknown error"}\n`
      );
      return 1;
    }
    if (!info.isFile()) {
      process.stderr.write(`Error: ${shown} must be a regular file (a symlink is not followed).\n`);
      return 1;
    }
    if (info.size > MAX_DOC_BYTES) {
      process.stderr.write(`Error: ${shown} exceeds the ${MAX_DOC_BYTES} byte limit.\n`);
      return 1;
    }
    const root = values.root === undefined ? path.dirname(file) : path.resolve(cwd, values.root);
    if (values.root !== undefined) {
      const problem = await rootError(root, values.root);
      if (problem) {
        process.stderr.write(problem);
        return 1;
      }
    }
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    let content: string;
    try {
      info = await handle.stat();
      if (!info.isFile()) {
        process.stderr.write(`Error: ${shown} must be a regular file (a symlink is not followed).\n`);
        return 1;
      }
      if (info.size > MAX_DOC_BYTES) {
        process.stderr.write(`Error: ${shown} exceeds the ${MAX_DOC_BYTES} byte limit.\n`);
        return 1;
      }
      content = await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
    const updated = injectGraph(content, await generateMermaid(root, options));
    if (values.check) {
      if (updated === content) {
        process.stderr.write(`${shown} is up to date.\n`);
        return 0;
      }
      const flags = [
        ...(values.root === undefined ? [] : ["--root", values.root]),
        ...(options.baseUrl === undefined ? [] : ["--base-url", options.baseUrl]),
        ...collapse.flatMap((g) => ["--collapse", g]),
        ...(options.allowLarge ? ["--allow-large"] : []),
      ];
      const command = ["okph", "readme", target, ...flags, "--write"].map(shellArg).join(" ");
      process.stderr.write(`${shown} is stale. Run: ${terminalSafe(command)}\n`);
      return 1;
    }
    if (!values.write) {
      process.stdout.write(updated);
      return 0;
    }
    if (updated === content) {
      process.stderr.write(`${shown} is already up to date.\n`);
      return 0;
    }
    await writeFileAtomic(file, updated, info.mode & 0o777);
    process.stderr.write(`Updated ${shown}.\n`);
    return 0;
  }
  const mermaid = await generateMermaid(path.resolve(cwd, target), options);

  process.stdout.write(mermaid + "\n");
  return 0;
}

/**
 * Check a user-supplied directory, returning an error line or `null`.
 * A missing path and an unreadable one are reported differently, so a
 * permissions or I/O failure is not mistaken for a typo.
 */
async function rootError(
  resolved: string,
  asTyped: string,
  label: string = "--root"
): Promise<string | null> {
  const shown = terminalSafe(asTyped);
  try {
    if ((await stat(resolved)).isDirectory()) return null;
    return `Error: ${label} is not a directory: ${shown}\n`;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return `Error: ${label} does not exist: ${shown}\n`;
    return `Error: cannot read ${label} ${shown}: ${code ?? "unknown error"}\n`;
  }
}

/**
 * The stderr line for an error that escaped `run`. Messages can carry hostile
 * paths (fs errors) or git's echo of a CLI argument, so they are sanitized.
 */
export function errorLine(err: unknown): string {
  return `Error: ${terminalSafe(messageOf(err))}\n`;
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** True when `entry` (process.argv[1]) is the module at `moduleUrl`, i.e. it is the entrypoint, not an import. */
export function isMain(entry: string | undefined, moduleUrl: string): boolean {
  if (!entry) return false;
  try {
    return realpathSync(entry) === fileURLToPath(moduleUrl);
  } catch {
    return false;
  }
}

/** Run the CLI and turn its result or error into the process exit code and stderr. */
export async function main(argv: string[]): Promise<void> {
  try {
    process.exitCode = await run(argv);
  } catch (err) {
    process.stderr.write(errorLine(err));
    process.exitCode = 1;
  }
}

/* v8 ignore start -- @preserve: entrypoint guard; exercised by the subprocess tests, which v8 coverage cannot see */
if (isMain(process.argv[1], import.meta.url)) void main(process.argv.slice(2));
/* v8 ignore stop -- @preserve */
