import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checkContract, fetchData, PLACEHOLDER, QUERY, run, summarize } from "./activity.mjs";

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
  } = opts;
  return {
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
          },
        },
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
  assert.deepEqual(Object.keys(out), ["schema", "generated", "since", "totals", "languages", "languages90d", "kinds", "projects"]);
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

// A valid summary to break one thing at a time; secret-thing counts but is unnamed.
function contractCase() {
  const data = response([
    repo("alpha", { languages: { JavaScript: 900, CSS: 100 }, recent: 3 }),
    repo("beta"),
    repo("gamma", { languages: { Go: 1000 } }),
    repo("secret-thing", { languages: { Rust: 500 } }),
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

// Records calls; answers the id request, then the main query (or a forced failure).
function stubFetch({ status = 200, errors } = {}) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const first = calls.length === 1;
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () =>
        errors ? { errors } : { data: first ? { viewer: { id: "ME" } } : response([repo("alpha")]) },
    };
  };
  return { fn, calls };
}

test("fetchData posts twice to the GraphQL endpoint with a bearer token", async () => {
  const { fn, calls } = stubFetch();
  const data = await fetchData("tok-123", "2025-09-01", "2026-12-03", fn);
  assert.equal(calls.length, 2);
  for (const c of calls) {
    assert.equal(c.url, "https://api.github.com/graphql");
    assert.equal(c.init.method, "POST");
    assert.equal(c.init.headers.authorization, "bearer tok-123");
    assert.equal(c.init.headers["content-type"], "application/json");
  }
  assert.equal(calls[0].body.query, "query { viewer { id } }");
  assert.equal(calls[1].body.query, QUERY);
  assert.deepEqual(data, response([repo("alpha")]));
});

test("fetchData sends the account id, the start date and the 90-day date as variables", async () => {
  const { fn, calls } = stubFetch();
  await fetchData("tok-123", "2025-09-01", "2026-12-03", fn);
  assert.deepEqual(calls[1].body.variables, {
    me: "ME",
    start: "2025-09-01T00:00:00Z",
    recent: "2026-09-04T00:00:00Z",
  });
});

test("fetchData throws with only the HTTP status on a non-2xx response", async () => {
  const { fn } = stubFetch({ status: 401 });
  await assert.rejects(fetchData("tok-123", "2025-09-01", "2026-12-03", fn), (e) => {
    assert.match(e.message, /401/);
    assert.ok(!e.message.includes("tok-123"));
    return true;
  });
});

test("fetchData throws with only the error types when GraphQL returns errors", async () => {
  const { fn } = stubFetch({ errors: [{ type: "NOT_FOUND", message: "Could not resolve secret-thing" }] });
  await assert.rejects(fetchData("tok-123", "2025-09-01", "2026-12-03", fn), (e) => {
    assert.match(e.message, /NOT_FOUND/);
    assert.ok(!e.message.includes("secret-thing"));
    assert.ok(!e.message.includes("tok-123"));
    return true;
  });
});

// Answers each call with the next reply in the list.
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
    const { fn, calls } = stubFetch();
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
    assert.equal(e.message, "GitHub API returned non-JSON");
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

test("fetchData starts the 90-day window no earlier than since", async () => {
  const { fn, calls } = replies(idReply, { data: response([repo("alpha")]) });
  await fetchData("tok-123", "2026-11-01", "2026-12-03", fn);
  assert.equal(calls[1].body.variables.recent, "2026-11-01T00:00:00Z");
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
    assert.ok(!QUERY.includes(word), word);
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

// Serves the id request, then `data`; or fails every request with `status`.
const serve = (data, status = 200) => async (url, init) => ({
  ok: status === 200,
  status,
  json: async () => ({ data: JSON.parse(init.body).variables ? data : { viewer: { id: "ME" } } }),
});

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

test("run leaves the existing file untouched when the fetch fails", async () => {
  const dir = tempDir();
  fs.writeFileSync(file(dir), "last good\n");
  await assert.rejects(run({ token: "tok", projects, dir, today: "2026-12-04", fetchFn: serve(null, 502) }), /502/);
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
    const { fn, calls } = stubFetch();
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
