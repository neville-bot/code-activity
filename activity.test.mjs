import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checkContract, fetchData, GROUPS, manifestPaths, PLACEHOLDER, REPOS, COUNTS, TREES, repoTools, run, summarize, TOOLS } from "./activity.mjs";

globalThis.fetch = () => {
  throw new Error("network in test");
};

// One repository node in the exact GraphQL shape.
function repo(name, opts = {}) {
  const {
    isPrivate = true,
    languages = { JavaScript: 1000 },
    all = 10,
    mine = 10,
    recent = 4,
    noBranch = false,
    tree,
    manifests,
  } = opts;
  return {
    id: `R_${name}`,
    name,
    isPrivate,
    languages: {
      edges: Object.entries(languages).map(([lang, size]) => ({ size, node: { name: lang } })),
    },
    defaultBranchRef: noBranch
      ? null
      : {
          target: {
            all: { totalCount: all },
            mine: { totalCount: mine },
            recent: { totalCount: recent },
            ...(tree ? { tree } : {}),
          },
        },
    ...(manifests ? { manifests } : {}),
  };
}

function response(nodes, hasNextPage = false) {
  return { viewer: { repositories: { pageInfo: { hasNextPage }, nodes } } };
}

const config = {
  since: "2025-09-01",
  kinds: ["Tools", "Games"],
  exclude: [],
  projects: {
    alpha: { name: "Project A", kind: "Tools" },
    beta: { name: "Project B", kind: "Tools" },
    gamma: { name: "Project C", kind: "Games" },
  },
};

const named = () => [repo("alpha"), repo("beta"), repo("gamma")];

test("counts an owned repo with code and owner commits", () => {
  const out = summarize(response(named()), config, "2026-12-03");
  assert.equal(out.totals.projects, 3);
});

test("skips a repo with no default branch", () => {
  const out = summarize(response([...named(), repo("secret-thing", { noBranch: true })]), config, "2026-12-03");
  assert.equal(out.totals.projects, 3);
});

test("skips a repo with no recognised code", () => {
  const out = summarize(response([...named(), repo("secret-thing", { languages: {} })]), config, "2026-12-03");
  assert.equal(out.totals.projects, 3);
  const zero = summarize(response([...named(), repo("secret-thing", { languages: { Shell: 0 } })]), config, "2026-12-03");
  assert.equal(zero.totals.projects, 3);
});

test("skips a repo with no owner commits since the start date", () => {
  const out = summarize(
    response([...named(), repo("old-practice", { all: 0, mine: 0, recent: 0 })]),
    config,
    "2026-12-03",
  );
  assert.equal(out.totals.projects, 3);
});

test("skips a repo where the owner wrote under half the commits", () => {
  const out = summarize(
    response([...named(), repo("copied-oss", { all: 138, mine: 2, recent: 2 })]),
    config,
    "2026-12-03",
  );
  assert.equal(out.totals.projects, 3);
  assert.equal(out.totals.commits, 30);
  const half = summarize(
    response([...named(), repo("secret-thing", { all: 10, mine: 5, recent: 1 })]),
    config,
    "2026-12-03",
  );
  assert.equal(half.totals.projects, 4);
});

test("skips a repo listed in exclude", () => {
  const out = summarize(response(named()), { ...config, exclude: ["beta"] }, "2026-12-03");
  assert.equal(out.totals.projects, 2);
  assert.equal(out.totals.commits, 20);
});

test("totals sum owner commits and 90-day commits of counted repos", () => {
  const out = summarize(
    response([
      repo("alpha", { all: 12, mine: 12, recent: 5 }),
      repo("beta", { all: 7, mine: 6, recent: 0 }),
      repo("gamma", { noBranch: true }),
      repo("secret-thing", { all: 3, mine: 3, recent: 3 }),
      repo("copied-oss", { all: 138, mine: 2, recent: 2 }),
    ]),
    config,
    "2026-12-03",
  );
  assert.deepEqual(out.totals, { projects: 3, commits: 21, commits90d: 8 });
});

test("generated is today and since comes from config", () => {
  const out = summarize(response(named()), { ...config, since: "2025-10-15" }, "2026-12-03");
  assert.equal(out.schema, 1);
  assert.equal(out.generated, "2026-12-03");
  assert.equal(out.since, "2025-10-15");
});

test("throws when the response has more than 100 repos", () => {
  assert.throws(() => summarize(response(named(), true), config, "2026-12-03"), /100/);
});

test("throws when a configured repo is missing from the response", () => {
  assert.throws(
    () => summarize(response([repo("alpha"), repo("gamma"), repo("secret-thing")]), config, "2026-12-03"),
    (err) => {
      assert.equal(err.message, "configured repos missing: 1");
      assert.ok(!err.message.includes("beta") && !err.message.includes("secret-thing"));
      return true;
    },
  );
});

test("throws when no repo counts", () => {
  assert.throws(
    () =>
      summarize(
        response([repo("alpha", { noBranch: true }), repo("beta", { languages: {} }), repo("gamma", { mine: 0, all: 0 })]),
        config,
        "2026-12-03",
      ),
    /no repo counts/,
  );
});

test("languages are byte shares across counted repos, sorted, 3 decimals", () => {
  const out = summarize(
    response([
      repo("alpha", { languages: { JavaScript: 2000, Python: 1000 } }),
      repo("beta", { languages: { Rust: 1000 } }),
      repo("gamma", { languages: { Go: 2000 } }),
    ]),
    config,
    "2026-12-03",
  );
  assert.deepEqual(out.languages, [
    { name: "Go", share: 0.333 },
    { name: "JavaScript", share: 0.333 },
    { name: "Python", share: 0.167 },
    { name: "Rust", share: 0.167 },
  ]);
});

test("languages under 1% fold into one Other entry, placed last", () => {
  const out = summarize(
    response([
      repo("alpha", { languages: { JavaScript: 9800, Shell: 50, Makefile: 40 } }),
      repo("beta", { languages: { CSS: 100 } }),
      repo("gamma", { languages: { HTML: 10 } }),
    ]),
    config,
    "2026-12-03",
  );
  assert.deepEqual(out.languages, [
    { name: "JavaScript", share: 0.98 },
    { name: "CSS", share: 0.01 },
    { name: "Other", share: 0.01 },
  ]);
});

test("no Other entry when nothing is under 1%", () => {
  const out = summarize(response(named()), config, "2026-12-03");
  assert.deepEqual(out.languages, [{ name: "JavaScript", share: 1 }]);
});

test("equal rounded shares sort by name", () => {
  const data = response([
    repo("alpha", { languages: { Zed: 12400, Abc: 12100, Main: 975500 } }),
    repo("beta", { noBranch: true }),
    repo("gamma", { noBranch: true }),
  ]);
  const out = summarize(data, config, "2026-12-03");
  assert.deepEqual(
    out.languages.map((e) => e.name),
    ["Main", "Abc", "Zed"],
  );
  assert.equal(out.languages.find((e) => e.name === "Abc").share, 0.012);
  assert.equal(out.languages.find((e) => e.name === "Zed").share, 0.012);
});

test("uncounted repos do not change languages", () => {
  const out = summarize(
    response([
      ...named(),
      repo("secret-thing", { noBranch: true, languages: { COBOL: 1000000 } }),
      repo("copied-oss", { all: 138, mine: 2, languages: { Python: 1000000 } }),
    ]),
    config,
    "2026-12-03",
  );
  assert.deepEqual(out.languages, [{ name: "JavaScript", share: 1 }]);
  assert.deepEqual(out.languages90d.shares, [{ name: "JavaScript", share: 1 }]);
});

test("languages90d weights each repo's mix by its 90-day commits and says it is an estimate", () => {
  const out = summarize(
    response([
      repo("alpha", { languages: { JavaScript: 750, Python: 250 }, recent: 4 }),
      repo("beta", { languages: { TypeScript: 1000 }, recent: 2 }),
      repo("gamma", { languages: { Go: 1000 }, recent: 0 }),
    ]),
    config,
    "2026-12-03",
  );
  assert.deepEqual(out.languages90d, {
    estimate: true,
    basis: "Each project's current language mix, weighted by its commits in the last 90 days.",
    shares: [
      { name: "JavaScript", share: 0.5 },
      { name: "TypeScript", share: 0.333 },
      { name: "Python", share: 0.167 },
    ],
  });
});

test("languages90d shares are empty when there are no 90-day commits", () => {
  const out = summarize(
    response([repo("alpha", { recent: 0 }), repo("beta", { recent: 0 }), repo("gamma", { recent: 0 })]),
    config,
    "2026-12-03",
  );
  assert.equal(out.languages90d.estimate, true);
  assert.deepEqual(out.languages90d.shares, []);
});

test("projects lists named counted repos with config name, kind and private flag", () => {
  const out = summarize(
    response([
      repo("alpha", { isPrivate: false, languages: { JavaScript: 900, CSS: 100 }, all: 12, mine: 12, recent: 5 }),
      repo("beta", { mine: 6, all: 6, recent: 0 }),
      repo("gamma", { languages: { Go: 1000 }, mine: 3, all: 3, recent: 1 }),
    ]),
    config,
    "2026-12-03",
  );
  assert.deepEqual(Object.keys(out), ["schema", "generated", "since", "totals", "languages", "languages90d", "kinds", "projects", "tools"]);
  assert.deepEqual(out.projects, [
    {
      name: "Project A",
      kind: "Tools",
      private: false,
      mainLanguage: "JavaScript",
      languages: [
        { name: "JavaScript", share: 0.9 },
        { name: "CSS", share: 0.1 },
      ],
      commits: 12,
      commits90d: 5,
    },
    {
      name: "Project B",
      kind: "Tools",
      private: true,
      mainLanguage: "JavaScript",
      languages: [{ name: "JavaScript", share: 1 }],
      commits: 6,
      commits90d: 0,
    },
    {
      name: "Project C",
      kind: "Games",
      private: true,
      mainLanguage: "Go",
      languages: [{ name: "Go", share: 1 }],
      commits: 3,
      commits90d: 1,
    },
  ]);
  assert.deepEqual(Object.keys(out.projects[0]), ["name", "kind", "private", "mainLanguage", "languages", "commits", "commits90d"]);
});

test("project mainLanguage is the largest language, never Other", () => {
  const out = summarize(
    response([
      repo("alpha", { languages: { Shell: 5, Makefile: 5, HTML: 5, CSS: 5, Python: 4 } }),
      repo("beta", { languages: { Rust: 500, Go: 500 } }),
      repo("gamma"),
    ]),
    config,
    "2026-12-03",
  );
  const alpha = out.projects.find((p) => p.name === "Project A");
  assert.equal(alpha.mainLanguage, "CSS");
  const beta = out.projects.find((p) => p.name === "Project B");
  assert.equal(beta.mainLanguage, "Go");
  const big = summarize(
    response([repo("alpha", { languages: { JavaScript: 50, ...Object.fromEntries([...Array(200)].map((_, i) => [`L${i}`, 49])) } }), repo("beta"), repo("gamma")]),
    config,
    "2026-12-03",
  );
  const p = big.projects.find((x) => x.name === "Project A");
  assert.equal(p.mainLanguage, "JavaScript");
  assert.equal(p.languages.at(-1).name, "Other");
});

test("projects sort by commits, then name", () => {
  const out = summarize(
    response([
      repo("alpha", { all: 5, mine: 5 }),
      repo("beta", { all: 9, mine: 9 }),
      repo("gamma", { all: 5, mine: 5 }),
    ]),
    config,
    "2026-12-03",
  );
  assert.deepEqual(out.projects.map((p) => p.name), ["Project B", "Project A", "Project C"]);
});

test("a named repo that does not count is left out of projects", () => {
  const out = summarize(response([repo("alpha"), repo("beta", { noBranch: true }), repo("gamma")]), config, "2026-12-03");
  assert.deepEqual(out.projects.map((p) => p.name), ["Project A", "Project C"]);
  assert.ok(!JSON.stringify(out).includes("Project B"));
});

test("a counted repo not in config adds to totals but its name appears nowhere in the output", () => {
  const out = summarize(
    response([...named(), repo("secret-thing", { all: 7, mine: 7, recent: 2, languages: { Rust: 1000 } })]),
    config,
    "2026-12-03",
  );
  assert.deepEqual(out.totals, { projects: 4, commits: 37, commits90d: 14 });
  assert.equal(out.projects.length, 3);
  assert.ok(!JSON.stringify(out).includes("secret-thing"));
});

test("kinds sum named projects only, sorted by commits, then kind", () => {
  const out = summarize(
    response([
      repo("alpha", { all: 4, mine: 4, recent: 1 }),
      repo("beta", { all: 3, mine: 3, recent: 2 }),
      repo("gamma", { all: 7, mine: 7, recent: 0 }),
      repo("secret-thing", { all: 50, mine: 50, recent: 9 }),
    ]),
    config,
    "2026-12-03",
  );
  assert.deepEqual(out.kinds, [
    { kind: "Games", projects: 1, commits: 7, commits90d: 0 },
    { kind: "Tools", projects: 2, commits: 7, commits90d: 3 },
  ]);
  assert.deepEqual(Object.keys(out.kinds[0]), ["kind", "projects", "commits", "commits90d"]);
});

const pkg = (deps) => ({ path: "package.json", text: JSON.stringify({ dependencies: Object.fromEntries(deps.map((d) => [d, "1"])) }) });

// A valid summary to break one thing at a time; secret-thing counts but is unnamed.
// Tools: React 2, Docker 1, Vitest 1.
function contractCase() {
  const data = response([
    repo("alpha", { languages: { JavaScript: 900, CSS: 100 }, recent: 3, tree: tree(["Dockerfile"]), manifests: [pkg(["react"])] }),
    repo("beta", { manifests: [pkg(["react"])] }),
    repo("gamma", { languages: { Go: 1000 } }),
    repo("secret-thing", { languages: { Rust: 500 }, manifests: [pkg(["vitest", "secret-thing-lib"])] }),
    repo("old-practice", { noBranch: true, languages: { Haskell: 100 } }),
  ]);
  return { data, out: summarize(data, config, "2026-12-03") };
}

function rejects(mutate, rule) {
  const { data, out } = contractCase();
  mutate(out);
  assert.throws(() => checkContract(out, config, data), (err) => {
    assert.match(err.message, new RegExp(`\\b${rule}\\b`));
    assert.ok(!err.message.includes("secret-thing"));
    return true;
  });
}

test("contract accepts summarize output", () => {
  const { data, out } = contractCase();
  assert.doesNotThrow(() => checkContract(out, config, data));
});

test("contract C1 rejects an extra or a missing key", () => {
  rejects((o) => (o.extra = 1), "C1");
  rejects((o) => delete o.totals.commits90d, "C1");
  rejects((o) => delete o.projects[0].private, "C1");
  rejects((o) => (o.projects[0].stars = 3), "C1");
  rejects((o) => (o.languages[0].bytes = 3), "C1");
  rejects((o) => delete o.languages90d.shares[0].share, "C1");
  rejects((o) => delete o.kinds[0].commits, "C1");
  rejects((o) => (o["secret-thing"] = 1), "C1");
});

test("contract C2 rejects a time in generated or a time-like string anywhere", () => {
  rejects((o) => (o.generated = "2026-12-03T10:00:00Z"), "C2");
  rejects((o) => (o.since = "2025-9-1"), "C2");
  rejects((o) => (o.languages[0].name = "10:30"), "C2");
  rejects((o) => (o.projects[0].mainLanguage = "2026-12-03"), "C2");
});

test("contract C3 rejects a negative or fractional count", () => {
  rejects((o) => (o.totals.commits = -1), "C3");
  rejects((o) => (o.projects[0].commits90d = 1.5), "C3");
  rejects((o) => (o.kinds[0].projects = "2"), "C3");
});

test("contract C4 rejects a share outside 0..1 or a list that does not sum to 1", () => {
  rejects((o) => (o.languages[0].share = 1.2), "C4");
  rejects((o) => (o.projects[0].languages[1].share = -0.1), "C4");
  rejects((o) => (o.languages[0].share = 0.533), "C4");
  rejects((o) => (o.languages90d.shares[0].share = 0.457), "C4");
  // within tolerance (0.0005 per entry plus one) passes
  const { data, out } = contractCase();
  out.languages[0].share = 0.544;
  assert.doesNotThrow(() => checkContract(out, config, data));
});

test("contract C4 accepts a list whose tiny Other rounded to 0 and was dropped", () => {
  const data = response([repo("alpha", { languages: { A: 5994, B: 4002, C: 4 } }), repo("beta"), repo("gamma")]);
  const out = summarize(data, config, "2026-12-03");
  const alpha = out.projects.find((p) => p.name === "Project A");
  assert.deepEqual(alpha.languages, [
    { name: "A", share: 0.599 },
    { name: "B", share: 0.4 },
  ]);
  assert.doesNotThrow(() => checkContract(out, config, data));
});

test("contract C4 rejects an unrounded share, a list out of order, or Other not last", () => {
  rejects((o) => (o.languages[3].share = 0.0291), "C4");
  rejects((o) => ([o.languages[1], o.languages[2]] = [o.languages[2], o.languages[1]]), "C4");
  // equal 0.267: Rust before Go breaks name order
  rejects((o) => ([o.languages90d.shares[1], o.languages90d.shares[2]] = [o.languages90d.shares[2], o.languages90d.shares[1]]), "C4");
  rejects((o) => {
    o.languages.pop();
    o.languages.unshift({ name: "Other", share: 0.029 });
  }, "C4");
  rejects((o) => {
    o.languages[3].share = 0.009;
    o.languages[0].share = 0.563;
  }, "C4");
  rejects((o) => o.languages.push({ name: "Other", share: 0 }), "C4");
  // replaces Rust 0.143: order and sum unchanged, only the position rule breaks
  rejects((o) => (o.languages[2] = { name: "Other", share: 0.143 }), "C4");
});

test("contract C5 rejects languages90d without estimate true or with different basis text", () => {
  rejects((o) => (o.languages90d.estimate = false), "C5");
  rejects((o) => delete o.languages90d.estimate, "C1");
  rejects((o) => (o.languages90d.basis = "Exact counts."), "C5");
});

test("contract C6 rejects a project name or kind not in config", () => {
  rejects((o) => (o.projects[0].name = "JavaScript"), "C6");
  rejects((o) => (o.projects[0].kind = "Rust"), "C6");
  rejects((o) => (o.projects[0].private = "yes"), "C6");
  // a kind in the map but not in config.kinds
  const cfg = { ...config, projects: { ...config.projects, alpha: { name: "Project A", kind: "Typo" } } };
  const { data } = contractCase();
  assert.throws(() => checkContract(summarize(data, cfg, "2026-12-03"), cfg, data), /\bC6\b/);
});

test("contract C6 rejects a private project published under a private repo name", () => {
  const as = (label, isPrivate = true) => {
    const cfg = { ...config, projects: { ...config.projects, alpha: { name: label, kind: "Tools" } } };
    const data = response([repo("alpha", { isPrivate }), repo("beta"), repo("gamma")]);
    return () => checkContract(summarize(data, cfg, "2026-12-03"), cfg, data);
  };
  for (const label of ["ALPHA", "beta"]) {
    assert.throws(as(label), (err) => {
      assert.match(err.message, /\bC6\b/);
      assert.ok(!err.message.toLowerCase().includes("alpha"));
      return true;
    });
  }
  // a public repo keeps its name
  assert.doesNotThrow(as("Alpha", false));
});

test("contract C6 rejects a private label that is not a placeholder or contains a private repo name", () => {
  const { data } = contractCase();
  const as = (label) => {
    const cfg = { ...config, projects: { ...config.projects, alpha: { name: label, kind: "Tools" } } };
    return () => checkContract(summarize(data, cfg, "2026-12-03"), cfg, data);
  };
  // pattern: trailing space, no letter, embedded name; containment: names in placeholder shape
  // "My app" breaks only the pattern; it holds no repo name
  for (const label of ["secret-thing ", "Secret Thing", "My secret-thing app", "Secret thing A", "Old practice B", "My app"]) {
    assert.throws(as(label), (err) => {
      assert.match(err.message, /\bC6\b/);
      for (const w of ["secret", "thing", "old", "practice"]) assert.ok(!err.message.toLowerCase().includes(w));
      return true;
    });
  }
  assert.doesNotThrow(as("Project D"));
  // whole words: "practical" is not "practice", so old-practice does not match
  assert.doesNotThrow(as("Old practical B"));
});

// A private repo name with its spaces and punctuation removed, found in the label stripped the same way.
function strippedCase(repoName, label) {
  const cfg = { ...config, projects: { ...config.projects, alpha: { name: label, kind: "Tools" } } };
  const data = response([...named(), repo(repoName)]);
  return () => checkContract(summarize(data, cfg, "2026-12-03"), cfg, data);
}

const failsC6Quietly = (err) => {
  assert.match(err.message, /\bC6\b/);
  for (const w of ["secret", "thing"]) assert.ok(!err.message.toLowerCase().includes(w));
  return true;
};

test("contract C6 rejects a label holding a camel-case private repo name split into words", () => {
  assert.throws(strippedCase("SecretThing", "Secret Thing A"), failsC6Quietly);
});

test("contract C6 rejects a label holding a hyphenated private repo name run together", () => {
  assert.throws(strippedCase("secret-thing", "Secretthing A"), failsC6Quietly);
});

test("contract C6 rejects projects out of commit-then-name order", () => {
  rejects((o) => ([o.projects[0], o.projects[1]] = [o.projects[1], o.projects[0]]), "C6");
  rejects((o) => {
    o.projects[1].commits = 11;
    o.kinds[0].commits = 21;
  }, "C6");
});

test("contract C7 rejects kinds out of order or not adding up from projects", () => {
  rejects((o) => ([o.kinds[0], o.kinds[1]] = [o.kinds[1], o.kinds[0]]), "C7");
  rejects((o) => (o.kinds[0].commits = 19), "C7");
  rejects((o) => (o.kinds[0].commits90d = 8), "C7");
  rejects((o) => (o.kinds[1].projects = 2), "C7");
  rejects((o) => o.kinds.pop(), "C7");
  rejects((o) => o.kinds.push({ ...o.kinds[1] }), "C7");
});

test("contract C8 rejects any other string and does not repeat it in the error", () => {
  rejects((o) => (o.languages[0].name = "secret-thing"), "C8");
  rejects((o) => (o.projects[0].mainLanguage = "secret-thing"), "C8");
  rejects((o) => (o.kinds[0].kind = "secret-thing"), "C8");
  // a language seen only in an uncounted repo is still a real language name
  const { data, out } = contractCase();
  out.languages90d.shares[0].name = "Haskell";
  assert.doesNotThrow(() => checkContract(out, config, data));
});

test("tools counts each display name once per counted repo across manifests and markers", () => {
  const out = summarize(
    response([
      repo("alpha", { tree: tree(["Dockerfile", "deploy/compose.yaml"]), manifests: [pkg(["react"]), { path: "web/package.json", text: '{"devDependencies":{"react":"1"}}' }] }),
      repo("beta", { manifests: [pkg(["react", "vitest"])] }),
      repo("gamma"),
    ]),
    config,
    "2026-12-03",
  );
  assert.deepEqual(out.tools, [
    { name: "React", group: "Front end", projects: 2 },
    { name: "Docker", group: "Build and deploy", projects: 1 },
    { name: "Vitest", group: "Testing", projects: 1 },
  ]);
  assert.equal(Object.keys(out).at(-1), "tools");
});

test("an uncounted or excluded repo adds no tools", () => {
  const cfg = { ...config, exclude: ["secret-thing"] };
  const out = summarize(
    response([
      ...named(),
      repo("old-practice", { mine: 0, manifests: [pkg(["react"])] }),
      repo("secret-thing", { manifests: [pkg(["react"])] }),
    ]),
    cfg,
    "2026-12-03",
  );
  assert.deepEqual(out.tools, []);
});

test("a dependency off the allowlist appears nowhere in the output", () => {
  const out = summarize(response([repo("alpha", { manifests: [pkg(["secret-thing-lib", "react"])] }), repo("beta"), repo("gamma")]), config, "2026-12-03");
  assert.deepEqual(out.tools, [{ name: "React", group: "Front end", projects: 1 }]);
  assert.ok(!JSON.stringify(out).includes("secret-thing"));
});

test("tools is empty when no counted repo uses an allowlisted tool", () => {
  const out = summarize(response([repo("alpha", { manifests: [pkg(["secret-thing-lib"])] }), repo("beta"), repo("gamma")]), config, "2026-12-03");
  assert.deepEqual(out.tools, []);
});

test("contract C9 rejects a bad tool entry without naming it", () => {
  rejects((o) => (o.tools[0].name = "secret-thing"), "C9");
  rejects((o) => (o.tools[0].name = ["React"]), "C9");
  rejects((o) => (o.tools[0].group = "Testing"), "C9");
  rejects((o) => (o.tools[1].projects = 0), "C9");
  rejects((o) => (o.tools[0].projects = o.totals.projects + 1), "C9");
  rejects((o) => (o.tools[0].projects = 1.5), "C9");
  rejects((o) => (o.tools[2] = { ...o.tools[1] }), "C9");
  rejects((o) => ([o.tools[1], o.tools[2]] = [o.tools[2], o.tools[1]]), "C9");
  rejects((o) => ([o.tools[0], o.tools[1]] = [o.tools[1], o.tools[0]]), "C9");
});

test("contract C1 rejects a tool entry with an extra or missing key, or no tools list", () => {
  rejects((o) => (o.tools[0].repos = ["alpha"]), "C1");
  rejects((o) => delete o.tools[0].group, "C1");
  rejects((o) => delete o.tools, "C1");
  rejects((o) => (o.tools = {}), "C1");
});

test("contract accepts an empty tools list", () => {
  const { data, out } = contractCase();
  out.tools = [];
  assert.doesNotThrow(() => checkContract(out, config, data));
});

// An offline GitHub: answers each request by its query text, not by order.
// statuses[i] sets call i's HTTP status (default 200); override[i] replaces call i's reply body.
function github(nodes, { files = {}, statuses = [], override = {} } = {}) {
  const calls = [];
  const byId = (id) => nodes.find((n) => n.id === id);
  const answer = ({ query, variables }) => {
    if (query === "query { viewer { id } }") return { viewer: { id: "ME" } };
    if (query === REPOS) return response(nodes.map(({ defaultBranchRef, manifests, ...n }) => n));
    if (query === COUNTS) {
      return {
        nodes: variables.ids.map((id) => {
          const t = byId(id).defaultBranchRef?.target;
          return { id, defaultBranchRef: t ? { target: { all: t.all, mine: t.mine, recent: t.recent } } : null };
        }),
      };
    }
    if (query === TREES) {
      return {
        nodes: variables.ids.map((id) => {
          const t = byId(id).defaultBranchRef?.target;
          return { id, defaultBranchRef: { target: t?.tree ? { tree: t.tree } : {} } };
        }),
      };
    }
    const keys = Object.keys(variables).filter((k) => k.startsWith("r"));
    return Object.fromEntries(keys.map((k) => [`f${k.slice(1)}`, files[`f${k.slice(1)}`] ?? { object: null }]));
  };
  const fn = async (url, init) => {
    const i = calls.length;
    const body = JSON.parse(init.body);
    calls.push({ url, init, body });
    const status = statuses[i] ?? 200;
    const reply = i in override ? override[i] : status === 200 ? { data: answer(body) } : { message: "secret-thing" };
    return { ok: status >= 200 && status < 300, status, json: async () => structuredClone(reply) };
  };
  return { fn, calls };
}

const of = (calls, query) => calls.filter((c) => c.body.query === query);

// The repo's tree holds no dependency file, so no files request is made.
const plainRepo = () => repo("alpha", { tree: tree(["README.md", "src/"]) });

test("fetchData posts id, repos, counts and trees when no repo has a manifest", async () => {
  const { fn, calls } = github([plainRepo()]);
  const data = await fetchData("tok-123", "2025-09-01", "2026-12-03", fn);
  assert.equal(calls.length, 4);
  for (const c of calls) {
    assert.equal(c.url, "https://api.github.com/graphql");
    assert.equal(c.init.method, "POST");
    assert.equal(c.init.headers.authorization, "bearer tok-123");
    assert.equal(c.init.headers["content-type"], "application/json");
  }
  assert.deepEqual(
    calls.map((c) => c.body.query),
    ["query { viewer { id } }", REPOS, COUNTS, TREES],
  );
  assert.equal(calls[1].body.variables, undefined);
  assert.deepEqual(calls[3].body.variables, { ids: ["R_alpha"] });
  assert.deepEqual(data, response([plainRepo()]));
});

test("fetchData sends the ids, the account id, the start date and the 90-day date to counts", async () => {
  const { fn, calls } = github([plainRepo()]);
  await fetchData("tok-123", "2025-09-01", "2026-12-03", fn);
  assert.deepEqual(calls[2].body.variables, {
    ids: ["R_alpha"],
    me: "ME",
    start: "2025-09-01T00:00:00Z",
    recent: "2026-09-04T00:00:00Z",
  });
});

const many = (n, opts) => Array.from({ length: n }, (_, i) => repo(`repo-${i}`, typeof opts === "function" ? opts(i) : opts));

test("fetchData asks for counts and trees in batches of 5", async () => {
  const cases = [
    [many(1), 4],
    [many(5), 4],
    [many(6), 6],
    [many(11), 8],
    [many(11, (i) => (i === 7 ? {} : { mine: 0 })), 6],
    [many(11, { mine: 0 }), 5],
  ];
  for (const [nodes, expected] of cases) {
    const { fn, calls } = github(nodes);
    await fetchData("tok-123", "2025-09-01", "2026-12-03", fn);
    assert.equal(calls.length, expected, `${nodes.length} repos`);
  }
  const { fn, calls } = github(many(11, { mine: 0 }));
  await fetchData("tok-123", "2025-09-01", "2026-12-03", fn);
  assert.equal(of(calls, TREES).length, 0);
});

test("counts cover every listed repo in order; trees only the counted ones; at most 5 ids each", async () => {
  const nodes = [
    repo("alpha"),
    repo("secret-thing"),
    repo("old-practice", { mine: 0 }),
    repo("beta", { languages: {} }),
    repo("gamma", { noBranch: true }),
    ...many(7),
  ];
  const { fn, calls } = github(nodes);
  await fetchData("tok-123", "2025-09-01", "2026-12-03", fn, ["secret-thing"]);
  const ids = (q) => of(calls, q).map((c) => c.body.variables.ids);
  for (const list of [...ids(COUNTS), ...ids(TREES)]) assert.ok(list.length >= 1 && list.length <= 5);
  assert.deepEqual(ids(COUNTS).flat(), nodes.map((n) => n.id));
  assert.deepEqual(ids(TREES).flat(), ["R_alpha", ...many(7).map((n) => n.id)]);
});

test("a counts answer out of order or too short fails closed without an id", async () => {
  const nodes = [repo("alpha"), repo("secret-thing")];
  const counts = (n) => ({ id: n.id, defaultBranchRef: n.defaultBranchRef });
  for (const list of [[counts(nodes[1]), counts(nodes[0])], [counts(nodes[0])]]) {
    const { fn, calls } = github(nodes, { override: { 2: { data: { nodes: list } } } });
    await assert.rejects(fetchData("tok-123", "2025-09-01", "2026-12-03", fn, [], 0), (e) => {
      assert.equal(e.message, "GitHub API returned an unexpected answer (counts 1)");
      assert.ok(!e.message.includes("R_"));
      return true;
    });
    assert.equal(calls.length, 3);
  }
});

test("a gateway error is retried per batch and names the batch", async () => {
  const ok = github(many(6), { statuses: [200, 200, 200, 502] });
  await fetchData("tok-123", "2025-09-01", "2026-12-03", ok.fn, [], 0);
  assert.equal(of(ok.calls, COUNTS).length, 3);
  assert.equal(ok.calls[4].init.body, ok.calls[3].init.body);
  const { fn, calls } = github(many(1), { statuses: [200, 200, 200, 502, 502] });
  await assert.rejects(fetchData("tok-123", "2025-09-01", "2026-12-03", fn, [], 0), (e) => {
    assert.equal(e.message, "GitHub API HTTP 502 (trees 1)");
    return true;
  });
  assert.equal(calls.length, 5);
});

test("same data in, same data out: fetchData rebuilds the one-request shape", async () => {
  const t = (paths) => tree(paths);
  const fixtures = [
    repo("alpha", { languages: { JavaScript: 900, CSS: 100 }, recent: 3, tree: t(["Dockerfile", "src/"]) }),
    repo("beta", { all: 7, mine: 6, recent: 0, tree: t([".github/workflows/"]) }),
    repo("gamma", { languages: { Go: 1000 }, tree: t(["deploy/Caddyfile"]) }),
    repo("secret-thing", { languages: { Rust: 500 }, tree: t(["README.md"]) }),
    repo("old-practice", { all: 0, mine: 0, recent: 0, tree: t(["Dockerfile"]) }),
    repo("copied-oss", { all: 138, mine: 2, recent: 2, tree: t(["Dockerfile"]) }),
    repo("delta", { noBranch: true }),
  ];
  const { fn } = github(fixtures);
  const data = await fetchData("tok-123", "2025-09-01", "2026-12-03", fn);
  // Trees are read for counted repos only, as manifests always were.
  const expected = response(fixtures);
  for (const n of expected.viewer.repositories.nodes) {
    if (["old-practice", "copied-oss"].includes(n.name)) delete n.defaultBranchRef.target.tree;
  }
  assert.deepEqual(data, expected);
  assert.deepEqual(summarize(data, config, "2026-12-03"), summarize(response(fixtures), config, "2026-12-03"));
});

test("fetchData throws with only the HTTP status on a non-2xx response", async () => {
  const { fn } = github([plainRepo()], { statuses: [401] });
  await assert.rejects(fetchData("tok-123", "2025-09-01", "2026-12-03", fn), (e) => {
    assert.match(e.message, /401/);
    assert.ok(!e.message.includes("tok-123"));
    return true;
  });
});

test("fetchData throws with only the error types when GraphQL returns errors", async () => {
  const { fn } = github([plainRepo()], { override: { 0: { errors: [{ type: "NOT_FOUND", message: "Could not resolve secret-thing" }] } } });
  await assert.rejects(fetchData("tok-123", "2025-09-01", "2026-12-03", fn), (e) => {
    assert.match(e.message, /NOT_FOUND/);
    assert.ok(!e.message.includes("secret-thing"));
    assert.ok(!e.message.includes("tok-123"));
    return true;
  });
});

// Answers each call with the next reply in the list (early failures on the id or repos step).
function replies(...list) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const r = list[calls.length - 1];
    return { ok: true, status: 200, json: typeof r === "function" ? r : async () => r };
  };
  return { fn, calls };
}
const idReply = { data: { viewer: { id: "ME" } } };

test("fetchData rejects a token with invalid characters without echoing it", async () => {
  for (const token of ["FAKE_tok\nen_abc", "FAKE tok"]) {
    const { fn, calls } = github([plainRepo()]);
    await assert.rejects(fetchData(token, "2025-09-01", "2026-12-03", fn), (e) => {
      assert.equal(e.message, "ACTIVITY_TOKEN has invalid characters");
      assert.ok(!e.message.includes("FAKE_tok") && !e.message.includes("en_abc"));
      return true;
    });
    assert.equal(calls.length, 0);
  }
});

test("fetchData throws a fixed message when the reply is not JSON", async () => {
  const { fn } = replies(async () => {
    throw new SyntaxError('Unexpected token \'<\', "<html>secret-thing"... is not valid JSON');
  });
  await assert.rejects(fetchData("tok-123", "2025-09-01", "2026-12-03", fn), (e) => {
    assert.equal(e.message, "GitHub API returned non-JSON (id)");
    return true;
  });
});

test("fetchData names extensions.code when an error has no type", async () => {
  const { fn } = replies({ errors: [{ extensions: { code: "undefinedField" }, message: "Field on secret-thing" }] });
  await assert.rejects(fetchData("tok-123", "2025-09-01", "2026-12-03", fn), (e) => {
    assert.match(e.message, /undefinedField/);
    assert.ok(!e.message.includes("secret-thing"));
    assert.ok(!e.message.includes("UNKNOWN"));
    return true;
  });
});

test("fetchData throws on partial data with errors", async () => {
  const { fn } = replies(idReply, {
    data: response([repo("alpha")]),
    errors: [{ type: "NOT_FOUND", message: "Could not resolve secret-thing" }],
  });
  await assert.rejects(fetchData("tok-123", "2025-09-01", "2026-12-03", fn), (e) => {
    assert.match(e.message, /NOT_FOUND/);
    assert.ok(!e.message.includes("secret-thing"));
    return true;
  });
});

test("fetchData retries a 502, 503 or 504 once with the same body", async () => {
  for (const status of [502, 503, 504]) {
    const { fn, calls } = github([plainRepo()], { statuses: [200, status] });
    const data = await fetchData("tok-123", "2025-09-01", "2026-12-03", fn, [], 0);
    assert.deepEqual(data, response([plainRepo()]));
    assert.equal(calls.length, 5);
    assert.equal(calls[1].body.query, REPOS);
    assert.equal(calls[2].init.body, calls[1].init.body);
  }
});

test("fetchData does not retry other statuses and names the step", async () => {
  const { fn, calls } = github([plainRepo()], { statuses: [200, 401] });
  await assert.rejects(fetchData("tok-123", "2025-09-01", "2026-12-03", fn, [], 0), (e) => {
    assert.equal(e.message, "GitHub API HTTP 401 (repos)");
    return true;
  });
  assert.equal(calls.length, 2);
});

test("fetchData fails after a second gateway error, with no more requests", async () => {
  const { fn, calls } = github([plainRepo()], { statuses: [200, 502, 502] });
  await assert.rejects(fetchData("tok-123", "2025-09-01", "2026-12-03", fn, [], 0), (e) => {
    assert.equal(e.message, "GitHub API HTTP 502 (repos)");
    return true;
  });
  assert.equal(calls.length, 3);
});

test("fetchData errors name the id and files steps", async () => {
  const first = github([plainRepo()], { statuses: [500] });
  await assert.rejects(fetchData("tok-123", "2025-09-01", "2026-12-03", first.fn, [], 0), (e) => {
    assert.equal(e.message, "GitHub API HTTP 500 (id)");
    return true;
  });
  const errors = [{ type: "NOT_FOUND", message: "Could not resolve secret-thing" }];
  const { fn } = github([withTree("alpha", ["package.json"])], { override: { 4: { errors } } });
  await assert.rejects(fetchData("tok-123", "2025-09-01", "2026-12-03", fn, [], 0), (e) => {
    assert.ok(e.message.endsWith(" (files 1)"), e.message);
    assert.ok(!e.message.includes("secret-thing"));
    return true;
  });
});

test("fetchData starts the 90-day window no earlier than since", async () => {
  const { fn, calls } = github([repo("alpha")]);
  await fetchData("tok-123", "2026-11-01", "2026-12-03", fn);
  assert.equal(calls[2].body.query, COUNTS);
  assert.equal(calls[2].body.variables.recent, "2026-11-01T00:00:00Z");
});

// A repo node with a tree listing.
const withTree = (name, paths) => repo(name, { tree: tree(paths) });
// One aliased answer of the manifest query: fN is the repository node itself.
const blob = (text, isTruncated = false) => ({ object: { text, isTruncated } });

test("fetchData posts a files request when a repo has a manifest", async () => {
  const text = '{"dependencies":{"react":"1"}}';
  const { fn, calls } = github([withTree("secret-thing", ["web/package.json"])], { files: { f0: blob(text) } });
  const data = await fetchData("tok-123", "2025-09-01", "2026-12-03", fn);
  assert.equal(calls.length, 5);
  const { query, variables } = calls[4].body;
  assert.ok(query.includes("node(id: $r0)") && query.includes("object(expression: $e0)"));
  assert.ok(!query.includes("secret-thing") && !query.includes("package.json"));
  assert.deepEqual(variables, { r0: "R_secret-thing", e0: "HEAD:web/package.json" });
  assert.deepEqual(data.viewer.repositories.nodes[0].manifests, [{ path: "web/package.json", text }]);
});

test("an excluded repo's tree and manifests are not requested", async () => {
  const { fn, calls } = github([withTree("secret-thing", ["package.json"]), withTree("alpha", ["README.md"])]);
  await fetchData("tok-123", "2025-09-01", "2026-12-03", fn, ["secret-thing"]);
  assert.equal(calls.length, 4);
  assert.deepEqual(calls[3].body.variables.ids, ["R_alpha"]);
});

test("an uncounted repo's tree and manifests are not requested", async () => {
  const uncounted = [
    repo("secret-thing", { mine: 0, tree: tree(["package.json"]) }),
    repo("old-practice", { mine: 4, all: 10, tree: tree(["package.json"]) }),
    repo("beta", { languages: {}, tree: tree(["package.json"]) }),
  ];
  const { fn, calls } = github([...uncounted, withTree("alpha", ["README.md"])]);
  await fetchData("tok-123", "2025-09-01", "2026-12-03", fn);
  assert.equal(calls.length, 4);
  assert.deepEqual(calls[3].body.variables.ids, ["R_alpha"]);
});

test("a repo without a default branch is not read for a tree or manifests", async () => {
  const { fn, calls } = github([repo("alpha", { noBranch: true })]);
  const data = await fetchData("tok-123", "2025-09-01", "2026-12-03", fn);
  assert.equal(calls.length, 3);
  assert.equal(data.viewer.repositories.nodes[0].defaultBranchRef, null);
});

test("a truncated or non-text blob is skipped", async () => {
  const files = { f0: blob("{}", true), f1: { object: null }, f2: { object: {} } };
  const { fn, calls } = github([withTree("alpha", ["package.json", "web/package.json", "api/pyproject.toml"])], { files });
  const data = await fetchData("tok-123", "2025-09-01", "2026-12-03", fn);
  assert.equal(calls.length, 5);
  assert.equal(data.viewer.repositories.nodes[0].manifests, undefined);
});

test("more than 100 manifest files fails with only the count", async () => {
  const paths = Array.from({ length: 101 }, (_, i) => `secret-thing-${i}/package.json`);
  const { fn, calls } = github([withTree("alpha", paths)]);
  await assert.rejects(fetchData("tok-123", "2025-09-01", "2026-12-03", fn), (e) => {
    assert.match(e.message, /^too many dependency files: \d+$/);
    return true;
  });
  assert.equal(calls.length, 4);
});

test("the files request's GraphQL errors report types only", async () => {
  const errors = [{ type: "NOT_FOUND", message: "Could not resolve secret-thing" }];
  const { fn } = github([withTree("alpha", ["package.json"])], { override: { 4: { errors } } });
  await assert.rejects(fetchData("tok-123", "2025-09-01", "2026-12-03", fn), (e) => {
    assert.match(e.message, /NOT_FOUND/);
    assert.ok(!e.message.includes("secret-thing"));
    return true;
  });
});

const isFiles = (c) => !["query { viewer { id } }", REPOS, COUNTS, TREES].includes(c.body.query);

test("dependency files go in requests of 5 with alias numbers running on", async () => {
  const pkg = (dep) => blob(`{"dependencies":{"${dep}":"1"}}`);
  const files = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`f${i}`, pkg(`dep${i}`)]));
  const nodes = [
    withTree("alpha", ["package.json", "web/package.json", "api/package.json", "cli/package.json"]),
    withTree("beta", ["package.json", "web/package.json"]),
  ];
  const { fn, calls } = github(nodes, { files });
  const data = await fetchData("tok-123", "2025-09-01", "2026-12-03", fn);
  const sent = calls.filter(isFiles);
  assert.equal(sent.length, 2);
  assert.deepEqual(Object.keys(sent[0].body.variables), ["r0", "e0", "r1", "e1", "r2", "e2", "r3", "e3", "r4", "e4"]);
  assert.deepEqual(sent[1].body.variables, { r5: "R_beta", e5: "HEAD:web/package.json" });
  for (let i = 0; i < 5; i++) assert.ok(sent[0].body.query.includes(`f${i}: node(id: $r${i})`));
  assert.ok(sent[1].body.query.includes("f5: node(id: $r5)") && !sent[1].body.query.includes("$r0"));
  const [a, b] = data.viewer.repositories.nodes;
  assert.deepEqual(a.manifests.map((m) => m.text), [0, 1, 2, 3].map((i) => files[`f${i}`].object.text));
  assert.deepEqual(b.manifests, [
    { path: "package.json", text: files.f4.object.text },
    { path: "web/package.json", text: files.f5.object.text },
  ]);
});

test("5 dependency files make one files request", async () => {
  const paths = ["package.json", "a/package.json", "b/package.json", "c/package.json", "d/package.json"];
  const { fn, calls } = github([withTree("alpha", paths)]);
  await fetchData("tok-123", "2025-09-01", "2026-12-03", fn);
  assert.equal(calls.filter(isFiles).length, 1);
  assert.equal(calls.length, 5);
});

test("a whole run never puts a name, path or id in query text", async () => {
  const nodes = [
    withTree("secret-thing", ["web/package.json", "api/pyproject.toml"]),
    repo("old-practice", { mine: 0, tree: tree(["package.json"]) }),
    withTree("alpha", ["README.md"]),
  ];
  const { fn, calls } = github(nodes);
  await fetchData("tok-123", "2025-09-01", "2026-12-03", fn);
  assert.equal(calls.filter(isFiles).length, 1);
  for (const { body } of calls) {
    for (const word of ["secret-thing", "old-practice", "package.json", "pyproject", "R_", "HEAD:"]) {
      assert.ok(!body.query.includes(word), word);
    }
  }
  const vars = JSON.stringify(calls.map((c) => c.body.variables ?? {}));
  for (const n of nodes) assert.ok(vars.includes(n.id));
  assert.ok(vars.includes('"HEAD:web/package.json"') && vars.includes('"HEAD:api/pyproject.toml"'));
});

test("GraphQL errors on the second files request name files 2", async () => {
  const errors = [{ type: "NOT_FOUND", message: "Could not resolve secret-thing" }];
  const paths = ["package.json", "a/package.json", "b/package.json", "c/package.json", "d/package.json", "e/package.json"];
  const { fn, calls } = github([withTree("secret-thing", paths)], { override: { 5: { errors } } });
  await assert.rejects(fetchData("tok-123", "2025-09-01", "2026-12-03", fn, [], 0), (e) => {
    assert.equal(e.message, "GitHub API errors: NOT_FOUND (files 2)");
    return true;
  });
  assert.equal(calls.length, 6);
});

// Runs the script itself; the preload replaces fetch so the child stays offline.
const script = fileURLToPath(new URL("./activity.mjs", import.meta.url));
function entry(extraEnv = {}) {
  const env = { ...process.env, ...extraEnv };
  if (!("ACTIVITY_TOKEN" in extraEnv)) delete env.ACTIVITY_TOKEN;
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(
    process.execPath,
    ["--import", "data:text/javascript,globalThis.fetch=()=>{throw new Error('network in test')}", script],
    { encoding: "utf8", env },
  );
}

test("entry prints only the missing-token message and exits 1", () => {
  const r = entry();
  assert.equal(r.stdout, "");
  assert.equal(r.stderr, "ACTIVITY_TOKEN is not set\n");
  assert.equal(r.status, 1);
});

test("entry rejects a token with invalid characters without printing it", () => {
  const target = fileURLToPath(new URL("./activity.json", import.meta.url));
  const before = fs.readFileSync(target);
  const r = entry({ ACTIVITY_TOKEN: "FAKE_tok\nen_abc", ACTIVITY_PROJECTS: '{"exclude":[],"projects":{}}' });
  assert.equal(r.stdout, "");
  assert.equal(r.stderr, "ACTIVITY_TOKEN has invalid characters\n");
  assert.equal(r.status, 1);
  assert.ok(!r.stderr.includes("FAKE_tok"));
  assert.deepEqual(fs.readFileSync(target), before);
});

test("the query asks only for fields the summary uses", () => {
  for (const word of ["message", "committedDate", "authoredDate", "pushedAt", "oid", "refs(", "email"]) {
    for (const query of [REPOS, COUNTS, TREES]) assert.ok(!query.includes(word), word);
  }
});

// A temp folder holding the tracked part of the test config, as run() expects next to the script.
const dirs = [];
after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "code-activity-"));
  dirs.push(dir);
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ since: config.since, kinds: config.kinds }));
  return dir;
}

// The private part of the test config, as ACTIVITY_PROJECTS text.
const projects = JSON.stringify({ exclude: config.exclude, projects: config.projects });

// Serves the repos in `data` through the offline GitHub, with `files` as the manifest answers;
// or fails the first request with `status`.
const serve = (data, status = 200, files) =>
  github(data ? data.viewer.repositories.nodes : [], { files, statuses: status === 200 ? [] : [status] }).fn;

const file = (dir) => path.join(dir, "activity.json");

test("run writes activity.json when none exists", async () => {
  const dir = tempDir();
  const result = await run({ token: "tok", projects, dir, today: "2026-12-03", fetchFn: serve(response(named())) });
  assert.equal(result, "updated");
  const text = fs.readFileSync(file(dir), "utf8");
  assert.equal(text, JSON.stringify(summarize(response(named()), config, "2026-12-03"), null, 2) + "\n");
});

test("run reports unchanged and leaves the file byte-identical on a later date with the same data", async () => {
  const dir = tempDir();
  await run({ token: "tok", projects, dir, today: "2026-12-03", fetchFn: serve(response(named())) });
  const before = fs.readFileSync(file(dir));
  const result = await run({ token: "tok", projects, dir, today: "2026-12-04", fetchFn: serve(response(named())) });
  assert.equal(result, "unchanged");
  assert.deepEqual(fs.readFileSync(file(dir)), before);
});

test("run rewrites the file with the new date when content changes", async () => {
  const dir = tempDir();
  await run({ token: "tok", projects, dir, today: "2026-12-03", fetchFn: serve(response(named())) });
  const more = response([repo("alpha", { all: 11, mine: 11 }), repo("beta"), repo("gamma")]);
  const result = await run({ token: "tok", projects, dir, today: "2026-12-04", fetchFn: serve(more) });
  assert.equal(result, "updated");
  const out = JSON.parse(fs.readFileSync(file(dir), "utf8"));
  assert.equal(out.generated, "2026-12-04");
  assert.equal(out.totals.commits, 31);
});

test("run end to end publishes tools", async () => {
  const dir = tempDir();
  const data = response([
    withTree("alpha", ["package.json", "Dockerfile"]),
    withTree("beta", ["web/package.json"]),
    withTree("gamma", ["README.md"]),
  ]);
  const files = {
    f0: blob('{"dependencies":{"react":"1","secret-thing-lib":"1"}}'),
    f1: blob('{"devDependencies":{"react":"1","vitest":"1"}}'),
  };
  await run({ token: "tok", projects, dir, today: "2026-12-03", fetchFn: serve(data, 200, files) });
  const out = JSON.parse(fs.readFileSync(file(dir), "utf8"));
  assert.deepEqual(out.tools, [
    { name: "React", group: "Front end", projects: 2 },
    { name: "Docker", group: "Build and deploy", projects: 1 },
    { name: "Vitest", group: "Testing", projects: 1 },
  ]);
  assert.ok(!fs.readFileSync(file(dir), "utf8").includes("secret-thing"));
});

test("run leaves the existing file untouched when the fetch fails", async () => {
  const dir = tempDir();
  fs.writeFileSync(file(dir), "last good\n");
  await assert.rejects(run({ token: "tok", projects, dir, today: "2026-12-04", fetchFn: serve(null, 500) }), /500/);
  assert.equal(fs.readFileSync(file(dir), "utf8"), "last good\n");
});

test("run leaves the existing file untouched when the contract check fails", async () => {
  const dir = tempDir();
  fs.writeFileSync(file(dir), "last good\n");
  const bad = response([repo("alpha", { languages: { "12:30": 1000 } }), repo("beta"), repo("gamma")]);
  await assert.rejects(run({ token: "tok", projects, dir, today: "2026-12-04", fetchFn: serve(bad) }), /C2/);
  assert.equal(fs.readFileSync(file(dir), "utf8"), "last good\n");
});

test("run fails with a fixed message when the private project map is missing or malformed", async () => {
  const map = (name) => ({ exclude: [], projects: { "secret-thing": { name, kind: "Tools" } } });
  const cases = [
    undefined,
    "",
    '{"projects": secret-thing',
    "[]",
    JSON.stringify(map(1)),
    // the extra key alone breaks an otherwise valid map
    JSON.stringify({ ...map("Project A"), extra: 1 }),
    // an extra key on a map value
    JSON.stringify({ exclude: [], projects: { "secret-thing": { name: "Project A", kind: "Tools", repo: "x" } } }),
  ];
  for (const text of cases) {
    const dir = tempDir();
    fs.writeFileSync(file(dir), "last good\n");
    const { fn, calls } = github(named());
    await assert.rejects(run({ token: "tok", projects: text, dir, today: "2026-12-04", fetchFn: fn }), (e) => {
      assert.equal(e.message, "ACTIVITY_PROJECTS is missing or malformed");
      assert.ok(!e.message.includes("secret-thing"));
      return true;
    });
    assert.equal(calls.length, 0);
    assert.equal(fs.readFileSync(file(dir), "utf8"), "last good\n");
  }
});

const committed = new URL("./activity.json", import.meta.url);
test("committed activity.json passes the contract and uses placeholder labels for private projects", { skip: !fs.existsSync(committed) }, () => {
  const a = JSON.parse(fs.readFileSync(committed, "utf8"));
  // The tracked config holds no projects; the file's own project entries stand in for the private map.
  const tracked = JSON.parse(fs.readFileSync(new URL("./config.json", import.meta.url), "utf8"));
  const real = {
    ...tracked,
    exclude: [],
    projects: Object.fromEntries(a.projects.map((p, i) => [`repo-${i}`, { name: p.name, kind: p.kind }])),
  };
  // Language names are taken from the file itself and are not checked here.
  const langs = [...a.languages, ...a.languages90d.shares, ...a.projects.flatMap((p) => p.languages)].map((e) => e.name);
  const data = response([repo("languages", { languages: Object.fromEntries(langs.map((n) => [n, 1])) })]);
  checkContract(a, real, data);
  for (const p of a.projects.filter((p) => p.private)) assert.match(p.name, PLACEHOLDER);
});

// Builds the GraphQL tree shape two levels deep; a trailing "/" makes a folder.
function tree(paths) {
  const root = { entries: [] };
  const entry = (list, name, isTree) => {
    let e = list.find((x) => x.name === name);
    if (!e) {
      e = { name, type: isTree ? "tree" : "blob", object: isTree ? { entries: [] } : null };
      list.push(e);
    }
    return e;
  };
  for (const p of paths) {
    const isTree = p.endsWith("/");
    const parts = p.replace(/\/$/, "").split("/");
    if (parts.length === 1) entry(root.entries, parts[0], isTree);
    else entry(entry(root.entries, parts[0], true).object.entries, parts[1], isTree);
  }
  return root;
}

const tools = (paths, manifests = []) => [...repoTools(tree(paths), manifests)].sort();

test("manifestPaths finds dependency files at the root and one folder down", () => {
  const t = tree([
    "package.json",
    "web/package.json",
    "package-lock.json",
    "pyproject.toml",
    "src-tauri/Cargo.toml",
    "requirements-local.txt",
    "tests/requirements.txt",
    "requirements.txt.bak",
    "README.md",
    "docs/",
  ]);
  assert.deepEqual(manifestPaths(t).sort(), [
    "package.json",
    "pyproject.toml",
    "requirements-local.txt",
    "src-tauri/Cargo.toml",
    "tests/requirements.txt",
    "web/package.json",
  ]);
  assert.deepEqual(manifestPaths(null), []);
  assert.deepEqual(manifestPaths({ entries: [{ name: "web", type: "tree", object: null }, { name: "package.json", type: "blob", object: null }] }), ["package.json"]);
});

test("repoTools reads dependencies and devDependencies from package.json", () => {
  const text = JSON.stringify({
    name: "secret-thing",
    dependencies: { react: "^19", "secret-thing-lib": "1" },
    devDependencies: { vitest: "^3" },
    peerDependencies: { jest: "*" },
  });
  assert.deepEqual(tools(["web/package.json"], [{ path: "web/package.json", text }]), ["React", "Vitest"]);
});

test("repoTools reads pyproject.toml arrays and normalises names", () => {
  const text = [
    "[project]",
    'name = "secret-thing"',
    'requires-python = ">=3.12"',
    "dependencies = [",
    '  "psycopg[binary]>=3.2",',
    '  "SQLAlchemy>=2",',
    "]",
    "[project.optional-dependencies]",
    'dev = ["pytest>=8", "secret-thing-lib"]',
  ].join("\n");
  assert.deepEqual(tools(["pyproject.toml"], [{ path: "pyproject.toml", text }]), ["Postgres", "SQLAlchemy", "pytest"]);
});

test("repoTools reads requirements lines and ignores comments", () => {
  const text = "# pytest is run by hand\nbeautifulsoup4==4.12\nRedis==5\nsecret-thing-lib\n";
  assert.deepEqual(tools(["requirements.txt"], [{ path: "requirements.txt", text }]), ["Beautiful Soup", "Redis"]);
});

test("repoTools cuts each line at # before reading words", () => {
  const py = 'dependencies = [\n#  "pytest>=8",\n]\n';
  assert.deepEqual(tools(["pyproject.toml"], [{ path: "pyproject.toml", text: py }]), []);
  const req = 'fastapi  # "pytest"\n';
  assert.deepEqual(tools(["requirements.txt"], [{ path: "requirements.txt", text: req }]), ["FastAPI"]);
});

test("repoTools reads Cargo.toml dependencies", () => {
  const text = '[package]\nname = "secret-thing"\n\n[dependencies]\ntauri = { version = "1" }\nrusqlite = "0.31"\n';
  assert.deepEqual(tools(["src-tauri/Cargo.toml"], [{ path: "src-tauri/Cargo.toml", text }]), ["SQLite", "Tauri"]);
});

test("repoTools finds Docker, GitHub Actions and Caddy from file names", () => {
  assert.deepEqual(tools(["Dockerfile.dev", "deploy/compose.yaml", ".github/workflows/", "deploy/Caddyfile"]), ["Caddy", "Docker", "GitHub Actions"]);
  assert.deepEqual(tools(["deploy/compose.yaml"]), ["Docker"]);
  assert.deepEqual(tools([".github", "workflows/"]), []);
  assert.deepEqual(tools([".github/workflows"]), []);
});

test("repoTools skips a package.json that does not parse, silently", (t) => {
  const log = t.mock.method(console, "log");
  const err = t.mock.method(console, "error");
  assert.deepEqual(tools(["package.json"], [{ path: "package.json", text: '{"dependencies":' }]), []);
  assert.equal(log.mock.callCount() + err.mock.callCount(), 0);
});

test("repoTools never matches prototype keys", () => {
  const text = '{"dependencies":{"__proto__":"1","constructor":"1","toString":"1"}}';
  assert.deepEqual(tools(["package.json"], [{ path: "package.json", text }]), []);
  const req = "__proto__\nconstructor\ntoString\n";
  assert.deepEqual(tools(["requirements.txt"], [{ path: "requirements.txt", text: req }]), []);
});

test("tool allowlist is well formed", () => {
  const group = new Map();
  for (const [key, [name, g]] of Object.entries(TOOLS)) {
    assert.match(key, /^(npm|pypi|cargo|marker):/);
    assert.ok(GROUPS.includes(g), key);
    assert.match(name, /^[A-Za-z0-9 .+-]{1,30}$/);
    assert.equal(group.get(name) ?? g, g, name);
    group.set(name, g);
    if (key.startsWith("pypi:")) assert.equal(key, `pypi:${key.slice(5).toLowerCase().replace(/[-_.]+/g, "-")}`);
  }
  assert.equal(group.size, 27);
  assert.deepEqual(GROUPS, ["Front end", "Back end", "Data", "Testing", "Build and deploy"]);
});
