#!/usr/bin/env node
/**
 * Update for Human smoke test.
 *
 * Every result-bearing issue stays verbose on purpose, but it opens with a
 * three-line "Update for Human" that explains, to someone who was not there,
 * what just happened — the way you would explain it to a child. The model (the
 * foreman) supplies the text as `humanUpdate`; the plugin renders it as the
 * first paragraph and leaves the normal content untouched.
 *
 * This exercises:
 *   - foreman_step: the issue body opens with the block, then the normal content;
 *   - the block keeps at most three lines, strips list markers and caps each line;
 *   - a call without humanUpdate adds nothing (older workers stay compatible);
 *   - foreman_verify (no-good): the Fix issue opens with the verdict's block.
 *
 * Run from the repo root: node scripts/foreman/tests/human-update-smoke.mjs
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
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-human-"))
const bodiesDir = path.join(tmp, "bodies")
fs.mkdirSync(bodiesDir, { recursive: true })
const bodies = path.join(bodiesDir, "all.md")
const shimDir = path.join(tmp, "bin")
fs.mkdirSync(shimDir, { recursive: true })

// The shim records every issue body it is handed and answers `issue create`
// with a synthetic URL so createIssue can parse a number.
fs.writeFileSync(path.join(shimDir, "gh"), [
  "#!/bin/sh",
  'if [ "$1" = "repo" ] && [ "$2" = "view" ]; then echo "fake/repo"; exit 0; fi',
  'BODY=""',
  'PREV=""',
  'for ARG in "$@"; do',
  '  if [ "$PREV" = "--body-file" ]; then BODY="$ARG"; fi',
  '  PREV="$ARG"',
  "done",
  'if [ -n "$BODY" ] && [ -f "$BODY" ]; then',
  '  printf \'\\n===== %s =====\\n\' "$*" >> "$GH_BODIES/all.md"',
  '  cat "$BODY" >> "$GH_BODIES/all.md"',
  "fi",
  'if [ "$1" = "issue" ] && [ "$2" = "create" ]; then',
  '  echo "https://github.com/fake/repo/issues/1"',
  "fi",
  "exit 0",
  "",
].join("\n"), { mode: 0o755 })

process.env.GH_BODIES = bodiesDir
process.env.PATH = `${shimDir}:${process.env.PATH ?? ""}`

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
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"))
let fixture = 0

function makeRepo({ branch = "foreman/human" } = {}) {
  const dir = path.join(tmp, `repo-${++fixture}`)
  fs.mkdirSync(dir, { recursive: true })
  git(dir, "init", "-q", "-b", branch)
  git(dir, "config", "user.email", "human@example.com")
  git(dir, "config", "user.name", "Human")
  fs.writeFileSync(path.join(dir, "README.md"), "# human\n")
  git(dir, "add", "-A")
  git(dir, "commit", "-q", "-m", "init")
  return { dir, branch }
}

function writeState(repo, patch) {
  fs.mkdirSync(path.join(repo.dir, ".foreman", "steps"), { recursive: true })
  const state = {
    startedAt: new Date().toISOString(),
    planPath: path.join(repo.dir, "plan.md"),
    branch: repo.branch,
    repo: "fake/repo",
    model: "human",
    maxParallel: 3,
    maxSteps: 200,
    maxMinutes: null,
    cursor: 0,
    current: null,
    blocked: null,
    steps: [],
    ...patch,
  }
  fs.writeFileSync(path.join(repo.dir, ".foreman/state.json"), `${JSON.stringify(state, null, 2)}\n`)
  if (patch?.steps?.length) {
    for (const step of patch.steps) {
      fs.mkdirSync(path.join(repo.dir, ".foreman", "steps", String(step.n)), { recursive: true })
      fs.writeFileSync(path.join(repo.dir, ".foreman", "steps", String(step.n), "step.json"), `${JSON.stringify(step, null, 2)}\n`)
    }
  }
  return state
}

const readStep = (repo, n) => readJson(path.join(repo.dir, ".foreman", "steps", String(n), "step.json"))

function legacyStep(overrides = {}) {
  return {
    n: 1,
    title: "legacy",
    goal: "a step",
    acceptance: ["the command exits 0"],
    acceptanceCommands: ["grep -q nothing-here README.md"],
    scope: ["README.md"],
    dependsOn: [],
    status: "implemented",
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

// The shim appends each body separated by a `===== <args> =====` line; the last
// recorded body is the one the last createIssue/commentIssue call produced.
const clearBodies = () => fs.writeFileSync(bodies, "")
function lastBody() {
  const chunks = fs.readFileSync(bodies, "utf8").split(/\n?===== [^\n]* =====\n/).filter((chunk) => chunk.trim())
  return chunks.length ? chunks[chunks.length - 1] : ""
}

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

await scenario("step: the issue opens with the Update for Human, then the normal content", async () => {
  const repo = makeRepo()
  writeState(repo, {})
  const tools = await loadTools(repo.dir)
  clearBodies()
  const message = await call(tools, "foreman_step", {
    title: "add the widget",
    goal: "prove the tl;dr is first",
    acceptance: ["the command exits 0"],
    acceptanceCommands: ["echo ok"],
    scope: ["README.md"],
    humanUpdate: "We are building a small widget.\nIt is the first piece of the plan.\nA robot will build it and then a checker will look at it.",
  })
  assert.match(message, /^STEP 1 created/)
  const body = lastBody()
  assert.match(body, /^## Update for Human\n\n/, body)
  assert.ok(body.includes("- We are building a small widget."), body)
  assert.ok(body.includes("- It is the first piece of the plan."), body)
  assert.ok(body.includes("- A robot will build it and then a checker will look at it."), body)
  // The normal, verbose content is still there, after the block.
  assert.ok(body.indexOf("# Step 1 —") > body.indexOf("## Update for Human"), body)
  assert.ok(body.includes("## Exact commands (executed by the plugin)"), body)
  // The update is not stored as a blocking criterion or command.
  assert.deepEqual(readStep(repo, 1).acceptanceCommands, ["echo ok"])
})

await scenario("step: at most three lines, list markers stripped, long lines capped", async () => {
  const repo = makeRepo()
  writeState(repo, {})
  const tools = await loadTools(repo.dir)
  clearBodies()
  await call(tools, "foreman_step", {
    title: "cap the block",
    goal: "prove the cap",
    acceptance: ["the command exits 0"],
    acceptanceCommands: ["echo ok"],
    scope: ["README.md"],
    humanUpdate: [
      "- first line",
      "2. second line",
      "* third line",
      "fourth line must be dropped",
      "fifth line must be dropped",
    ].join("\n"),
  })
  const body = lastBody()
  const block = body.slice(0, body.indexOf("# Step "))
  const bullets = block.split("\n").filter((line) => line.startsWith("- "))
  assert.equal(bullets.length, 3, block)
  assert.ok(bullets[0].includes("first line") && !bullets[0].includes("- -"), JSON.stringify(bullets))
  assert.ok(bullets[1].includes("second line") && !bullets[1].includes("2."), JSON.stringify(bullets))
  assert.ok(bullets[2].includes("third line") && !bullets[2].includes("*"), JSON.stringify(bullets))
  assert.doesNotMatch(block, /fourth line|fifth line/)
})

await scenario("step: no humanUpdate adds nothing (older workers stay compatible)", async () => {
  const repo = makeRepo()
  writeState(repo, {})
  const tools = await loadTools(repo.dir)
  clearBodies()
  await call(tools, "foreman_step", {
    title: "no tl;dr",
    goal: "prove compatibility",
    acceptance: ["the command exits 0"],
    acceptanceCommands: ["echo ok"],
    scope: ["README.md"],
  })
  const body = lastBody()
  assert.ok(body.startsWith("# Step 1 —"), body.slice(0, 80))
  assert.doesNotMatch(body, /Update for Human/)
})

await scenario("no-good: the Fix issue opens with the verdict's Update for Human", async () => {
  const repo = makeRepo()
  writeState(repo, { steps: [legacyStep()], cursor: 1, current: 1 })
  const tools = await loadTools(repo.dir)
  clearBodies()
  const message = await call(tools, "foreman_verify", {
    step: 1,
    verdict: "no-good",
    commands: [{ command: "grep -q nothing-here README.md", exitCode: 1, outputTail: "not found" }],
    transcript: "the product is wrong",
    blockingFindings: [{ acceptance: 1, evidence: "the declared command did not exit 0" }],
    humanUpdate: "The checker looked at the work.\nIt found something wrong.\nA robot will now fix it.",
  })
  assert.match(message, /^REJECTED step 1: fix issue #/)
  assert.equal(readStep(repo, 1).status, "fixing")
  // The verdict's block is persisted with verify.json so a retry keeps it.
  const verify = readJson(path.join(repo.dir, ".foreman", "steps", "1", "verify.json"))
  assert.match(verify.humanUpdate, /found something wrong/)
  const body = lastBody()
  assert.match(body, /^## Update for Human\n\n/, body)
  assert.ok(body.includes("- The checker looked at the work."), body)
  assert.ok(body.indexOf("# Fix — step 1") > body.indexOf("## Update for Human"), body)
})

console.log("")
if (failures.length) {
  for (const { name, error } of failures) console.log(`FAILED ${name}\n${error?.stack ?? error}`)
  console.log(`\nPASSED ${passed}/${passed + failures.length} scenarios (fixtures in ${tmp})`)
  process.exit(1)
}
console.log(`PASSED ${passed}/${passed} scenarios (fixtures in ${tmp})`)
