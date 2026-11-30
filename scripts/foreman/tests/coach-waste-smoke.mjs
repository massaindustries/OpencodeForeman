#!/usr/bin/env node
/**
 * Mid-loop coach waste guard smoke test.
 *
 * The coach's second half: when an in-flight worker/verifier is burning time or
 * resources — slow, re-offered without a result, or the whole plan is spending
 * too long per verified step — `foreman_next` stops that live turn
 * (`ctx.session.interrupt`) and queues the correction into its session, then
 * returns ACTION: coach intervention. A healthy live dispatch is left alone and
 * a second tick inside the rate-limit gap does not fire again.
 *
 * Run from the repo root: node scripts/foreman/tests/coach-waste-smoke.mjs
 * Nothing touches GitHub: PATH is prefixed with a fake gh and the plugin stub.
 */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, "../../..")
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-coach-waste-"))

// Thresholds small enough to drive with a two-minute old dispatch, set before
// the bundle is imported: the plugin reads them once at load.
process.env.FOREMAN_COACH_WASTE = "on"
process.env.FOREMAN_COACH_SLOW_MS = "60000"
process.env.FOREMAN_COACH_WASTE_OFFERS = "2"
process.env.FOREMAN_COACH_MINUTES_PER_STEP = "20"
process.env.FOREMAN_COACH_MIN_VERIFIED = "3"
process.env.FOREMAN_COACH_INTERVENE_MIN_MS = "600000"

const shimDir = path.join(tmp, "bin")
fs.mkdirSync(shimDir, { recursive: true })
fs.writeFileSync(path.join(shimDir, "gh"), [
  "#!/bin/sh",
  'if [ "$1" = "repo" ] && [ "$2" = "view" ]; then echo "fake/repo"; exit 0; fi',
  'if [ "$1" = "issue" ] && [ "$2" = "create" ]; then echo "https://github.com/fake/repo/issues/1"; exit 0; fi',
  "exit 0",
  "",
].join("\n"), { mode: 0o755 })
process.env.PATH = `${shimDir}:${process.env.PATH ?? ""}`

const buildPlugin = async (outName) => {
  const bundle = path.join(tmp, outName)
  await build({
    entryPoints: [path.join(repoRoot, "scripts/foreman/plugin.ts")],
    bundle: true, platform: "node", format: "esm", outfile: bundle,
    alias: { "@opencode/plugin": path.join(here, "plugin-stub.ts") },
    logLevel: "silent",
  })
  return (await import(pathToFileURL(bundle).href)).default
}
const pluginOn = await buildPlugin("plugin-on.mjs")
process.env.FOREMAN_COACH_WASTE = "off"
const pluginOff = await buildPlugin("plugin-off.mjs")
process.env.FOREMAN_COACH_WASTE = "on"

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"))

const unit = (id) => ({ id, title: `unit ${id}`, dependsOn: [], scope: [`backend/api/src/${id}`], seam: [], class: "independent" })

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(tmp, "repo-"))
  git(dir, "init", "-q", "-b", "foreman/Legacy")
  git(dir, "config", "user.email", "coach@example.com")
  git(dir, "config", "user.name", "Coach")
  fs.writeFileSync(path.join(dir, "README.md"), "# coach waste\n")
  git(dir, "add", "-A")
  git(dir, "commit", "-q", "-m", "init")
  fs.mkdirSync(path.join(dir, ".foreman", "steps", "1"), { recursive: true })
  return dir
}

function writeState(dir, { steps, active = [], startedAt } = {}) {
  const state = {
    id: "legacy",
    startedAt: startedAt ?? new Date().toISOString(),
    planPath: path.join(dir, "plan.md"),
    branch: "foreman/Legacy", repo: "fake/repo", model: "coach",
    maxParallel: 3, maxSteps: 2000, maxMinutes: null,
    cursor: 4, current: null, blocked: null, active,
    units: [unit("u1"), unit("u2"), unit("u3")],
    steps,
  }
  fs.writeFileSync(path.join(dir, ".foreman/state.json"), `${JSON.stringify(state, null, 2)}\n`)
  return state
}

const writeLedger = (dir, entries) => {
  fs.writeFileSync(path.join(dir, ".foreman/ledger.jsonl"), `${entries.map((entry) => JSON.stringify({ at: new Date().toISOString(), ...entry })).join("\n")}\n`)
}

const baseStep = (n, overrides = {}) => ({
  n, title: `step ${n}`, goal: "be done", acceptance: ["criterion"], acceptanceCommands: ["true"],
  unitId: `u${n}`, kind: null, scope: [`backend/api/src/u${n}`], dependsOn: [], status: "open",
  planIssue: 30 + n, implIssue: null, fixIssues: [], createdAt: new Date().toISOString(),
  ...overrides,
})

// A worker whose child session is live and has been in flight for `minutes`.
const liveStep = (n, minutes, overrides = {}) => baseStep(n, {
  dispatchSessionID: `ses_child_${n}`,
  dispatchKind: "worker",
  dispatchStartedAt: new Date(Date.now() - minutes * 60_000).toISOString(),
  dispatchedAt: new Date(Date.now() - minutes * 60_000).toISOString(),
  dispatchAttempts: 1,
  ...overrides,
})

async function loadTools(plugin, root, hooks = {}) {
  const tools = {}
  const ctx = {
    location: { directory: root },
    tool: { transform: async (fn) => fn({ add: (tool) => { tools[tool.name] = tool } }) },
    session: {
      prompt: async (input) => { hooks.prompts?.push(input) },
      get: async () => ({}),
      context: async () => "",
      compact: async () => {},
      interrupt: async (input) => { hooks.interrupts?.push(input); return { interrupted: true } },
    },
    permission: { list: async () => [] },
    event: { subscribe: async function* () {} },
  }
  await plugin.setup(ctx)
  return tools
}
const call = async (tools, name, input) => String((await tools[name].execute(input, {}))?.content ?? "")

let passed = 0
const scenario = async (name, fn) => { await fn(); passed += 1; console.log(`PASS ${name}`) }

await scenario("waste: a slow live worker is stopped, coached and reported", async () => {
  const dir = makeRepo()
  writeState(dir, {
    steps: [baseStep(1, { status: "verified", verify: { acceptanceRuns: [] } }), liveStep(2, 2)],
    active: [2],
  })
  writeLedger(dir, [{ type: "dispatch", step: 2, action: "dispatch_worker", issue: 32, attempt: 1 }])
  const hooks = { interrupts: [], prompts: [] }
  const tools = await loadTools(pluginOn, dir, hooks)
  const out = await call(tools, "foreman_next")
  assert.match(out, /^ACTION: coach intervention/, out)
  assert.match(out, /COACH: .*in a single turn/, out)
  assert.equal(hooks.interrupts.length, 1, JSON.stringify(hooks.interrupts))
  assert.deepEqual(hooks.interrupts[0], { sessionID: "ses_child_2", resume: false })
  assert.equal(hooks.prompts.length, 1, JSON.stringify(hooks.prompts))
  assert.match(hooks.prompts[0].text, /^COACH \(from the foreman\)/)
  assert.match(hooks.prompts[0].text, /WORKER:/)
  const state = readJson(path.join(dir, ".foreman/state.json"))
  assert.deepEqual(state.coach.intervened, [{ step: 2, kind: "worker", sessionID: "ses_child_2" }])
  const ledger = fs.readFileSync(path.join(dir, ".foreman/ledger.jsonl"), "utf8")
  assert.match(ledger, /"type":"coach_waste"/)
})

await scenario("waste: a healthy live dispatch is left alone", async () => {
  const dir = makeRepo()
  writeState(dir, {
    steps: [baseStep(1, { status: "verified", verify: { acceptanceRuns: [] } }), liveStep(2, 0.2)],
    active: [2],
  })
  writeLedger(dir, [{ type: "dispatch", step: 2, action: "dispatch_worker", issue: 32, attempt: 1 }])
  const hooks = { interrupts: [], prompts: [] }
  const tools = await loadTools(pluginOn, dir, hooks)
  const out = await call(tools, "foreman_next")
  assert.doesNotMatch(out, /coach intervention/, out)
  assert.match(out, /^ACTION: (create_step|wait)/, out)
  assert.equal(hooks.interrupts.length, 0)
})

await scenario("waste: the rate limit suppresses a second intervention", async () => {
  const dir = makeRepo()
  writeState(dir, {
    steps: [baseStep(1, { status: "verified", verify: { acceptanceRuns: [] } }), liveStep(2, 2)],
    active: [2],
  })
  writeLedger(dir, [{ type: "dispatch", step: 2, action: "dispatch_worker", issue: 32, attempt: 1 }])
  const state = readJson(path.join(dir, ".foreman/state.json"))
  state.coach = { intervenedAt: new Date(Date.now() - 1000).toISOString(), intervenedSteps: [2] }
  fs.writeFileSync(path.join(dir, ".foreman/state.json"), `${JSON.stringify(state, null, 2)}\n`)
  const hooks = { interrupts: [], prompts: [] }
  const tools = await loadTools(pluginOn, dir, hooks)
  const out = await call(tools, "foreman_next")
  assert.doesNotMatch(out, /coach intervention/, out)
  assert.equal(hooks.interrupts.length, 0)
})

await scenario("waste: a step already coached in its current dispatch is left alone", async () => {
  const dir = makeRepo()
  writeState(dir, {
    steps: [baseStep(1, { status: "verified", verify: { acceptanceRuns: [] } }), liveStep(2, 2)],
    active: [2],
  })
  const state = readJson(path.join(dir, ".foreman/state.json"))
  state.coach = {
    intervenedAt: new Date(Date.now() - 3_600_000).toISOString(),
    intervened: [{ step: 2, kind: "worker", sessionID: "ses_child_2" }],
  }
  fs.writeFileSync(path.join(dir, ".foreman/state.json"), `${JSON.stringify(state, null, 2)}\n`)
  const hooks = { interrupts: [], prompts: [] }
  const tools = await loadTools(pluginOn, dir, hooks)
  const out = await call(tools, "foreman_next")
  assert.doesNotMatch(out, /coach intervention/, out)
  assert.equal(hooks.interrupts.length, 0)
})

await scenario("waste: a plan burning time stops every live turn", async () => {
  const dir = makeRepo()
  const startedAt = new Date(Date.now() - 90 * 60_000).toISOString()
  writeState(dir, {
    startedAt,
    steps: [
      baseStep(1, { status: "verified", verify: { acceptanceRuns: [] } }),
      baseStep(2, { status: "verified", verify: { acceptanceRuns: [] } }),
      baseStep(3, { status: "verified", verify: { acceptanceRuns: [] } }),
      liveStep(4, 5),
    ],
    active: [4],
  })
  const hooks = { interrupts: [], prompts: [] }
  const tools = await loadTools(pluginOn, dir, hooks)
  const out = await call(tools, "foreman_next")
  assert.match(out, /^ACTION: coach intervention/, out)
  assert.match(out, /per verified step/, out)
  assert.equal(hooks.interrupts.length, 1)
  assert.deepEqual(hooks.interrupts[0], { sessionID: "ses_child_4", resume: false })
})

await scenario("waste: FOREMAN_COACH_WASTE=off disables the guard", async () => {
  const dir = makeRepo()
  writeState(dir, {
    steps: [baseStep(1, { status: "verified", verify: { acceptanceRuns: [] } }), liveStep(2, 2)],
    active: [2],
  })
  const hooks = { interrupts: [], prompts: [] }
  const tools = await loadTools(pluginOff, dir, hooks)
  const out = await call(tools, "foreman_next")
  assert.doesNotMatch(out, /coach intervention/, out)
  assert.equal(hooks.interrupts.length, 0)
})

console.log(`\nPASSED ${passed}/${passed} scenarios (fixtures in ${tmp})`)
