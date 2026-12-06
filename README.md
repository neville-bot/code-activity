# code-activity

A small summary of what I code in my free time. Most of my projects live in private repos, so a web page cannot read them directly. Once a night a GitHub Actions job runs `activity.mjs` with a read-only token, adds up my commits, languages and the frameworks and tools my projects use, and commits one file, `activity.json`, holding totals and shares only. My portfolio site reads that file.

The summary only sees work that has been pushed to GitHub. Commits that exist only on my machine are not counted until I push them.

Outside contributions (pull requests) are not accepted.

## What `activity.json` holds

Read it at:

```
https://raw.githubusercontent.com/neville-bot/code-activity/main/activity.json
```

GitHub serves it with `access-control-allow-origin: *`, so a browser on any site can fetch it, and with `cache-control: max-age=300`, so a new version can take about 5 minutes to show up. It is served as `text/plain`; parse it as JSON anyway.

Top-level keys: `schema`, `generated`, `since`, `totals`, `languages`, `languages90d`, `kinds`, `projects`, `tools`. Before every write the script checks keys, types, dates, ranges, sums, sort order and the allowed strings, and refuses to write a file that breaks any of them. What the numbers mean (how commits are counted, how the 90-day mix is weighted, which language is a project's main one) is covered by the tests.

- **Keys.** Exactly these keys at every level. `schema` goes up only on a breaking change; readers should ignore keys they do not know.
- **Dates.** `generated` and `since` are `YYYY-MM-DD` dates (UTC). No other date or time appears in the file. `generated` is the day the content last changed.
- **Commits.** `commits` counts my commits on each repo's default branch since `since`. `commits90d` is the same count over the last 90 days. Both are whole numbers, 0 or more.
- **Shares.** Each `share` is a fraction from 0 to 1, rounded to 3 decimals. Shares are of the code in the counted repos as it is today, by byte size as GitHub measures it. Each list adds up to 1, give or take rounding. Languages under 1% are folded into one `"Other"` entry at the end, which is present only when it rounds above 0. Lists are sorted largest first, then by name.
- **Last 90 days.** `languages90d` is an estimate, and says so (`"estimate": true` plus a fixed `basis` sentence): each project's current language mix, weighted by its commits in the last 90 days. Its `shares` list is empty when there were no commits in that window.
- **Projects.** `projects` lists only the repos named in the project map that pass the counting rules below, sorted by commits. Private projects appear under a placeholder label such as `Sports data A`; public ones under their name. Each entry has that label, a kind, whether the repo is private, its main language, its language shares and its commit counts.
- **Kinds.** `kinds` adds up `projects` by kind, so its sums can be lower than `totals`.
- **Tools.** Each entry in `tools` is a display name, a group (Front end, Back end, Data, Testing, Build and deploy) and how many counted repos use it (1 or more). Tools are found from `package.json` (dependencies and devDependencies), `pyproject.toml`, `requirements*.txt` and `Cargo.toml`, plus Dockerfiles and compose files, a `.github/workflows` folder and a `Caddyfile`, at the repo root or one folder down, on the default branch. Only names on the fixed list in `activity.mjs` are published. Sorted by count, then by name.
- **Strings.** Every piece of text in the file is a label from the project map, a kind from the `kinds` list in `config.json`, a language name from GitHub, `"Other"`, a tool or group name from that list, the fixed `basis` sentence, or one of the two dates. That is what stops any other repo name from getting in.

## What is never published

Commit messages, file names, branch names, the name of any private repo, the name of any repo that is not in the project map, the name of any dependency that is not on the tool list, and which repo uses which tool. Repos outside the map still add to `totals`, `languages`, `languages90d` and `tools`, but their names appear nowhere: not in the file, not in the job log.

`activity.json` holds no times. This repo's own git history shows the date and time of each commit made to this repo (the nightly job's and mine), and nothing about work in other repos.

The job log is public too. On success the script prints `activity.json updated` or `activity.json unchanged` and one totals line. On failure it prints a short reason, such as an HTTP status or a GraphQL error type, and the step, and never the token, the project map or an error message from GitHub.

## How repos are counted

A repo counts when all of these hold:

1. I own it, and it is not a fork and not archived.
2. It is not listed in `exclude` in the project map (which is private and not published).
3. It has a default branch on GitHub with at least one commit by me since `since`.
4. GitHub recognises some code in it (its language total is above zero).
5. I wrote at least half of the default-branch commits since `since`. This leaves out projects I copied from someone else.

Limits:

- Only each repo's default branch on GitHub is read. Work on other branches, and work that has not been pushed, is not counted.
- Languages are measured in bytes, not lines.
- Tools are found only in the listed files, at the root or one folder down. Versions are not read.
- The 90-day language mix is an estimate, as described above.
- A commit is mine when GitHub links its author email to my account. Commits made under an email that is not linked to the account are not counted.

## The project map

Which repos are listed, under what label and kind, lives in a private map with this shape:

```
{ "exclude": [...], "projects": { "<repo name>": { "name": "<label>", "kind": "<kind from config.json>" } } }
```

Locally it is kept in `projects.private.json`, which git ignores. For the job it is stored as the Actions secret `ACTIVITY_PROJECTS`. If the map is missing or not in this shape, the script fails with `ACTIVITY_PROJECTS is missing or malformed` and never prints the map. Private labels must look like `Sports data A` (words, a space, one capital letter). A label that equals or contains the name of a private repo, ignoring case and punctuation, fails the checks and nothing is written. The name is matched on whole words and also with its spaces and punctuation removed, so a private repo named like a word used in a label also fails the check.

## The token

The job reads my repos with a fine-grained personal access token stored as the Actions secret `ACTIVITY_TOKEN`:

- Resource owner: my account. Repository access: only select repositories, the ones in the project map.
- Repository permissions: Contents read-only and Metadata read-only. Nothing else, and no account permissions.
- Expires after 366 days.

A new project means adding its repo to the token's repository list and to the project map. Both secrets are only given to the step that runs the script. Pushing the updated file uses the workflow's own `GITHUB_TOKEN`.

To update the map secret after editing `projects.private.json`:

```
jq -c . projects.private.json | gh secret set ACTIVITY_PROJECTS -R neville-bot/code-activity
```

When the token expires, GitHub answers with HTTP 401, the script exits with an error, the job fails and GitHub emails me. The last good `activity.json` stays published with its old `generated` date. To renew, open the token's settings page on GitHub, choose "Regenerate token", then store the new one:

```
gh secret set ACTIVITY_TOKEN -R neville-bot/code-activity
```

The job also fails, and keeps the last file, on any other HTTP error, any GraphQL error, a reply that is not JSON, a reply whose repos do not match the ones asked for, a token with invalid characters, a missing or malformed project map, more than 100 repos, more than 100 dependency files, a repo from the project map missing from GitHub's answer, no repo passing the rules, or a file that breaks the rules above. A 502, 503 or 504 is retried once after a few seconds. Every error names the step that failed (`id`, `repos`, `counts N`, `trees N`, `files N`), never a repo.

## Running it locally

Node 24, no dependencies. Tests run offline:

```
node --test
```

A real run, using the map file and the token from a logged-in GitHub CLI:

```
ACTIVITY_PROJECTS="$(jq -c . projects.private.json)" ACTIVITY_TOKEN=$(gh auth token) node activity.mjs
```

A local run with the GitHub CLI's token sees every private repo, so its totals can differ from the job's. Do not commit a locally generated `activity.json`; the nightly job publishes it.

A run makes many small requests to GitHub: one for the account, one listing the repos and their languages, then commit counts in requests of five repos, top two folder levels of counted repos in requests of five, and the dependency files found in counted repos in requests of five (skipped when there are none). With 11 repos that is about 11 requests.

The file is only rewritten when something other than `generated` changed.

## Schedule

The workflow `.github/workflows/nightly.yml` runs every day at 09:17 UTC and can also be started by hand. It runs the tests, runs the script, and commits `activity.json` only if it changed.

GitHub turns off scheduled workflows in a public repo after 60 days with no activity in the repo. To turn it back on:

```
gh workflow enable nightly.yml -R neville-bot/code-activity
```
