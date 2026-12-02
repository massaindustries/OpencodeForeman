# Foreman

The foreman loop as one self-contained folder, so it can be synced to another
machine by copying `scripts/foreman/`.

| Path | Contents |
| --- | --- |
| `plugin.ts` | the plugin: state, GitHub ledger, worktrees, ticks, compaction, context pruning, tool handlers |
| `drill.mjs` | end-to-end drill for the loop (phases A–C, plan access and token hygiene) |
| `concurrency-probe.mjs` | lock and race probes |
| `tests/` | `acceptance-`, `guards-` and `multi-loop-` smoke suites |
| `tests/plugin-stub.ts` | the `@opencode/plugin` stub used by the suites |
| `fake-bin/` | fake `gh` used by the drill: no network |

## OpenCode entry point

OpenCode only discovers plugins under `.opencode/plugins/`, so
`.opencode/plugins/foreman-loop/index.ts` is a three-line shim that re-exports
`scripts/foreman/plugin.ts`. Everything else lives here.

## Syncing to another machine

Copy `scripts/foreman/` and recreate the shim at
`.opencode/plugins/foreman-loop/index.ts`:

```ts
export * from "../../../scripts/foreman/plugin"
export { default } from "../../../scripts/foreman/plugin"
```

Also copy the foreman agent, command and skill:
`.opencode/agents/foreman.md`, `.opencode/commands/foreman.md`,
`.opencode/skills/always-awake-agent/`.

The automated equivalent is `/foreman update`: it pulls the harness repo from
GitHub and hands it to `foreman_rsi_ship`, which copies the same folders onto
every install root and reloads. Use the manual copy only when GitHub is not the
source of truth.

## Configuration

The plugin is generic: every project-specific value is configuration, seeded
from the environment and refined from `.foreman/foreman.config.json` (read
relative to the loop's directory) when the plugin starts. Environment variables
always win over the file, so a per-invocation override is possible.

| Key | Env var | Default | Meaning |
| --- | --- | --- | --- |
| `model` | `FOREMAN_MODEL` | _(inherit)_ | Model pinned on step briefs and dispatch instructions |
| `publishBranch` | `FOREMAN_PUBLISH_BRANCH` | `dev` | Branch a complete plan is merged into (the integration/sacred branch) |
| `liveCommand` | `FOREMAN_LIVE_COMMAND` | _(none)_ | Command that moves the running stack onto the publish merge |
| `barrels` | `FOREMAN_BARRELS` | `[]` | Shared contract surfaces only an integration step may touch |
| `authLaneFallback` | `FOREMAN_AUTH_LANE_FALLBACK` | _(none)_ | Stack URL when a browser lane names none |
| `authHealCommand` | `FOREMAN_AUTH_HEAL_COMMAND` | _(none)_ | Command that heals an expired sign-in; unset = no auth preflight |
| `authLaneMarker` | `FOREMAN_AUTH_LANE_MARKER` | _(none)_ | Regex marking an acceptance command as a browser lane |
| `authLaneEnv` | `FOREMAN_AUTH_LANE_ENV` | _(none)_ | Env var a browser lane exports its stack URL as |
| `authPasswordEnv` | `FOREMAN_AUTH_PASSWORD_ENV` | _(none)_ | Env var carrying the password command for the heal |
| `webPort` | `FOREMAN_WEB_PORT` | _(none)_ | Optional web port shown in status/instructions |
| `apiPort` | `FOREMAN_API_PORT` | _(none)_ | Optional API port shown in status/instructions |

`barrels` accepts a comma- or newline-separated list (or a JSON array). Example
`.foreman/foreman.config.json`:

```json
{
  "publishBranch": "dev",
  "liveCommand": "npm run live",
  "barrels": ["shared/contracts/src/index.ts"]
}
```

With no `authHealCommand` there is no auth preflight at all, so a project that
does not use a browser lane pays nothing for the feature.

## Checks

```sh
npx esbuild .opencode/plugins/foreman-loop/index.ts --outfile=/dev/null
node scripts/foreman/drill.mjs
node scripts/foreman/concurrency-probe.mjs
node scripts/foreman/tests/guards-smoke.mjs
node scripts/foreman/tests/acceptance-smoke.mjs
node scripts/foreman/tests/multi-loop-smoke.mjs
node scripts/foreman/tests/human-steer-smoke.mjs
node scripts/foreman/tests/repo-pointer-smoke.mjs
node scripts/foreman/tests/real-stack.mjs     # real clone, real node_modules, real merge (~1 min)
```

`real-stack.mjs` is the one that is not a fixture: it clones the real
repository (shared objects), hardlinks the real `node_modules`, runs a worker
commit through a real worktree and a real cherry-pick, executes the acceptance
commands with the repository's own dependencies, merges into a real bare
`origin/<publish branch>` and checks the cleanup. A local `gh` shim and an `npm`
shim (only the configured live switch is stubbed) keep it off GitHub and off the
running stack. `FOREMAN_REAL_REPO=<dir>` reuses a prepared fixture,
`FOREMAN_REAL_KEEP=1` keeps the temp clone for inspection.

## Repository pointer

The ledger lives in the repository **configured for the directory**: `foreman`
resolves it with `gh repo view` from the loop checkout (`ctx.location.directory`)
and pins every `gh` call with an explicit `--repo <owner/name>`. Foreman therefore
creates its issues in the repo that directory points at — change it with
`git remote set-url origin …` and the ledger follows on the next start or resume.

The slug is resolved at start, refreshed on resume, and stored as `state.repo`;
`STARTED`/`RESUMED` and `foreman_status` print it. Pinning matters because `gh`
otherwise resolves the target from ambient state: a `GH_REPO` set in the session
environment (or a worker whose cwd differs) would silently divert issues, and
`gh repo view` ignores `GH_REPO` while `gh issue …` honours it. With `--repo` the
two agree, so the loop cannot write to a repo other than the directory's own. When
no slug can be resolved (a legacy loop, or a checkout whose remote `gh` cannot
read) the flag is omitted and `gh` falls back to its normal resolution.

## Human channel

An open GitHub issue labelled `human` **and** `loop:<Loop>` is a steering
message for that loop only. The operator writes free text in the body: no chat,
no session needed.

| Step | What happens |
| --- | --- |
| delivery | `foreman_next` polls the open `human` issues, filters `loop:<id>` and returns `ACTION: steer` before `blocked`, `create_step` and every dispatch. The body is handed over delimited as data; the plugin never executes it |
| gate | until the message is acknowledged, `foreman_step` and `foreman_graph` refuse; in-flight workers keep running |
| acknowledgement | `foreman_steer` with `applied` comments “read, taking it into the loop” and keeps the issue open; `clarify` posts a question and stays open; `rejected` and `done` comment and close |
| unblock | `unblock: true` clears `state.blocked` when the message answers the blocker |
| re-read | `state.humanSeen` stores the `updatedAt` stamp read *after* our own comment, so an ack never re-delivers itself; a human reply bumps it and re-opens the channel |
| ignored | a `human` issue without `loop:<id>` is never acted on and `foreman_status` reports it |

The plugin also runs a dedicated poller so a quiet or blocked session is nudged:
`FOREMAN_HUMAN_POLL_MS` (default `90000`) is the interval between polls. STOP
still wins over the channel, and the body can never weaken acceptance or bypass
`foreman_verify`.

## Plan access and context

The plan is never attached to the prompt: `/foreman start plans/X.md` (no `@`)
keeps the file on disk. `foreman_plan` returns a verbatim heading or line range
with line numbers; `foreman_step` stores the same range as `planRef` and puts
the exact `sed -n '<start>,<end>p' <path>` command in the issue. A compaction
uses a state-derived summary (plan path, active steps, ledger tail) and never
summarises the plan body. Old tool results, reasoning and subagent reports are
clipped from later requests; the plan pointer, the compaction summary and the
newest evidence stay intact.

`FOREMAN_COMPACT_TOKENS` (default `100000`) is the automatic compaction
threshold. `FOREMAN_CONTEXT_PRUNE=off` disables request pruning.

## Dispatch tracking

`ctx.tool.hook("execute.after")` records the child session id of every
`subagent` launch. A live child is never re-dispatched, regardless of the
lease. Two fast paths clear a dead one: the session registry is asked every poll
cycle (`FOREMAN_HUMAN_POLL_MS`, 90s) and on every tick, so a child that no longer
exists is recorded as `dispatch_end … gone` immediately; the lease
(`FOREMAN_DISPATCH_LEASE_MS`, default 20m) only covers a dispatch whose child id
was never recorded. `DISPATCH_MAX_MS` (6h) is the last-resort bound and is
deliberately generous: re-dispatching a slow, healthy worker duplicates work.
If a child ends without a result, inspect its worktree and call
`foreman_dispatch_failed` instead of relaunching blindly.

## Parallelism

Two budgets, both printed by `foreman_status` and `foreman_next`:

| Knob | Default | Holds |
| --- | --- | --- |
| `maxParallel` | 4 | `open` + `fixing` steps, i.e. workers that can run now. `0` means no cap: every active open/fixing step is dispatched in the same tick (the per-tick `create_step` budget stays `maxCreatePerTick`) |
| `maxVerify` | 2 | `implemented` steps waiting for a verdict. Verifiers overlap; the plugin's own acceptance runs are serialised per loop (shared checkout and local database), and a cherry-pick that moves `HEAD` during a run triggers one automatic re-run |
| `maxCreatePerTick` | 6 | `create_step` offers per tick. The ramp of a wide plan: raise it so a scale factory exposes more of its graph per turn. The free worker budget and the pipeline cap (`maxParallel + maxVerify`) still bound how many are actually taken |

A tick offers one `create_step` per ready unit with a disjoint scope, up to the
free worker budget, and dispatches every open step in the same tick. Every
worker, a lone one included, is launched with `background: true`: the tick ends
right after the launch, so the loop keeps creating units and verifying while the
workers run. The total pipeline is capped at `maxParallel + maxVerify`. Every
dispatch is a `dispatch` ledger record, and `foreman_status` reports the peak
concurrent workers with the minutes spent at two or more.

## Verification: blockers, follow-ups, receipts

`acceptance` is the blocking contract. A verifier that returns `no-good` must
pass `blockingFindings`: a 1-based acceptance index or a failing command, with
the evidence. A no-good without one is refused; the finding belongs in
`followUps`, which the plugin files as `foreman:followup` issues and never lets
gate the step or the plan.

`acceptanceChecks` give each command the paths it reads:

```json
{
  "command": "python sft/scripts/dump_labels.py --check-reference",
  "inputs": ["sft/scripts", "sft/tests", "sft/lara_data", "/data/shards"],
  "serialGroup": "data"
}
```

The plugin fingerprints those inputs (content hash for small files, size+mtime
for large artifacts), and a passing receipt with the same fingerprint is
recorded as `reused` instead of re-run. A report-only commit therefore does not
re-run the data pipeline; a code or data change invalidates the receipt. An
omitted `inputs` defaults to the step `scope` (the whole checkout only when the
scope is empty), so a re-verification of an unchanged step reuses its green
commands. A whole-repository command — the full suite, the root build — must
declare `inputs: ["."]` on purpose and belongs to the `integration` fan-in step,
not to a per-unit step, so the full run is paid for once. A
repeated failure signature escalates: the fix issue must add a committed
falsification test, and the next verifier tests that suite. `failureClass:
"environment"` opens a `foreman:setup` issue and blocks the loop without
consuming a fix attempt.

`artifactDependsOn` is the weaker dependency edge: the unit waits until the
upstream worker's step is `implemented` (the files exist), not until it is
verified. Use it so GPU/data work starts while a documentary tail is still in
verification.

## Update for Human

Every result-bearing issue stays verbose on purpose: that verbosity is the
context the next turn reads, and it is never cut. On top of it, the issue opens
with an **Update for Human** — up to three plain-language lines that explain, to
someone who was not there, what just happened, the way you would explain it to a
child. The foreman supplies it as `humanUpdate`:

- `foreman_step` → the Issue (Plan) body;
- `foreman_result` → the Issue (Implementation Results) body and retry comments;
- `foreman_verify` → the verified comment (`good`) or the Fix issue (`no-good`),
  and the `foreman:setup` issue for an environment failure.

The plugin renders it as the first paragraph, titled `## Update for Human`, caps
it at three lines and strips list markers; the normal verbose content is
unchanged below it. The text is optional so older workers stay compatible, but
the briefs ask the worker and the verifier to return it (`HUMAN:`), and the
foreman carries it through. `scripts/foreman/tests/human-update-smoke.mjs` covers
the first-paragraph placement, the cap and the no-input compatibility.

## Recursive self-improvement (RSI)

`foreman_rsi` is the harness reflecting on itself, not on the product. It reads
the ledger and step files of the selected loops and computes:

- **first-pass yield** — verified steps that needed no fix;
- **fix attempts and time** — rejected verdict to the next result;
- **receipt reuse** — acceptance runs that reused a passing receipt;
- **repeat refusals** — the same failure signature refused twice;
- **follow-ups** — non-blocking findings that were filed as issues.

It writes `.foreman/rsi/report.md` and `metrics.json`, and with
`writePlan: true` it writes `plans/HARNESS_RSI.md`: one unit per actionable
finding, scoped to `scripts/foreman/` + `.opencode/`, with the harness suite as
the acceptance commands. The plan is run by the **same** foreman loop in the
harness repository; every unit is verified by `typecheck`, `foreman:test` and
`drill.mjs` before the version ships. The full cycle is:

```
run -> watch -> plan (foreman_rsi) -> fix (harness loop) -> publish -> ship -> reload
```

`foreman_rsi_ship` is the install half. It refuses unless the harness repo is
clean and its HEAD is already on `origin/<branch>` (so `foreman_publish` ran),
then copies `scripts/foreman/` and `.opencode/{agents,skills,commands,plugins}/`
onto every root in `FOREMAN_RSI_INSTALL`, writes `.foreman/rsi/install.json`,
and — when `FOREMAN_RSI_RELOAD_COMMAND` is set — runs it so the harness restarts
on the new version. A target with no `.foreman/foreman.config.json` gets a
starter one (`rsiSource` + `rsiInstall`) so RSI and `/foreman update` are wired on
a fresh install. `FOREMAN_RSI_SOURCE` picks the harness repo when the loop
root is not it. `/foreman update` is the operator entry point for this half: it
pulls the source repo from GitHub and calls `foreman_rsi_ship` with
`reload: true`, so a new harness version installs without a manual copy.

The safety boundary is the gate, not a human: a worker never edits the running
plugin, a product loop only reflects and plans, and the install only happens
after the code is committed, pushed and verified by the harness suite.

### Dispatch waste — the largest token sink

A loop can spend its whole budget re-dispatching one step. The live
`LOOPRES_PLAN` ledger recorded **147 `dispatch_worker` offers for step 7 in 21
minutes, with zero results**: each vanished child cleared the dispatch, the freed
slot was offered again on the next tick, and every offer paid for another model
turn. `foreman_rsi` now reports `dispatches` and the re-offers that produced no
result, and the loop defends itself:

- **Stall backoff.** A step whose dispatch ends without a result is parked and
  re-offered on a `2^n` schedule (`FOREMAN_DISPATCH_BACKOFF_MS`, default 30s,
  capped at the lease) instead of every tick. A result or a verdict resets the
  counter, so only a genuine stall is slowed down.
- **Fruitless cap.** After `FOREMAN_DISPATCH_MAX_FRUITLESS` (default 4)
  back-to-back offers with no result the step is a dead dispatch, not a busy
  worker, and the loop blocks asking for a human instead of paying for another
  turn. An operator inspects the worktree, records `foreman_dispatch_failed` if
  there is nothing to salvage, and unblocks with `foreman_steer`.

`scripts/foreman/tests/optimize-eval.mjs` is the measured proof. It drives one
fixed task — a step whose worker always vanishes — through the harness for a
21-minute horizon and reports tokens and time per task across cycles:

| cycle | dispatch turns | tokens/task |
| --- | ---: | ---: |
| baseline (no backoff) | 158 | 2,722,181 |
| stall backoff | 5 | 171,950 |
| backoff + fruitless cap | 4 | 79,709 |

The turn count falls from linear (`O(ticks)`) to logarithmic (`O(log n)`); the
cycle that only adds the cap blocks instead of continuing. `npm run
foreman:optimize` reruns it and fails on a sterile cycle.

### Mid-loop coach — improve between one step and the next

Plan-complete RSI is a batch. The coach is the same reflection on every step
boundary, so the harness adapts *while* the plan runs, like a coach reading back
the last builder/verifier exchange:

- **A coach card** is written when a verdict lands (`state.coach`, ledger type
  `coach`): first-pass?, fix count, dispatch re-offers, receipt reuse, repeated
  failure signatures, and the guidance for the next pair of briefs.
- **The guidance rides into the next brief** (`COACH:` on the next `create_step`
  and dispatch instruction): a repeat failure tells the fix to land a committed
  falsification test, a repeated dispatch death says to inspect the worktree, a
  missing receipt says to declare `acceptanceChecks` inputs.
- **A proven harness defect self-upgrades at an idle boundary.** When the card
  finds a harness defect and a *distinct* harness repo is configured
  (`FOREMAN_RSI_SOURCE`), `foreman_next` returns `ACTION: coach upgrade` once the
  pipeline is empty: it writes the harness plan from this loop's own ledger, a
  harness worker fixes one finding (scoped to `scripts/foreman` + `.opencode`),
  the harness suite gates it, the fix is committed and pushed, then
  `foreman_rsi_ship` installs and reloads. The product loop resumes from the same
  cursor — no second loop, because `foreman_rsi_ship` is loop-independent and the
  harness worker is an ordinary subagent.

Safety rails: the upgrade only fires at an **idle** boundary (no worker or
verifier in flight), only when a finding is actionable, only against a repo
distinct from the loop root (a harness loop never re-upgrades itself), a **red
suite aborts it**, `foreman_rsi_ship` still refuses unless the repo is clean and
already pushed, and it is rate-limited by `FOREMAN_RSI_MIDLOOP_EVERY` steps and
`FOREMAN_RSI_MIDLOOP_MIN_MS` (default 3 steps / 10 min). `FOREMAN_RSI_MIDLOOP=off`
disables it. `scripts/foreman/tests/coach-smoke.mjs` covers the card, the upgrade
and the resume.

#### Waste guard — stop the turn that is burning, then coach it

The card coaches the *next* pair after a verdict; the waste guard intervenes
*inside* a turn. At every tick, before any new dispatch, the coach asks the
common-sense question: is a live worker/verifier taking far too long, was a step
offered again and again with no result, or is the whole plan spending too much
wall-clock per verified step? When the answer is yes it:

1. **Stops the offending turn** — `ctx.session.interrupt({ resume: false })` on
   the live child session of each in-flight step that is wasting;
2. **Queues the correction** into that same session — where it went wrong and
   how to fit more verified work into the same space (narrow the scope, commit
   what passes, reuse receipts, run only the blocking acceptance, let the loop
   parallelise more units);
3. returns `ACTION: coach intervention`, so the foreman ends the tick and the
   next one re-offers the step under the tightened brief. A plan-level burn stops
   **every** live turn; a single slow or stale step stops only itself.

It never fires with nothing live to stop, is rate-limited by a gap, coaches each
dispatched session at most once (a fresh dispatch can be coached again), and only
targets a dispatch whose child session id was recorded. Thresholds are env-only,
like the dispatch backoff:

| env | default | meaning |
| --- | --- | --- |
| `FOREMAN_COACH_WASTE` | `on` | `off` disables the guard |
| `FOREMAN_COACH_SLOW_MS` | `2700000` (45 min) | a live turn older than this is wasting time |
| `FOREMAN_COACH_WASTE_OFFERS` | `2` | offers with no result that arm the coach (below the hard fruitless cap) |
| `FOREMAN_COACH_MINUTES_PER_STEP` | `20` | minutes per verified step above which the plan burns; `0` disables |
| `FOREMAN_COACH_MIN_VERIFIED` | `3` | verified steps before the burn signal is trusted |
| `FOREMAN_COACH_INTERVENE_MIN_MS` | `600000` (10 min) | minimum gap between two interventions |

`scripts/foreman/tests/coach-waste-smoke.mjs` covers the slow turn, the healthy
turn left alone, the rate limit, the plan-level stop and `FOREMAN_COACH_WASTE=off`;
`npm run foreman:coach` runs it with `coach-smoke.mjs`.

## Attempts and rework

One worktree per **step**, not per issue, and the plugin owns it: `foreman_worktree`
creates it detached at the loop branch tip, wipes the previous attempt and shares
the install from the loop checkout (`FOREMAN_WORKTREE_LINK`):

| Mode | Cost for 1.7GB / ~200k files | Trade-off |
| --- | --- | --- |
| `hardlink` (default) | ~1 min, same inodes | `git clean -fdx` unlinks only that tree's links |
| `symlink` | instant | the install is shared: a worker that ran `npm install` would mutate it |
| `copy` | minutes, full disk | isolated, for a filesystem without links |

A new tree therefore costs a minute at worst instead of a full `npm ci`, and a
fix reuses the tree it already has (no install at all). The fix issue carries
the previous attempt's commit and worktree. `foreman_result` refuses a commit
that does not descend from the `BASE` the plugin handed out: a stale tree is
what turns into a cherry-pick conflict or a silent revert later. A worker that
creates its own tree anyway gets it retired, the recorded tree stays canonical.

The verifier gets one slot per loop (`kind: "verifier"`, `.foreman/active/<Loop>/verify-worktree`),
also pre-installed, reset before each verify so it never sees the worker's work
in progress.

With `FOREMAN_SHARED_WORKTREE` on there is **one checkout per loop** instead:
workers and verifiers work in the loop's own worktree, on its branch, and no
per-step tree or verifier slot is created. The loop is then serial
(`maxParallel`/`maxVerify` collapse to 1), the previous attempt is dropped with
`git reset --hard` + `git clean -fdx -e node_modules`, and a worker's commit is
already on the branch, so `foreman_result` records it instead of cherry-picking
it. Parallelism stays across loops, never inside one.

Trees are disposable: a verified step retires its tree on the spot, a resume
sweeps the ones a stop or a crash left behind, and `foreman_publish` removes
every remaining tree, the verifier slot, the loop checkout and the loop branch
once the merge is provably contained in the publish branch on `origin`.
