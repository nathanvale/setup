import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { testFolder } from "./support/test-folder.ts";

const repoRoot = join(import.meta.dir, "..");
const dotfilesRoutePattern = /code\/dotfiles(?:\/|$|[^\w-])/g;
const setupRoutePattern = /(?:\$HOME|~)\/code\/setup\/([A-Za-z0-9._/-]+)/g;
const agentEngineeringRoutePattern =
  /(?:\$HOME|~)\/code\/agent-engineering\/[A-Za-z0-9._/-]+/g;

const pinnedAgentEngineeringRoutes: ReadonlySet<string> = new Set([
  "$HOME/code/agent-engineering/docs/agents/instruction-maintenance.md",
  "$HOME/code/agent-engineering/docs/agents/architecture-decisions.md",
  "$HOME/code/agent-engineering/docs/agents/determinism-and-steering.md",
  "$HOME/code/agent-engineering/docs/standards/CODING_STANDARDS.md",
  "$HOME/code/agent-engineering/docs/adr/0001-local-state-and-domain-storage-boundaries.md",
]);

const externalMarkdownCodeSpans: ReadonlySet<string> = new Set([
  "CLAUDE.md",
  "SKILL.md",
  "CONTEXT.md",
  "docs/agents/workflow-governance.md",
  "projects/engineering-workflow/cast.md",
  "projects/mac-mini-development-migration/research/linear-project-planning.md",
  "config/agents/plugins/monash/skills/monash-foundry/workers.md",
]);

interface MarkdownRenderCallbacks {
  readonly link?: (
    children: string,
    meta: { readonly href?: string },
  ) => string;
  readonly codespan?: (text: string) => string;
  readonly code?: (text: string) => string;
  readonly paragraph?: (children: string) => string;
  readonly listItem?: (children: string) => string;
}

type MarkdownRenderFn = (
  markdown: string,
  callbacks: MarkdownRenderCallbacks,
) => string;

interface ParsedMarkdown {
  readonly linkHrefs: readonly string[];
  readonly standaloneCodeSpans: readonly string[];
  readonly renderedNonCodeText: string;
}

interface RouteAuditResult {
  readonly dotfilesHits: readonly string[];
  readonly missingSetupRoutes: readonly string[];
  readonly brokenRelativeLinks: readonly string[];
  readonly unpinnedAgentEngineeringRoutes: readonly string[];
  readonly missingMarkdownCodeSpans: readonly string[];
}

function getMarkdownRenderer(): MarkdownRenderFn {
  const markdown: unknown = Reflect.get(Bun, "markdown");
  if (typeof markdown !== "object" || markdown === null) {
    throw new Error("Bun.markdown is unavailable in this Bun runtime");
  }
  const render: unknown = Reflect.get(markdown, "render");
  if (typeof render !== "function") {
    throw new Error("Bun.markdown.render is unavailable in this Bun runtime");
  }
  return (input: string, callbacks: MarkdownRenderCallbacks): string => {
    const output: unknown = Reflect.apply(render, markdown, [input, callbacks]);
    return typeof output === "string" ? output : "";
  };
}

const renderMarkdown = getMarkdownRenderer();

function parseMarkdownDocument(content: string): ParsedMarkdown {
  const linkHrefs: string[] = [];
  const allCodeSpans: string[] = [];
  const linkedCodeSpanIds = new Set<number>();

  const renderedNonCodeText = renderMarkdown(content, {
    link(children, meta) {
      if (typeof meta.href === "string") {
        linkHrefs.push(meta.href);
      }
      for (const match of children.matchAll(/\0CODE:(\d+)\0/g)) {
        linkedCodeSpanIds.add(Number(match[1]));
      }
      return `${children} ${typeof meta.href === "string" ? meta.href : ""}\n`;
    },
    codespan(text) {
      const id = allCodeSpans.length;
      allCodeSpans.push(text);
      return ` \0CODE:${String(id)}\0 `;
    },
    paragraph(children) {
      return `${children}\n`;
    },
    listItem(children) {
      return `${children}\n`;
    },
    code() {
      return "";
    },
  });

  const standaloneCodeSpans = allCodeSpans.filter(
    (_span, index) => !linkedCodeSpanIds.has(index),
  );

  const restoredText = renderedNonCodeText.replaceAll(
    /\0CODE:(\d+)\0/g,
    (_full, idText: string) => allCodeSpans[Number(idText)] ?? "",
  );

  return {
    linkHrefs,
    standaloneCodeSpans,
    renderedNonCodeText: restoredText,
  };
}

function lineNumberForToken(
  content: string,
  token: string,
  cursor: { offset: number },
): number {
  const foundAt = content.indexOf(token, cursor.offset);
  const effectiveIndex = foundAt >= 0 ? foundAt : content.indexOf(token);
  if (effectiveIndex < 0) return 1;
  cursor.offset = effectiveIndex + token.length;
  let line = 1;
  for (let index = 0; index < effectiveIndex; index += 1) {
    if (content.charCodeAt(index) === 10) line += 1;
  }
  return line;
}

function extractSetupRoutes(markdown: string): readonly string[] {
  const routes = new Set<string>();
  for (const match of markdown.matchAll(setupRoutePattern)) {
    const rel = match[1];
    if (rel !== undefined) {
      routes.add(rel.replace(/[.,;:)`]+$/, ""));
    }
  }
  return [...routes].sort();
}

function collectLineDotfilesHits(
  relPath: string,
  content: string,
  hits: string[],
): void {
  const lines = content.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    dotfilesRoutePattern.lastIndex = 0;
    if (dotfilesRoutePattern.test(line)) {
      hits.push(`${relPath}:${String(index + 1)}:${line.trim()}`);
    }
  }
}

function isInsideRoot(realRoot: string, candidatePath: string): boolean {
  if (!existsSync(candidatePath)) return false;
  const realCandidate = realpathSync(candidatePath);
  const rel = relative(realRoot, realCandidate);
  return rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\");
}

function collectBrokenRelativeLinks(
  realRoot: string,
  relPath: string,
  fullPath: string,
  content: string,
  linkHrefs: readonly string[],
  out: string[],
): void {
  const cursor = { offset: 0 };
  for (const href of linkHrefs) {
    const line = lineNumberForToken(content, href, cursor);
    if (href.startsWith("http://") || href.startsWith("https://")) continue;
    const targetPath = href.split("#")[0] ?? "";
    if (targetPath === "") continue;
    const resolved = resolve(dirname(fullPath), targetPath);
    if (!isInsideRoot(realRoot, resolved)) {
      out.push(`${relPath}:${String(line)}:${href}`);
    }
  }
}

function collectUnpinnedAgentEngineeringRoutes(
  relPath: string,
  content: string,
  renderedNonCodeText: string,
  out: string[],
): void {
  const cursor = { offset: 0 };
  for (const match of renderedNonCodeText.matchAll(
    agentEngineeringRoutePattern,
  )) {
    const rawRoute = match[0];
    const cleaned = rawRoute.replace(/[.,;:)`]+$/, "");
    const line = lineNumberForToken(content, cleaned, cursor);
    if (!pinnedAgentEngineeringRoutes.has(cleaned)) {
      out.push(
        `${relPath}:${String(line)}:${cleaned} (not in pinned agent-engineering list; CI has no agent-engineering checkout)`,
      );
    }
  }
}

function stripMarkdownAnchor(span: string): string {
  return (span.split("#")[0] ?? "").trim();
}

function isRelativeMarkdownSpan(target: string): boolean {
  if (!target.endsWith(".md")) return false;
  if (target.startsWith("$HOME/") || target.startsWith("~/")) return false;
  if (target.startsWith("/") || target.startsWith("http://")) return false;
  if (target.startsWith("https://")) return false;
  return !/\s/.test(target);
}

function collectMissingMarkdownCodeSpans(
  realRoot: string,
  relPath: string,
  fullPath: string,
  content: string,
  standaloneCodeSpans: readonly string[],
  out: string[],
): void {
  const cursor = { offset: 0 };
  for (const span of standaloneCodeSpans) {
    const target = stripMarkdownAnchor(span);
    if (!isRelativeMarkdownSpan(target)) continue;
    const line = lineNumberForToken(content, span, cursor);
    if (externalMarkdownCodeSpans.has(target)) continue;
    const siblingPath = resolve(dirname(fullPath), target);
    const rootPath = resolve(realRoot, target);
    if (
      !isInsideRoot(realRoot, siblingPath) &&
      !isInsideRoot(realRoot, rootPath)
    ) {
      out.push(`${relPath}:${String(line)}:${span}`);
    }
  }
}

function listAuditedPages(root: string, entryRelPath: string): string[] {
  const pages = [entryRelPath];
  const agentsDir = join(root, "docs", "agents");
  if (existsSync(agentsDir)) {
    for (const entry of readdirSync(agentsDir).sort()) {
      if (entry.endsWith(".md")) {
        pages.push(`docs/agents/${entry}`);
      }
    }
  }
  return pages;
}

function isInstructionPage(relPath: string, entryRelPath: string): boolean {
  return relPath === entryRelPath || relPath.startsWith("docs/agents/");
}

function auditInstructionRoutes(
  root: string,
  entryRelPath: string,
): RouteAuditResult {
  const realRoot = realpathSync(root);
  const queue: string[] = listAuditedPages(realRoot, entryRelPath);
  const visited = new Set<string>();
  const dotfilesHits: string[] = [];
  const missingSetupRoutes: string[] = [];
  const brokenRelativeLinks: string[] = [];
  const unpinnedAgentEngineeringRoutes: string[] = [];
  const missingMarkdownCodeSpans: string[] = [];

  while (queue.length > 0) {
    const relPath = queue.shift();
    if (relPath === undefined || visited.has(relPath)) continue;
    visited.add(relPath);

    const fullPath = join(realRoot, relPath);
    if (!existsSync(fullPath)) {
      missingSetupRoutes.push(relPath);
      continue;
    }

    const content = readFileSync(fullPath, "utf8");
    collectLineDotfilesHits(relPath, content, dotfilesHits);
    if (isInstructionPage(relPath, entryRelPath)) {
      const parsed = parseMarkdownDocument(content);
      collectBrokenRelativeLinks(
        realRoot,
        relPath,
        fullPath,
        content,
        parsed.linkHrefs,
        brokenRelativeLinks,
      );
      collectUnpinnedAgentEngineeringRoutes(
        relPath,
        content,
        parsed.renderedNonCodeText,
        unpinnedAgentEngineeringRoutes,
      );
      collectMissingMarkdownCodeSpans(
        realRoot,
        relPath,
        fullPath,
        content,
        parsed.standaloneCodeSpans,
        missingMarkdownCodeSpans,
      );
    }

    for (const routedRel of extractSetupRoutes(content)) {
      if (!visited.has(routedRel)) queue.push(routedRel);
    }
  }

  return {
    dotfilesHits: dotfilesHits.sort(),
    missingSetupRoutes: missingSetupRoutes.sort(),
    brokenRelativeLinks: brokenRelativeLinks.sort(),
    unpinnedAgentEngineeringRoutes: unpinnedAgentEngineeringRoutes.sort(),
    missingMarkdownCodeSpans: missingMarkdownCodeSpans.sort(),
  };
}

describe("global instruction routes", () => {
  test("pointer/global.md and every docs/agents page resolve all relative links, pin agent-engineering routes because CI has no agent-engineering checkout, and contain no dotfiles routes or dead markdown code spans", () => {
    const result = auditInstructionRoutes(repoRoot, "pointer/global.md");
    expect(result).toEqual({
      dotfilesHits: [],
      missingSetupRoutes: [],
      brokenRelativeLinks: [],
      unpinnedAgentEngineeringRoutes: [],
      missingMarkdownCodeSpans: [],
    });
  });

  test("fails when a code/dotfiles route is planted in global.md or in a routed page", () => {
    const fixture = testFolder("global-routes-planted-");
    try {
      mkdirSync(join(fixture, "pointer"), { recursive: true });
      mkdirSync(join(fixture, "docs", "agents"), { recursive: true });
      writeFileSync(
        join(fixture, "pointer", "global.md"),
        [
          "# Personal Agent Instructions",
          "- Read `$HOME/code/setup/docs/agents/sample.md`.",
          "- Planted `$HOME/code/dotfiles/docs/agents/old.md`.",
        ].join("\n"),
      );
      writeFileSync(
        join(fixture, "docs", "agents", "sample.md"),
        "Planted `$HOME/code/dotfiles/CODING_STANDARDS.md`.\n",
      );

      const result = auditInstructionRoutes(fixture, "pointer/global.md");
      expect(result.missingSetupRoutes).toEqual([]);
      expect(result.dotfilesHits).toEqual([
        "docs/agents/sample.md:1:Planted `$HOME/code/dotfiles/CODING_STANDARDS.md`.",
        "pointer/global.md:3:- Planted `$HOME/code/dotfiles/docs/agents/old.md`.",
      ]);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  test("fails on broken relative links, unpinned agent-engineering routes, and missing markdown code spans across the class of inputs", () => {
    const cases: readonly {
      readonly name: string;
      readonly globalMd: string;
      readonly agentPage: string;
      readonly expectedBrokenLinks: readonly string[];
      readonly expectedUnpinned: readonly string[];
      readonly expectedMissingSpans: readonly string[];
    }[] = [
      {
        name: "valid relative links with anchors, http links, fenced code blocks, linked code spans, and pinned agent-engineering routes pass",
        globalMd: [
          "# Global",
          "- Read `$HOME/code/agent-engineering/docs/agents/instruction-maintenance.md`.",
          "- Read `$HOME/code/agent-engineering/docs/standards/CODING_STANDARDS.md`.",
          "- See [sample](../docs/agents/sample.md#section).",
          "- See [upstream](https://example.com/missing.md).",
          "- See [`upstream.md`](https://example.com/upstream.md).",
          "```md",
          "[fenced](missing-in-fence.md)",
          "`missing-in-fence.md`",
          "`$HOME/code/agent-engineering/docs/not-real.md`",
          "```",
        ].join("\n"),
        agentPage: [
          "# Sample",
          "- Self [anchor](#section).",
          "- Sibling [existing](sibling.md#top).",
          "- Existing span `sibling.md#top`.",
        ].join("\n"),
        expectedBrokenLinks: [],
        expectedUnpinned: [],
        expectedMissingSpans: [],
      },
      {
        name: "broken relative link with anchor fails with file, line, and href",
        globalMd: "# Global\n",
        agentPage: "# Sample\nSee [missing](nowhere.md#heading).\n",
        expectedBrokenLinks: ["docs/agents/sample.md:2:nowhere.md#heading"],
        expectedUnpinned: [],
        expectedMissingSpans: [],
      },
      {
        name: "unpinned agent-engineering route fails with file, line, and route",
        globalMd:
          "# Global\nRead `$HOME/code/agent-engineering/docs/old-path.md`.\n",
        agentPage: "# Sample\n",
        expectedBrokenLinks: [],
        expectedUnpinned: [
          "pointer/global.md:2:$HOME/code/agent-engineering/docs/old-path.md (not in pinned agent-engineering list; CI has no agent-engineering checkout)",
        ],
        expectedMissingSpans: [],
      },
      {
        name: "standalone code span naming a missing markdown page fails",
        globalMd: "# Global\n",
        agentPage: "# Sample\n| Row | Page (`missing-sibling.md#section`) |\n",
        expectedBrokenLinks: [],
        expectedUnpinned: [],
        expectedMissingSpans: [
          "docs/agents/sample.md:2:missing-sibling.md#section",
        ],
      },
    ];

    for (const testCase of cases) {
      const fixture = testFolder("global-routes-class-");
      try {
        mkdirSync(join(fixture, "pointer"), { recursive: true });
        mkdirSync(join(fixture, "docs", "agents"), { recursive: true });
        writeFileSync(join(fixture, "pointer", "global.md"), testCase.globalMd);
        writeFileSync(
          join(fixture, "docs", "agents", "sample.md"),
          testCase.agentPage,
        );
        writeFileSync(
          join(fixture, "docs", "agents", "sibling.md"),
          "# Sibling\n",
        );

        const result = auditInstructionRoutes(fixture, "pointer/global.md");
        expect(result.brokenRelativeLinks, testCase.name).toEqual(
          testCase.expectedBrokenLinks,
        );
        expect(result.unpinnedAgentEngineeringRoutes, testCase.name).toEqual(
          testCase.expectedUnpinned,
        );
        expect(result.missingMarkdownCodeSpans, testCase.name).toEqual(
          testCase.expectedMissingSpans,
        );
      } finally {
        rmSync(fixture, { recursive: true, force: true });
      }
    }
  });
});
