#!/usr/bin/env node
/**
 * Shared-worktree smoke test (FOREMAN_SHARED_WORKTREE=1).
 *
 * When the flag is on there is exactly one checkout per loop: workers and
 * verifiers work in the loop's own worktree, on its branch, and no disposable
 * per-step tree (`workers/<n>/`) or verifier slot (`verify-worktree/`) is ever
 * created. The loop is serial (maxParallel/maxVerify collapse to 1) and a
 * worker's commit is already on the branch, so foreman_result records it
 * instead of cherry-picking it.
 *
 * This exercises:
 *   - foreman_worktree (worker): returns the loop checkout, creates no tree;
 *   - foreman_worktree (verifier): shares the very same checkout;
 *   - foreman_status: capacity collapses to 1/1 in shared mode;
 *   - foreman_result: a commit already on the loop branch is recorded as such.
 *
 * Run from the repo root: node scripts/foreman/tests/shared-worktree-smoke.mjs
 * Nothing touches GitHub: PATH is prefixed with a fake gh that only logs.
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
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-shared-"))
const shimDir = path.join(tmp, "bin")
fs.mkdirSync(shimDir, { recursive: true })

// A fake gh: enough for the plugin to create issues and resolve the repo.
fs.writeFileSync(path.join(shimDir, "gh"), [
  "#!/bin/sh",
  'if [ "$1" = "repo" ] && [ "$2" = "view" ]; then echo "fake/repo"; exit 0; fi',
  'if [ "$1" = "issue" ] && [ "$2" = "create" ]; then echo "https://github.com/fake/repo/issues/1"; fi',
  "exit 0",
  "",
].join("\n"), { mode: 0o755 })

process.env.GH_BODIES = tmp
process.env.PATH = `${shimDir}:${process.env.PATH ?? ""}`
// The flag is read from the environment at plugin load and at every decision.
process.env.FOREMAN_SHARED_WORKTREE = "1"

const bundle = path.join(tmp, "plugin.mjs")
await build({
  entryPoints: [path.join(repoRoot, "scripts/foreman/plugin.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  outfile: bundle,
  alias: { "@opencode/plugin": path.join(here, "plugin-stub.ts") },
  logLevel: "silent",
})
const plugin = (await import(pathToFileURL(bundle).href)).default

/* ------------------------------- helpers ------------------------------- */

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
let fixture = 0

// A repo whose loop branch is checked out in a dedicated worktree — the layout
// a real loop uses. The main checkout stays on `main`.
function makeRepo() {
  const dir = path.join(tmp, `repo-${++fixture}`)
  fs.mkdirSync(dir, { recursive: true })
  git(dir, "init", "-q", "-b", "main")
  git(dir, "config", "user.email", "shared@example.com")
  git(dir, "config", "user.name", "Shared")
  fs.writeFileSync(path.join(dir, "README.md"), "# shared\n")
  git(dir, "add", "-A")
  git(dir, "commit", "-q", "-m", "init")
  const wt = path.join(dir, ".foreman", "active", "L", "worktree")
  fs.mkdirSync(path.dirname(wt), { recursive: true })
  git(dir, "worktree", "add", "-b", "foreman/shared", wt, "main")
  return { dir, wt, branch: "foreman/shared" }
}

function writeState(repo, patch) {
  fs.mkdirSync(path.join(repo.dir, ".foreman", "steps"), { recursive: true })
  const state = {
    startedAt: new Date().toISOString(),
    planPath: path.join(repo.dir, "plan.md"),
    branch: repo.branch,
    repo: "fake/repo",
    worktree: repo.wt,
    model: null,
    maxParallel: 4,
    maxVerify: 2,
    maxSteps: 200,
    maxMinutes: null,
    cursor: 1,
    current: null,
    blocked: null,
    active: [1],
    steps: [],
    ...patch,
  }
  fs.writeFileSync(path.join(repo.dir, ".foreman/state.json"), `${JSON.stringify(state, null, 2)}\n`)
  for (const step of state.steps ?? []) {
    fs.mkdirSync(path.join(repo.dir, ".foreman", "steps", String(step.n)), { recursive: true })
    fs.writeFileSync(path.join(repo.dir, ".foreman", "steps", String(step.n), "step.json"), `${JSON.stringify(step, null, 2)}\n`)
  }
  return state
}

const readStep = (repo, n) => JSON.parse(fs.readFileSync(path.join(repo.dir, ".foreman", "steps", String(n), "step.json"), "utf8"))

function openStep(overrides = {}) {
  return {
    n: 1,
    title: "shared",
    goal: "one step in the shared checkout",
    acceptance: ["the command exits 0"],
    acceptanceCommands: ["echo ok"],
    scope: ["README.md"],
    dependsOn: [],
    status: "open",
    planIssue: 101,
    implIssue: 102,
    fixIssues: [],
    createdAt: new Date().toISOString(),
    ...overrides,
  }
}

async function loadTools(root) {
  const tools = {}
  const ctx = {
    location: { directory: root },
    tool: { transform: async (fn) => fn({ add: (tool) => { tools[tool.name] = tool } }) },
    session: { prompt: async () => {}, get: async () => ({}), context: async () => "", compact: async () => {} },
    permission: { list: async () => [] },
    event: { subscribe: async function* () {} },
  }
  await plugin.setup(ctx)
  return tools
}

const call = async (tools, name, input) => String((await tools[name].execute(input, {}))?.content ?? "")

let passed = 0
const failures = []
async function scenario(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`PASS ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.log(`FAIL ${name}: ${error?.message ?? error}`)
  }
}

/* ------------------------------ scenarios ------------------------------ */

await scenario("worktree: a worker gets the loop checkout and no per-step tree is created", async () => {
  const repo = makeRepo()
  writeState(repo, { steps: [openStep()] })
  const tools = await loadTools(repo.dir)
  const message = await call(tools, "foreman_worktree", { step: 1 })
  assert.ok(message.startsWith(`WORKTREE: ${repo.wt}`), message)
  assert.equal(readStep(repo, 1).worktree, repo.wt)
  assert.ok(!fs.existsSync(path.join(repo.dir, ".foreman", "active", "L", "workers", "1")), "no per-step tree")
})

await scenario("worktree: the verifier shares the very same checkout", async () => {
  const repo = makeRepo()
  writeState(repo, { steps: [openStep()] })
  const tools = await loadTools(repo.dir)
  const message = await call(tools, "foreman_worktree", { kind: "verifier" })
  assert.ok(message.startsWith(`VERIFIER_WORKTREE: ${repo.wt}`), message)
  assert.ok(!fs.existsSync(path.join(repo.dir, ".foreman", "active", "L", "verify-worktree")), "no verifier slot")
})

await scenario("status: capacity collapses to one worker and one verifier", async () => {
  const repo = makeRepo()
  writeState(repo, { steps: [openStep()] })
  const tools = await loadTools(repo.dir)
  const message = await call(tools, "foreman_status", {})
  assert.match(message, /1\/1 workers/, message)
  assert.match(message, /0\/1 verify/, message)
})

await scenario("result: a commit already on the loop branch is recorded, not cherry-picked", async () => {
  const repo = makeRepo()
  writeState(repo, { steps: [openStep()] })
  const tools = await loadTools(repo.dir)
  await call(tools, "foreman_worktree", { step: 1 })
  fs.writeFileSync(path.join(repo.wt, "feature.txt"), "done\n")
  git(repo.wt, "add", "-A")
  git(repo.wt, "commit", "-q", "-m", "feature")
  const sha = git(repo.wt, "rev-parse", "HEAD")
  const message = await call(tools, "foreman_result", {
    step: 1, commit: sha, command: "echo ok", exitCode: 0, summary: "shared change", worktree: repo.wt,
  })
  assert.match(message, /RESULT recorded for step 1/, message)
  assert.match(message, /already on branch/, message)
  assert.equal(readStep(repo, 1).status, "implemented")
})

/* -------------------------------- report ------------------------------- */

console.log()
if (failures.length) {
  console.log(`FAILED ${failures.length}/${passed + failures.length} scenarios`)
  for (const failure of failures) console.log(`  - ${failure.name}: ${failure.error?.stack ?? failure.error}`)
  process.exit(1)
}
console.log(`OK ${passed}/${passed} shared-worktree scenarios passed`)
