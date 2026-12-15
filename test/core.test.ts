import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { DEFAULT_IGNORE } from "../src/lib/defaults";
import { scoreToken, wordStarts } from "../src/lib/fuzzy";
import { finderOpenArgs } from "../src/lib/finder";
import {
  buildIndex,
  escapeGitignore,
  findBinary,
  loadIndex,
  removeFromIndex,
  saveIndex,
  toEntry,
} from "../src/lib/indexer";
import { searchFolders } from "../src/lib/search";
import { emptyUsage, parseKeywords, recordPick } from "../src/lib/store";
import { IndexMeta, SearchContext } from "../src/lib/types";

describe("fuzzy", () => {
  test("word starts cover separators, camelCase and digits", () => {
    assert.deepEqual([...wordStarts("ShopApiService")], [0, 4, 7]);
    assert.deepEqual([...wordStarts("acme-gate")], [0, 5]);
    assert.deepEqual([...wordStarts("env26")], [0, 3]);
  });

  test("exact > prefix > word-start substring > substring > subsequence", () => {
    const s = (t: string, target: string) => scoreToken(t, target.toLowerCase(), target);
    const exact = s("gate", "gate");
    const prefix = s("gate", "gateway");
    const wordStart = s("gate", "acme-gate");
    const inner = s("ate", "acme-gate");
    const subseq = s("acg", "acme-gate");
    assert.ok(exact > prefix && prefix > wordStart && wordStart > inner && inner > subseq && subseq > 0);
    assert.equal(s("xyz", "acme-gate"), -1);
  });

  test("preferring a later word start never loses a valid match", () => {
    assert.ok(scoreToken("wkt", "webkit-kit", "webkit-kit") > 0);
  });

  test("camelCase initials match", () => {
    assert.ok(scoreToken("sas", "shopapiservice", "ShopApiService") > 0);
  });
});

function makeTree() {
  const root = mkdtempSync(join(tmpdir(), "folder-jump-"));
  const dirs = [
    ".ssh",
    ".config/raycast-scripts",
    "dev/acme-gate/src",
    "dev/acme-gate/node_modules/pkg",
    "dev/app/dist/assets",
    "dev/app/private/secret",
    "dev/日本語/資料",
    "Library/Caches",
  ];
  for (const d of dirs) mkdirSync(join(root, d), { recursive: true });
  mkdirSync(join(root, "dev/acme-gate/.git"), { recursive: true });
  writeFileSync(
    join(root, "dev/acme-gate/README.md"),
    "# Acme Gate\n\nSelf-hosted access gateway and bastion platform.\n",
  );
  writeFileSync(
    join(root, "dev/app/package.json"),
    JSON.stringify({ name: "app", description: "請求書の管理画面", keywords: ["invoice"] }),
  );
  writeFileSync(join(root, "dev/app/.fdignore"), "private/\n");
  const ignoreFile = join(root, "ignore");
  writeFileSync(ignoreFile, DEFAULT_IGNORE);
  return { root, ignoreFile };
}

describe("indexer", () => {
  const { root, ignoreFile } = makeTree();
  const base = {
    roots: [root],
    maxDepth: 8,
    includeHidden: true,
    respectGitignore: false,
    useZoxide: false,
    ignoreFile,
    excluded: [] as string[],
  };

  for (const forceNode of [true, false]) {
    const label = forceNode ? "node scanner" : "fd scanner";
    test(`${label}: hidden folders in, ignored folders out`, { skip: !forceNode && !findBinary("fd") }, async () => {
      const built = await buildIndex({ ...base, forceNode });
      const rel = built.paths.map((p) => p.slice(root.length + 1));
      for (const want of [
        ".ssh",
        ".config",
        ".config/raycast-scripts",
        "dev/acme-gate",
        "dev/acme-gate/src",
        "dev/日本語/資料",
      ]) {
        assert.ok(rel.includes(want), `${label} should index ${want}`);
      }
      for (const unwanted of [
        "dev/acme-gate/node_modules",
        "dev/app/dist",
        "dev/app/private",
        "dev/acme-gate/.git",
        "Library",
      ]) {
        assert.ok(!rel.some((r) => r === unwanted || r.startsWith(unwanted + "/")), `${label} should skip ${unwanted}`);
      }
      const gate = built.paths.indexOf(join(root, "dev/acme-gate"));
      assert.ok(built.projectFlags[gate]);
      assert.match(built.meta.projects[join(root, "dev/acme-gate")].README, /bastion/);
      assert.match(built.meta.projects[join(root, "dev/app")]["package.json"], /請求書/);
    });
  }

  test("fd and node scanners agree", { skip: !findBinary("fd") }, async () => {
    const a = await buildIndex({ ...base, forceNode: true });
    const b = await buildIndex({ ...base, forceNode: false });
    assert.deepEqual(a.paths, b.paths);
  });

  test("hidden folders can be turned off", async () => {
    const built = await buildIndex({ ...base, includeHidden: false, forceNode: true });
    assert.ok(!built.paths.some((p) => p.includes("/.")));
  });

  for (const forceNode of [true, false]) {
    const label = forceNode ? "node scanner" : "fd scanner";
    test(
      `${label}: a deeper "!rule" re-includes what an outer rule excluded`,
      { skip: !forceNode && !findBinary("fd") },
      async () => {
        const r = mkdtempSync(join(tmpdir(), "folder-jump-neg-"));
        mkdirSync(join(r, "a/cache/x"), { recursive: true });
        mkdirSync(join(r, "b/cache"), { recursive: true });
        writeFileSync(join(r, ".ignore"), "cache/\n");
        writeFileSync(join(r, "a/.ignore"), "!cache/\n");
        const ig = join(r, "global-ignore");
        writeFileSync(ig, "");
        const built = await buildIndex({ ...base, roots: [r], ignoreFile: ig, forceNode });
        const rel = built.paths.map((p) => p.slice(r.length + 1));
        assert.ok(rel.includes("a/cache"), `${label} should keep a/cache`);
        assert.ok(!rel.includes("b/cache"), `${label} should skip b/cache`);
      },
    );
  }

  for (const forceNode of [true, false]) {
    const label = forceNode ? "node scanner" : "fd scanner";
    test(
      `${label}: excluded folders are skipped and only affect their own root`,
      { skip: !forceNode && !findBinary("fd") },
      async () => {
        const r1 = mkdtempSync(join(tmpdir(), "folder-jump-r1-"));
        const r2 = mkdtempSync(join(tmpdir(), "folder-jump-r2-"));
        for (const r of [r1, r2]) mkdirSync(join(r, "work/inner"), { recursive: true });
        const built = await buildIndex({ ...base, roots: [r1, r2], excluded: [join(r1, "work")], forceNode });
        assert.ok(!built.paths.some((p) => p.startsWith(join(r1, "work"))));
        assert.ok(built.paths.includes(join(r2, "work")) && built.paths.includes(join(r2, "work/inner")));
      },
    );
  }

  test("escapeGitignore escapes glob characters", () => {
    assert.equal(escapeGitignore("Projects/app[1]"), "Projects/app\\[1\\]");
    assert.equal(escapeGitignore("a*b/q?"), "a\\*b/q\\?");
  });

  for (const forceNode of [true, false]) {
    const label = forceNode ? "node scanner" : "fd scanner";
    test(`${label}: excluding "app[1]" does not hide "app1"`, { skip: !forceNode && !findBinary("fd") }, async () => {
      const r = mkdtempSync(join(tmpdir(), "folder-jump-glob-"));
      for (const d of ["app[1]/x", "app1/x", "a*b", "axb"]) mkdirSync(join(r, d), { recursive: true });
      const built = await buildIndex({ ...base, roots: [r], excluded: [join(r, "app[1]"), join(r, "a*b")], forceNode });
      const rel = built.paths.map((p) => p.slice(r.length + 1));
      assert.deepEqual(rel.sort(), ["app1", "app1/x", "axb"]);
    });
  }

  test("saved index round-trips and Exclude removes the folder tree from it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "folder-jump-data-"));
    const built = await buildIndex({ ...base, forceNode: true });
    await Promise.all([saveIndex(dir, built), saveIndex(dir, built)]); // concurrent saves must not clash
    const loaded = await loadIndex(dir, root);
    assert.equal(loaded?.entries.length, built.paths.length);
    assert.ok(loaded?.meta.signature);
    await removeFromIndex(dir, join(root, "dev/acme-gate"), root);
    const after = await loadIndex(dir, root);
    assert.ok(!after?.entries.some((e) => e.path.startsWith(join(root, "dev/acme-gate"))));
    assert.equal(after?.meta.projects[join(root, "dev/acme-gate")], undefined);
  });
});

describe("search", () => {
  const home = "/Users/me";
  const paths = [
    ["/Users/me/.ssh", false],
    ["/Users/me/.config", false],
    ["/Users/me/.config/raycast-scripts", false],
    ["/Users/me/dev/acme-gate", true],
    ["/Users/me/dev/acme-gate/src/gateway", false],
    ["/Users/me/dev/Work/ShopApiService", true],
    ["/Users/me/dev/Work/LocalDevEnv", true],
    ["/Users/me/dev/LocalDevEnv", true],
    ["/Users/me/dev/app", true],
    ["/Users/me/Documents/gate-notes", false],
  ] as const;
  const entries = paths.map(([p, proj]) => toEntry(p, proj, home));
  const meta: IndexMeta = {
    version: 1,
    builtAt: 0,
    durationMs: 0,
    method: "node",
    roots: [home],
    signature: "",
    count: entries.length,
    projects: {
      "/Users/me/dev/acme-gate": { README: "acme gate self-hosted access gateway and bastion platform" },
      "/Users/me/dev/app": { "package.json": "app 請求書の管理画面 invoice" },
    },
    zoxide: { "/users/me/dev/localdevenv": 30 },
  };
  const ctx = (over: Partial<SearchContext> = {}): SearchContext => ({
    home,
    meta,
    keywords: new Map(),
    usage: emptyUsage(),
    now: Date.now(),
    ...over,
  });
  const top = (q: string, c = ctx()) => searchFolders(entries, q, c)[0]?.entry.path;

  test("finds hidden folders by name", () => {
    assert.equal(top(".ssh"), "/Users/me/.ssh");
    assert.equal(top("ssh"), "/Users/me/.ssh");
    assert.equal(top("raycast scripts"), "/Users/me/.config/raycast-scripts");
  });

  test("project folder beats a deeper folder with the same word", () => {
    assert.equal(top("gate"), "/Users/me/dev/acme-gate");
  });

  test("camelCase and path tokens", () => {
    assert.equal(top("sas"), "/Users/me/dev/Work/ShopApiService");
    assert.equal(top("work/devenv"), "/Users/me/dev/Work/LocalDevEnv");
  });

  test("zoxide breaks ties between folders with the same name", () => {
    assert.equal(top("devenv"), "/Users/me/dev/LocalDevEnv");
  });

  test("tier 1: keyword puts its folder on top", () => {
    const keywords = parseKeywords("dotfiles ~/.config\n", home);
    assert.equal(top("dotfiles", ctx({ keywords })), "/Users/me/.config");
  });

  test("tier 2: project description matches by meaning, including Japanese", () => {
    assert.equal(top("bastion"), "/Users/me/dev/acme-gate");
    assert.equal(top("invoice"), "/Users/me/dev/app");
    assert.equal(top("請求書"), "/Users/me/dev/app");
  });

  test("tier 3: learned picks win next time", () => {
    assert.equal(top("gate"), "/Users/me/dev/acme-gate");
    let usage = emptyUsage();
    for (let i = 0; i < 3; i++) usage = recordPick(usage, "/Users/me/Documents/gate-notes", "gate");
    assert.equal(top("gate", ctx({ usage })), "/Users/me/Documents/gate-notes");
  });

  test("empty query lists recent folders first", () => {
    const usage = recordPick(emptyUsage(), "/Users/me/dev/app", "");
    const res = searchFolders(entries, "", ctx({ usage }));
    assert.equal(res[0].entry.path, "/Users/me/dev/app");
  });

  test("labels explain why a folder matched", () => {
    const keywords = parseKeywords("infra ~/dev/LocalDevEnv\n", home);
    const labelsOf = (q: string, c = ctx()) => searchFolders(entries, q, c)[0].labels.map((l) => l.text);
    assert.deepEqual(labelsOf("infra", ctx({ keywords })), ["keyword: infra"]);
    assert.deepEqual(labelsOf("bastion"), ["README: bastion"]);
    assert.deepEqual(labelsOf("請求書"), ["package.json: 請求書"]);
    let usage = emptyUsage();
    usage = recordPick(usage, "/Users/me/Documents/gate-notes", "gate");
    usage = recordPick(usage, "/Users/me/Documents/gate-notes", "gate");
    usage = recordPick(usage, "/Users/me/Documents/gate-notes", "gate");
    assert.deepEqual(labelsOf("gate", ctx({ usage })), ['learned from "gate"']);
    // A plain name match needs no explanation.
    assert.deepEqual(labelsOf("ssh"), []);
  });

  test("no match returns nothing", () => {
    assert.equal(searchFolders(entries, "zzqqxx", ctx()).length, 0);
  });
});

describe("finder", () => {
  test("passes hidden folders to Finder as the folder to open", () => {
    assert.deepEqual(finderOpenArgs("/Users/me/.ssh"), ["-b", "com.apple.finder", "/Users/me/.ssh"]);
    assert.deepEqual(finderOpenArgs("/Users/me/a b"), ["-b", "com.apple.finder", "/Users/me/a b"]);
  });
  test("refuses a relative path, which open could read as an option", () => {
    assert.throws(() => finderOpenArgs("-a"));
  });
});
