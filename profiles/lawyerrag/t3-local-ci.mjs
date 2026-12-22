// Extra PR checks for the narrow, reviewed Python lane. The dispatcher runs
// these on the proposed merge tree. No job sees a checkout containing secrets,
// a host credential, the Docker socket or a routable network.
import requireThat from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { digest } from "../../packages/t3-runtime/dist/index.js"

const backend = fileURLToPath(new URL("./t3-ci-backend.py", import.meta.url))
// The contract suite alone can take over ten minutes. Leave time for database
// startup, the Docker client timeout and cleanup before the lease expires.
const backendSeconds = 20 * 60
const postgresSeconds = backendSeconds + 150
const backendLeaseMs = (postgresSeconds + 30) * 1000
const hash = (data) => createHash("sha256").update(data).digest("hex")
const imageId = /^sha256:[a-f0-9]{64}$/
const deps = [
  "apps/backend/uv.lock",
  ...["apps/backend", "libs/common", "libs/ingestion"].map((p) => p + "/pyproject.toml")
]
const images = ["backend", "postgres", "gitleaks", "actionlint", "swagger"]
export const localContext = "AutoCode / Local CI"

export function localPolicy(config) {
  const ci = config.continuous.delivery.localCi
  requireThat(
    ci?.mode === "isolated-backend-v1" &&
      ci.context === localContext &&
      images.every((key) => imageId.test(ci.images?.[key])) &&
      Object.keys(ci.images).length === images.length &&
      new Set(Object.values(ci.images)).size === images.length &&
      /^[a-f0-9]{64}$/.test(ci.dependencies),
    "Local CI requires a pinned backend environment and all five tool images"
  )
  return {
    version: ci.mode,
    context: localContext,
    images: ci.images,
    dependencies: ci.dependencies,
    runner: hash(readFileSync(fileURLToPath(import.meta.url))),
    backend: hash(readFileSync(backend))
  }
}

export function dependencyDigest(dir) {
  return digest(Object.fromEntries(deps.map((file) => [file, hash(readFileSync(join(dir, file)))])))
}

export function backendResult(output) {
  const line = output.trimEnd().split("\n").at(-1)
  requireThat(line.startsWith("LOCAL_BACKEND_RESULT "), "Local backend checks did not complete")
  return validateBackend(JSON.parse(line.slice("LOCAL_BACKEND_RESULT ".length)))
}

export function validateBackend({ flags, suites }) {
  requireThat(
    flags?.backend === true &&
      ["agent_bridge", "smart_scan", "backend_full_contracts"].every((key) => typeof flags[key] === "boolean") &&
      Object.entries(flags).every(
        ([key, value]) =>
          ["backend", "agent_bridge", "smart_scan", "backend_full_contracts"].includes(key) || value === false
      ),
    "Local CI did not cover all changed components"
  )
  const expected = { imports: 1, mcp: 2, prosesskriv: 20, changed: 1 }
  if (flags.agent_bridge) Object.assign(expected, { bridge: 1, hosted_mcp: 1 })
  if (flags.smart_scan) expected.smart_scan = 1
  if (flags.backend_full_contracts) expected.contracts = 1
  for (const [name, minimum] of Object.entries(expected)) {
    const result = suites?.[name]
    requireThat(
      Number.isSafeInteger(result?.passed) &&
        result.passed >= minimum &&
        Number.isSafeInteger(result.skipped) &&
        result.skipped >= 0 &&
        (name === "contracts" || result.skipped === 0),
      "Missing or skipped local tests in " + name
    )
  }
  return { flags, suites }
}

function docker(args, timeout = 45000) {
  return execFileSync("/usr/bin/docker", args, {
    env: { PATH: "/usr/bin:/bin" },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 8 * 1024 * 1024,
    timeout
  })
}

function mount(source, target) {
  requireThat(!source.includes(",") && realpathSync(source) === source, "Unsafe container input")
  return ["--mount", "type=bind,source=" + source + ",target=" + target + ",readonly"]
}

const sandbox = [
  "--pull=never",
  "--rm",
  "--read-only",
  "--cap-drop=ALL",
  "--security-opt=no-new-privileges",
  "--log-driver=none"
]

function job(dir, image, args, options = {}) {
  const { network = "none", extra = [], timeout = 45 } = options
  return docker(
    [
      "run",
      ...sandbox,
      "--network=" + network,
      "--user",
      process.getuid() + ":" + process.getgid(),
      "--memory=2350m",
      "--memory-swap=2350m",
      "--cpus=3",
      "--pids-limit=140",
      "--tmpfs=/tmp:rw,nosuid,nodev,size=512m,mode=1777",
      "-e",
      "HOME=/tmp",
      "-e",
      "CI=true",
      "-e",
      "PYTHONDONTWRITEBYTECODE=1",
      ...mount(dir, "/work"),
      "--workdir",
      "/work",
      ...extra,
      image,
      ...args
    ],
    (timeout + 20) * 1000
  )
}

function secretScan(dir, changed, image) {
  // The accepted history check forbids intermediate-only blobs. Scan every
  // changed file in full, with default detectors and the repository allowlist.
  const scan = mkdtempSync(join(dirname(dir), "local-secrets-"))
  try {
    const source = join(scan, "changed")
    for (const file of changed) {
      const path = join(dir, file)
      requireThat(
        /^apps\/backend\/(lawyer_rag|tests)\/(\w+\/)*\w+\.py$/.test(file) && realpathSync(path) === path,
        "Unexpected local scan path"
      )
      mkdirSync(dirname(join(source, file)), { recursive: true, mode: 0o700 })
      copyFileSync(path, join(source, file))
    }
    const config = readFileSync(join(dir, ".gitleaks.toml"), "utf8")
    requireThat(
      config.trimStart().startsWith("[allowlist]") && !/^\s*\[extend\]/m.test(config),
      "Review secret-scan policy"
    )
    writeFileSync(join(scan, "rules.toml"), "[extend]\nuseDefault = true\n" + config, { mode: 0o600 })
    return job(scan, image, ["dir", "--redact=100", "--no-banner", "--config=/work/rules.toml", "/work/changed"])
  } finally {
    rmSync(scan, { recursive: true, force: true })
  }
}

function databaseTests(dir, changed, tools) {
  const id = docker([
    "run",
    "--detach",
    ...sandbox,
    "--network=none",
    "--user=postgres",
    "--memory=768m",
    "--cpus=1",
    "--pids-limit=100",
    "--tmpfs=/var/lib/postgresql/data:rw,nosuid,nodev,size=384m,mode=0700,uid=999,gid=999",
    "--tmpfs=/var/run/postgresql:rw,nosuid,nodev,size=8m,mode=0777",
    "--tmpfs=/tmp:rw,nosuid,nodev,size=64m,mode=1777",
    "-e",
    "POSTGRES_USER=mcp_test",
    "-e",
    "POSTGRES_DB=mcp_test",
    "-e",
    "POSTGRES_PASSWORD=disposable_ci_only",
    "--entrypoint=/usr/bin/timeout",
    tools.postgres,
    "-k",
    "10",
    String(postgresSeconds),
    "/usr/local/bin/docker-entrypoint.sh",
    "postgres"
  ]).trim()
  requireThat(/^[a-f0-9]{64}$/.test(id), "No isolated database started")
  try {
    docker([
      "exec",
      id,
      "bash",
      "-ec",
      "for i in {1..50}; do if pg_isready -h 127.0.0.1 -U mcp_test -d mcp_test -q; then exec createdb -U mcp_test prosesskriv_test; fi; sleep 0.4; done; exit 1"
    ])
    return job(
      dir,
      tools.backend,
      ["-k", "5", String(backendSeconds), "/venv/bin/python", "-I", "-B", "/runner.py", JSON.stringify(changed)],
      {
        network: "container:" + id,
        timeout: backendSeconds,
        extra: [
          ...mount(backend, "/runner.py"),
          "-e",
          "PYTHONPATH=/work/apps/backend:/work/libs/common/src:/work/libs/ingestion/src",
          "--entrypoint=/usr/bin/timeout"
        ]
      }
    )
  } finally {
    docker(["stop", "--timeout", "3", id])
  }
}

export function runLocalCi(dir, changed, policy, renew) {
  requireThat(
    changed.length && dependencyDigest(dir) === policy.dependencies,
    "Backend dependencies need a new locked image"
  )
  const tools = policy.images
  const outputs = {}
  function check(name, run, leaseMs = 660_000) {
    renew(leaseMs)
    try {
      const output = run()
      outputs[name] = hash(output)
      return output
    } catch (error) {
      throw new Error("Local CI failed at " + name, { cause: error })
    }
  }
  check("secrets", () => secretScan(dir, changed, tools.gitleaks))
  check("workflows", () =>
    job(dir, tools.actionlint, ["-shellcheck=", "-pyflakes=", ".github/workflows/ci.yml", ".github/workflows/test.yml"])
  )
  check("openapi", () => job(dir, tools.swagger, ["validate", "contracts/openapi.yaml"]))
  const evidence = backendResult(check("backend", () => databaseTests(dir, changed, tools), backendLeaseMs))
  const results = Object.fromEntries(
    ["repository-integrity", "secret-scan", "changes", "backend"].map((name) => [name, { result: "success" }])
  )
  for (const name of ["repository-validation", "dapr-runtime-validation", "auth-broker", "frontend"])
    results[name] = { result: "skipped" }
  const aggregate = check("aggregate", () =>
    job(dir, tools.backend, ["/venv/bin/python", "-I", "-B", "scripts/check_ci_results.py"], {
      extra: ["-e", "NEEDS_JSON=" + JSON.stringify(results)]
    })
  )
  requireThat(aggregate.trim() === "All required and applicable CI checks passed", "CI aggregate did not run")
  return { passed: true, outputs, ...evidence }
}
