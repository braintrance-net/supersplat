# Upstream Sync Process

How this fork stays in sync with [playcanvas/supersplat](https://github.com/playcanvas/supersplat)
while preserving the Braintrance customizations.

## Branch model

| Branch | Role |
| --- | --- |
| `main` | Pristine mirror of upstream `playcanvas/supersplat:main`. No fork changes live here. It is the repo's **default branch**. |
| `sync` | Integration branch. Carries **all** Braintrance customizations (iframe integration, annotations, view manager, render sub-panel, reveal effect, light theme) and is where each upstream release is merged and verified. |
| `braintrance` | The released fork. Updated from `sync` once a sync has been verified. |

Ancestry today: `main ⊆ sync` and `main ⊆ braintrance`. The intended flow of changes is:

```
upstream/main  ──►  main (mirror)  ──►  sync (merge + verify)  ──►  braintrance (release)
```

## Automated part: `.github/workflows/sync-upstream.yml`

The workflow starts with a mirror update, then integrates and verifies the fork:

1. **sync** merges `upstream/main` into `main` and pushes it (keeping the mirror current).
2. **land**, whenever `braintrance` is missing anything on `main`:
   1. merges `main` into a copy of `braintrance`;
   2. if git stops on conflicts, a Codex agent resolves them (`.github/sync/resolve-prompt.md`), keeping
      upstream's change and re-applying the fork's on top;
   3. commits, then refuses the result (`scope-check.sh`) if the agent edited anything outside
      `src/`, `static/` and `package.json`, left conflict markers, or added `@ts-ignore`/`eslint-disable`;
   4. runs the verification block below plus a browser smoke test (`gates.sh`, `smoke.mjs`); on failure
      the agent gets one attempt to fix it (`fix-prompt.md`) and the checks run again;
   5. checks the fork survived (`fork-guard.mjs`): every fork-only file and every string in
      `fork-markers.json` must still be there, and every line the fork added that no longer appears
      verbatim is listed;
   6. a second, read-only agent reviews that list and the resolving agent's edits and answers `merge`
      or `hold` (`review-prompt.md`);
   7. opens a `sync-upstream-<date>` PR into `braintrance` with all of the above, and on `merge`
      fast-forwards `braintrance` to it, which marks the PR merged. Anything else leaves the PR open
      with the `sync-needs-human` label. Older open sync PRs are closed as superseded.
   8. posts to the Slack alert channel whether the PR landed, was held, or the run failed, together
      with features, fixes and maintenance changes from the candidate's actual diff against the
      previously released fork. The read-only reviewer supplies descriptions with changed-file
      evidence. The PR includes those notes and complete incoming commit/file inventories; the
      unabridged report is also saved as the `sync-changes` workflow artifact. Long Slack summaries
      explicitly link to the full report. If review notes are unavailable, the report says so and
      preserves the complete inventories rather than guessing features. A held sync describes
      proposed changes; landing on `braintrance` does not itself verify deployment in Lookleft.

Each step is its own job, so that nothing the merged tree runs can reach a key or the verdict:

| Job | Holds | Runs the tree's code |
| --- | --- | --- |
| `resolve`, `fix`, `review` | `CODEX_AUTH_JSON` | no (`npm ci --ignore-scripts` only) |
| `check`, `recheck` (`sync-check.yml`) | nothing; read-only token | yes: install, build, lint, smoke |
| `sync` | `BT_GITHUB_TOKEN` for git pushes | no; git merge and push only |
| `persist-*` | `CODEX_AUTH_JSON`; contents-write job token | no; authenticated ciphertext storage only |
| `land` | `BT_GITHUB_TOKEN` for git pushes; job token for PR operations | no; recomputes the scope check and fork guard itself |
| `notify` | `SLACK_ALERTS_BOT_TOKEN` | no |

The merge travels between jobs as a git bundle and is matched against the commit id each job reports.

Lockfile regeneration in both `resolve` and `fix` uses npm **11.17.0** via `relock.sh`,
independent of the npm bundled with Node 22. npm 10 can drop Rollup's `libc` metadata.
After regeneration, `check-lock-platforms.mjs` compares the fork and upstream lockfiles
(and the pre-regeneration merge when parseable) against the result. For unchanged package
artifacts, existing `os`, `cpu`, and `libc` constraints must remain intact. Dependency removal
and upgrades are allowed; an unexpected metadata change fails before the candidate is committed.
Run `node --test .github/sync/test-lock-platforms.mjs` to check this guard.


Known limits, accepted:

- The checks prove a well-meaning tree works; they do not defend against a malicious dependency. Its
  install script runs in `check` and could stub the checks out. That is the trust the CI and Vercel
  builds already place in upstream's dependencies; the fork guard and review read the merge itself
  and are unaffected.
- If upstream moves a file that `fork-markers.json` names, the guard fails and the sync is held for a
  human, who should move the marker entry.
- The agent signs in with a ChatGPT login, not an API key, so the token sits in a file its own
  commands can read; a prompt injection in upstream's code could have it copy the token out.
  `leak-check.sh` fails the job, before anything is committed or uploaded, if the token appears
  verbatim in the work tree or the agent's output; an encoded copy would get past it.

The checks and prompts are read from the workflow's own commit on `main`, never from the tree being
merged. The agent needs the `CODEX_AUTH_JSON` repository secret; without it a conflicted sync is held
for a human.

### The upstream sync push credential

The `sync` checkout and the `land` step's git pushes use the existing repository secret
`BT_GITHUB_TOKEN`. The default `GITHUB_TOKEN` cannot push upstream commits that change
`.github/workflows/*`, even when its job has `contents: write`. Both the mirror update and the
integration branch push must carry those upstream files unchanged.

The credential must have repository contents write access and workflow-file write access. For a
classic PAT this requires `repo` and `workflow`; for a fine-grained PAT it requires access to this
repository with **Contents: read and write** and **Workflows: read and write**. Confirm the existing
credential is approved for this use before enabling the change. If its permissions are insufficient,
obtain approval before changing scopes or replacing the secret; do not discard upstream workflow
changes or fall back to `GITHUB_TOKEN` for these pushes.

Only `sync` and `land` receive this push credential. The agent and build jobs do not receive it;
PR creation, comments, and labels continue using the job's `GITHUB_TOKEN`. The workflow fails with an
explicit error if the push secret is missing. A PAT push can trigger the repository's normal push CI.

After approval and merge, verify a new sync run reaches both the mirror push and the integration
branch push. A draft repair PR passing CI does not prove the secret has workflow-file access or that
sync has recovered. Running the full sync can automatically fast-forward `braintrance` after its
existing checks and review, so a manual run also requires approval for that landing behavior.

### The ChatGPT login secret

Use a login of its own, so CI refreshing its token never signs out your own Codex:

```bash
dir="$(mktemp -d)"
# `command` skips any shell wrapper that pins CODEX_HOME; the file store keeps it out of the keychain.
CODEX_HOME="$dir" command codex -c 'cli_auth_credentials_store="file"' login
GH_TOKEN=$(gh auth token -u mechbt) gh secret set CODEX_AUTH_JSON --repo braintrance-net/supersplat < "$dir/auth.json"
rm -rf "$dir"
```

The resolver, repairer, and reviewer restore the latest encrypted login from the isolated
`mech/chore/codex-login-state` branch before starting. After the leak check, credentials are
encrypted with AES-256-GCM under an HKDF key derived from `CODEX_AUTH_JSON`. The public namespace
uses a different derivation context and cannot decrypt the login.

Each agent job hands off only ciphertext to an isolated `persist-*` job. That job authenticates
it and commits it to the state branch using its own contents-write job token; it never checks out
or executes the candidate. The next stage and automatic landing wait for persistence to succeed,
even when the agent failed after refreshing its token. Git history preserves the encrypted state
independently of Actions caches, artifacts, and their retention periods. Existing caches are read
only as a migration fallback until durable state exists; deleting them does not affect later logins.
The workflow concurrency group serializes updates, and conflicting writes fail rather than overwrite.

Keep this dedicated session exclusive to CI. Cache eviction no longer requires signing in again.
Revoking the session, deleting the state branch, or losing credentials before the persistence job
can save them may still require recovery. Replacing `CODEX_AUTH_JSON` selects a new namespace.
Manual runs remain restricted to the default branch. Run `node --test .github/sync/test-auth-*.mjs`
and `bash .github/sync/test-codex.sh` to verify persistence, encryption, rotation, and leak cleanup.

When the fork gains a feature, add its anchor strings to `.github/sync/fork-markers.json` and, if it
renders something, a selector to `smoke.mjs`.

Runs every 2 days at 09:00 UTC (`cron: '0 9 */2 * *'`) and can also be triggered manually
(**Actions → Sync with Upstream → Run workflow**).

> [!IMPORTANT]
> GitHub only triggers **scheduled** (`schedule`) workflows from the workflow file on the
> **default branch**. This file must therefore live on `main` for the cron to fire — editing the
> cron only on `sync`/`braintrance` changes nothing. Start `workflow_dispatch` (manual runs) from
> `main` too: this workflow rejects other branches so every run uses the same trusted workflow and serialized login store.

> [!NOTE]
> The automation lands on `braintrance` directly, bypassing the `sync` integration branch that the
> manual process below uses. Use the manual route for a sync the bot held.

## Manual sync (the reliable route)

Upstream releases are merged into `sync` first, verified, then `sync` is merged into `braintrance`.

### 1. Merge the upstream release into `sync`

```bash
git fetch upstream
git checkout -b sync-merge-vX.Y.Z origin/sync
git merge --no-ff <upstream-release-sha> \
  -m "Merge upstream playcanvas/supersplat main (vX.Y.Z) into sync (PR #NN)"
```

The merge is usually **conflict-free**, because a past manual file-copy upgrade left git treating
pure-upstream code as fork changes — most apparent conflicts have zero real fork delta. When a
conflict does appear, resolve it by diffing against the matching upstream release tag:

```bash
git fetch https://github.com/playcanvas/supersplat.git \
  'refs/tags/vX.Y.Z:refs/tags/upstream-vX.Y.Z' --no-tags
git diff upstream-vX.Y.Z origin/sync -- <file>   # empty delta → take upstream verbatim
```

### 2. Verify (do not skip — this is the whole point)

```bash
npm install            # deps often bump (playcanvas, splat-transform, mediabunny, postcss)
npx tsc --noEmit       # catches fork-only files broken by upstream API renames — git will NOT
npm run build          # rollup bundle must succeed
npm run lint           # 0 errors expected (3 no-new warnings in main.ts are the known fork pattern)
npm run lint:locales   # all locales in sync with en.json
```

Confirm the fork customizations survived the merge (a textually clean auto-merge can still drop a
feature if upstream rewrote the same file):

- `src/main.ts` — `AnnotationManager`, `registerIframeApi`, `initIframeIntegration`, `ViewManager`
- `src/editor.ts` — both `revealEffect` (fork) and `fovDolly` (upstream)
- `src/ui/editor.ts` — `RenderSubPanel` alongside `SettingsPanel`
- `src/ui/scss/style.scss` — `colors`, `mode-toggle`, `iframe-controls`, `render-sub-panel`,
  `annotation-overlay` imports and the PCUI light-theme overrides

### 3. Land it

Fast-forward-push the verified merge commit to `sync`. Because the merge commit's parents include the
upstream head, this marks any corresponding cross-repo PR as merged:

```bash
git push origin sync-merge-vX.Y.Z:sync
```

### 4. Propagate to `braintrance`

Open a PR merging `sync` into `braintrance` and merge once reviewed.

## Gotchas

- **Fork-only files break silently** on upstream API renames/removals. `git merge` reports no
  conflict; only `tsc --noEmit` catches it. Always run the verification block. (Example: an upstream
  splat-serialize rewrite removed `serializePly*` in favor of `writeSplatFile(...)`, which the
  fork-only `iframe-integration.ts` had to migrate to.)
- **The Vercel status check fails** with an "authorize" URL — that is an unauthorized-integration
  issue, not a build failure. It leaves the PR `UNSTABLE`, which is expected.
- **`git fetch <url> <tag>` clobbers `FETCH_HEAD`** — use explicit SHAs when resolving conflicts.

### Alert lifecycle

The notify job posts readable warning fields to #alerts-supersplat. A verified landing
or a clean no-change run adds a check reaction to the most recent warning; it does
not send a separate success message. Cancellations and incomplete runs never resolve
an incident. Complete change notes remain in the PR and workflow artifact. The bot
token is the existing Cloud Agent Slack app, sourced from Doppler
`lookleft-cloud-agent-slack/dev`, `CANARY_CLOUD_AGENT_SLACK_BOT_TOKEN`. JSON
attachments remain pending. The vendored Slack helper matches Lookleft's tested lifecycle.
