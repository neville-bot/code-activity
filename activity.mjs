import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const BASIS ="Each project's current language mix, weighted by its commits in the last 90 days.";
const DATE = /^\d{4}-\d{2}-\d{2}$/;
// A private project's label: words, a space, one capital letter (e.g. "Sports data A").
export const PLACEHOLDER = /^[A-Z][A-Za-z ]* [A-Z]$/;

// Turns the GraphQL response into the public summary (spec counting rules 1-5).
// Forks and archived repos are filtered out by the query (rule 1).
export function summarize(data, config, today) {
  const { pageInfo, nodes } = data.viewer.repositories;
  // ponytail: 100-repo ceiling; add cursor paging if the account passes 100 owned non-fork repos.
  if (pageInfo.hasNextPage) throw new Error("more than 100 repos; paging is not supported");

  const names = new Set(nodes.map((n) => n.name));
  // Count only: the names are private.
  const missing = Object.keys(config.projects).filter((name) => !names.has(name));
  if (missing.length) throw new Error(`configured repos missing: ${missing.length}`);

  // ponytail: commits under emails not linked to the account are not counted (rule 5 and totals);
  // add the email to the account or switch to author.emails from a secret.
  const counted = nodes.filter((n) => {
    if (config.exclude.includes(n.name)) return false;
    const t = n.defaultBranchRef?.target;
    if (!t || t.mine.totalCount === 0) return false;
    if (n.languages.edges.reduce((s, e) => s + e.size, 0) === 0) return false;
    return t.mine.totalCount * 2 >= t.all.totalCount;
  });
  if (counted.length === 0) throw new Error("no repo counts");

  const sum = (key) => counted.reduce((s, n) => s + n.defaultBranchRef.target[key].totalCount, 0);
  const bytes = new Map();
  const recent = new Map();
  for (const n of counted) {
    const size = n.languages.edges.reduce((s, e) => s + e.size, 0);
    const commits = n.defaultBranchRef.target.recent.totalCount;
    for (const e of n.languages.edges) {
      add(bytes, e.node.name, e.size);
      // ponytail: estimate from the current mix; the exact version needs per-commit file stats
      // (one REST call per commit), add only if the estimate misleads.
      add(recent, e.node.name, (e.size / size) * commits);
    }
  }

  // Only config-named repos are listed; unnamed counted repos stay in totals and shares alone.
  const projects = counted
    .filter((n) => Object.hasOwn(config.projects, n.name))
    .map((n) => {
      const { name, kind } = config.projects[n.name];
      const t = n.defaultBranchRef.target;
      const main = [...n.languages.edges].sort((a, b) => b.size - a.size || cmp(a.node.name, b.node.name))[0];
      return {
        name,
        kind,
        private: n.isPrivate,
        mainLanguage: main.node.name,
        languages: shares(new Map(n.languages.edges.map((e) => [e.node.name, e.size]))),
        commits: t.mine.totalCount,
        commits90d: t.recent.totalCount,
      };
    })
    .sort((a, b) => b.commits - a.commits || cmp(a.name, b.name));

  const byKind = new Map();
  for (const p of projects) {
    const k = byKind.get(p.kind) ?? { kind: p.kind, projects: 0, commits: 0, commits90d: 0 };
    k.projects += 1;
    k.commits += p.commits;
    k.commits90d += p.commits90d;
    byKind.set(p.kind, k);
  }
  const kinds = [...byKind.values()].sort((a, b) => b.commits - a.commits || cmp(a.kind, b.kind));

  return {
    schema: 1,
    generated: today,
    since: config.since,
    totals: { projects: counted.length, commits: sum("mine"), commits90d: sum("recent") },
    languages: shares(bytes),
    languages90d: {
      estimate: true,
      basis: BASIS,
      shares: shares(recent),
    },
    kinds,
    projects,
  };
}

// Throws on any contract C1-C8 break. Messages name the rule and a path, never a value
// (a bad value could be a private repo name).
export function checkContract(a, config, data) {
  const fail = (rule, at) => {
    throw new Error(`contract ${rule} broken at ${at}`);
  };
  // Exact keys in the contract's order; checked before any key is used in a path.
  const keys = (o, want, at) => {
    if (!o || typeof o !== "object" || Array.isArray(o) || Object.keys(o).join("\n") !== want.join("\n")) fail("C1", at);
  };
  const list = (v, at) => {
    if (!Array.isArray(v)) fail("C1", at);
    return v;
  };
  const count = (v, at) => {
    if (!Number.isInteger(v) || v < 0) fail("C3", at);
  };
  const shareList = (v, at, mayBeEmpty = false) => {
    list(v, at).forEach((e, i) => {
      keys(e, ["name", "share"], `${at}.${i}`);
      if (typeof e.name !== "string" || typeof e.share !== "number" || !(e.share >= 0 && e.share <= 1)) fail("C4", `${at}.${i}`);
      if (Math.round(e.share * 1000) / 1000 !== e.share) fail("C4", `${at}.${i}`);
      // "Other" only last and above 0; named entries are >= 0.01 (smaller ones fold) and sorted by share desc, then name.
      if (e.name === "Other") {
        if (i !== v.length - 1 || e.share <= 0) fail("C4", `${at}.${i}`);
      } else if (e.share < 0.01 || (i > 0 && (v[i - 1].share < e.share || (v[i - 1].share === e.share && cmp(v[i - 1].name, e.name) > 0)))) {
        fail("C4", `${at}.${i}`);
      }
    });
    // + 1 covers a dropped "Other" under 0.0005; 1e-9 is float noise at the boundary (|0.999 - 1| is just above 0.001).
    if (v.length === 0 ? !mayBeEmpty : Math.abs(v.reduce((s, e) => s + e.share, 0) - 1) > 0.0005 * (v.length + 1) + 1e-9) fail("C4", at);
  };

  keys(a, ["schema", "generated", "since", "totals", "languages", "languages90d", "kinds", "projects"], "top");
  if (a.schema !== 1) fail("C1", "schema");
  for (const k of ["generated", "since"]) if (typeof a[k] !== "string" || !DATE.test(a[k])) fail("C2", k);
  keys(a.totals, ["projects", "commits", "commits90d"], "totals");
  for (const k of Object.keys(a.totals)) count(a.totals[k], `totals.${k}`);
  shareList(a.languages, "languages");
  keys(a.languages90d, ["estimate", "basis", "shares"], "languages90d");
  if (a.languages90d.estimate !== true || a.languages90d.basis !== BASIS) fail("C5", "languages90d");
  shareList(a.languages90d.shares, "languages90d.shares", a.totals.commits90d === 0);

  const names = new Set(Object.values(config.projects).map((p) => p.name));
  const kinds = new Set(config.kinds); // from the tracked config, so a typo'd kind in the map fails C6
  // Lower case, every run of non-alphanumerics one space, so "Secret thing A" holds "secret-thing" as whole words.
  const words = (s) => ` ${s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;
  // Equality is the special case of containment; a repo's old display name cannot be known here, so the label shape is the other half of the guard.
  const privateRepos = data.viewer.repositories.nodes.filter((n) => n.isPrivate).map((n) => words(n.name));
  // Same names with spaces and punctuation removed, so "Secret Thing A" holds "SecretThing" and "Secretthing A" holds "secret-thing".
  const strip = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const strippedRepos = data.viewer.repositories.nodes.filter((n) => n.isPrivate).map((n) => strip(n.name)).filter(Boolean);
  // Sorted by commits descending, then name ascending (C6, C7).
  const after = (prev, cur, key) => prev.commits > cur.commits || (prev.commits === cur.commits && cmp(prev[key], cur[key]) <= 0);
  list(a.kinds, "kinds").forEach((k, i) => {
    keys(k, ["kind", "projects", "commits", "commits90d"], `kinds.${i}`);
    for (const f of ["projects", "commits", "commits90d"]) count(k[f], `kinds.${i}.${f}`);
    if (i > 0 && !after(a.kinds[i - 1], k, "kind")) fail("C7", `kinds.${i}`);
  });
  list(a.projects, "projects").forEach((p, i) => {
    const at = `projects.${i}`;
    keys(p, ["name", "kind", "private", "mainLanguage", "languages", "commits", "commits90d"], at);
    if (!names.has(p.name) || !kinds.has(p.kind) || typeof p.private !== "boolean") fail("C6", at);
    if (p.private && !PLACEHOLDER.test(p.name)) fail("C6", at);
    if (privateRepos.some((r) => r.trim() && words(p.name).includes(r))) fail("C6", at);
    if (strippedRepos.some((r) => strip(p.name).includes(r))) fail("C6", at);
    if (typeof p.mainLanguage !== "string" || p.mainLanguage === "Other") fail("C6", `${at}.mainLanguage`);
    shareList(p.languages, `${at}.languages`);
    count(p.commits, `${at}.commits`);
    count(p.commits90d, `${at}.commits90d`);
    if (i > 0 && !after(a.projects[i - 1], p, "name")) fail("C6", at);
  });

  // C8: every string outside the two dates is on the allowlist; languages from every repo, counted or not.
  const allowed = new Set([...names, ...kinds, "Other", BASIS]);
  for (const n of data.viewer.repositories.nodes) for (const e of n.languages.edges) allowed.add(e.node.name);
  const walk = (v, at) => {
    if (typeof v === "string") {
      if (/\d:\d\d|\d{4}-\d\d-\d\d/.test(v)) fail("C2", at);
      if (!allowed.has(v)) fail("C8", at);
    } else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) walk(x, `${at}.${k}`);
    }
  };
  const { generated, since, ...rest } = a;
  walk(rest, "top");

  // C7: each kind is the count and sums of its projects; after C8 so every kind name is known.
  a.kinds.forEach((k, i) => {
    const ps = a.projects.filter((p) => p.kind === k.kind);
    const sum = (f) => ps.reduce((s, p) => s + p[f], 0);
    if (k.projects < 1 || k.projects !== ps.length || k.commits !== sum("commits") || k.commits90d !== sum("commits90d")) fail("C7", `kinds.${i}`);
  });
  if (a.kinds.reduce((s, k) => s + k.projects, 0) !== a.projects.length) fail("C7", "kinds");
}

// Only what summarize reads; no messages, dates, emails or refs.
export const QUERY = `query ($me: ID!, $start: GitTimestamp!, $recent: GitTimestamp!) {
  viewer {
    repositories(ownerAffiliations: OWNER, isFork: false, isArchived: false, first: 100) {
      pageInfo { hasNextPage }
      nodes {
        name
        isPrivate
        languages(first: 100) { edges { size node { name } } }
        defaultBranchRef {
          target {
            ... on Commit {
              all: history(since: $start) { totalCount }
              mine: history(since: $start, author: {id: $me}) { totalCount }
              recent: history(since: $recent, author: {id: $me}) { totalCount }
            }
          }
        }
      }
    }
  }
}`;

// Two requests: the account node ID (needed by the author filter, never stored), then QUERY.
// ponytail: no retry; a failed night keeps the last good file and the next run retries.
// Add one retry if failures show up in practice.
export async function fetchData(token, since, today, fetchFn) {
  // Printable non-space ASCII only; undici would quote a bad header value in its error.
  if (typeof token !== "string" || !/^[\x21-\x7E]+$/.test(token)) throw new Error("ACTIVITY_TOKEN has invalid characters");
  const post = async (query, variables) => {
    const res = await fetchFn("https://api.github.com/graphql", {
      method: "POST",
      headers: { authorization: `bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(variables ? { query, variables } : { query }),
    });
    // Status and error types only: bodies and error messages can quote private repo names.
    if (!res.ok) throw new Error(`GitHub API HTTP ${res.status}`);
    let body;
    try {
      body = await res.json();
    } catch {
      throw new Error("GitHub API returned non-JSON"); // the parse error quotes the body
    }
    // Any error fails the run, even with partial data.
    if (body.errors?.length) {
      throw new Error(`GitHub API errors: ${body.errors.map((e) => e.type ?? e.extensions?.code ?? "UNKNOWN").join(", ")}`);
    }
    return body.data;
  };
  const me = (await post("query { viewer { id } }")).viewer.id;
  const ago = new Date(Date.parse(`${today}T00:00:00Z`) - 90 * 86400000).toISOString().slice(0, 10);
  const recent = ago > since ? ago : since; // YYYY-MM-DD compares as text
  return post(QUERY, { me, start: `${since}T00:00:00Z`, recent: `${recent}T00:00:00Z` });
}

// Any failure throws before the write, so the last good file stays.
// The file changes only when content does; `generated` alone never rewrites it.
export async function run({ token, projects, dir, today, fetchFn }) {
  const config = { ...JSON.parse(readFileSync(join(dir, "config.json"), "utf8")), ...projectMap(projects) };
  const data = await fetchData(token, config.since, today, fetchFn);
  const activity = summarize(data, config, today);
  checkContract(activity, config, data);
  const file = join(dir, "activity.json");
  const strip = ({ generated, ...rest }) => JSON.stringify(rest);
  let old = null;
  try {
    old = JSON.parse(readFileSync(file, "utf8"));
  } catch {} // missing or unparseable: treat as changed
  if (old && strip(old) === strip(activity)) return "unchanged";
  writeFileSync(file, JSON.stringify(activity, null, 2) + "\n");
  return "updated";
}

// The private repo-to-project map: exactly { exclude: [string], projects: { repo: { name, kind } } }.
// One fixed message for every failure; a parse error's own message would quote the input.
function projectMap(text) {
  const fail = () => {
    throw new Error("ACTIVITY_PROJECTS is missing or malformed");
  };
  const plain = (o) => o !== null && typeof o === "object" && !Array.isArray(o);
  let m;
  try {
    m = JSON.parse(text);
  } catch {
    fail();
  }
  if (!plain(m) || Object.keys(m).sort().join() !== "exclude,projects") fail();
  if (!Array.isArray(m.exclude) || !m.exclude.every((x) => typeof x === "string") || !plain(m.projects)) fail();
  for (const p of Object.values(m.projects)) {
    if (!plain(p) || Object.keys(p).sort().join() !== "kind,name" || typeof p.name !== "string" || typeof p.kind !== "string") fail();
  }
  return { exclude: m.exclude, projects: m.projects };
}

// Prints only the outcome, totals and error.message: Actions logs are public.
if (import.meta.main) {
  try {
    const token = process.env.ACTIVITY_TOKEN;
    if (!token) throw new Error("ACTIVITY_TOKEN is not set");
    const dir = dirname(fileURLToPath(import.meta.url));
    const today = new Date().toISOString().slice(0, 10);
    console.log(`activity.json ${await run({ token, projects: process.env.ACTIVITY_PROJECTS, dir, today, fetchFn: fetch })}`);
    const { totals: t } = JSON.parse(readFileSync(join(dir, "activity.json"), "utf8"));
    console.log(`totals: ${t.projects} projects, ${t.commits} commits, ${t.commits90d} in the last 90 days`);
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}

function add(map, key, value) {
  map.set(key, (map.get(key) ?? 0) + value);
}

function cmp(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// name -> weight into [{name, share}] per C4: sorted by rounded share then name, under 1% folded into a last "Other".
function shares(weights) {
  const total = [...weights.values()].reduce((s, w) => s + w, 0);
  if (total === 0) return [];
  const round = (x) => Math.round(x * 1000) / 1000;
  let other = 0;
  const out = [];
  for (const [name, w] of weights) {
    if (w / total < 0.01) other += w / total;
    else out.push({ name, share: round(w / total) });
  }
  out.sort((a, b) => b.share - a.share || cmp(a.name, b.name));
  if (round(other) > 0) out.push({ name: "Other", share: round(other) });
  return out;
}
