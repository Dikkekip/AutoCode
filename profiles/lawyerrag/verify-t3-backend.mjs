// Trusted host command for the T3 clean-worktree verifier. Only the disposable
// candidate tree and read-only runtime dependencies are exposed to test code.
import { execFileSync } from "node:child_process"
import { mkdirSync, realpathSync, statSync } from "node:fs"
import { isAbsolute } from "node:path"

export function validateDiff(raw) {
  const fields = raw.split("\0")
  if (fields.pop() !== "" || fields.length % 2 || !fields.length) throw new Error("Empty or invalid change set")
  const changed = []
  const tests = []
  for (let i = 0; i < fields.length; i += 2) {
    const file = fields[i + 1]
    if (
      !/^:(?:100644|000000) 100644 [0-9a-f]+ [0-9a-f]+ [AM]$/.test(fields[i]) ||
      !/^apps\/backend\/(?:lawyer_rag|tests)\/(?:[a-zA-Z0-9_]+\/)*[a-zA-Z0-9_]+\.py$/.test(file) ||
      /\/(?:conftest|sitecustomize|usercustomize)\.py$/.test(file)
    )
      throw new Error("Only regular backend Python source and focused tests may be added or modified")
    changed.push(file)
    if (/\/tests\/(?:\w+\/)*test_\w+\.py$/.test(file)) tests.push(file)
  }
  if (!tests.length) throw new Error("A changed behavior needs a focused test")
  return { changed, tests }
}

function verify() {
  const [step, image, venv] = process.argv.slice(2)
  const workspace = process.cwd()
  const base = process.env.AUTOCODE_BASE_SHA
  const head = process.env.AUTOCODE_CANDIDATE_SHA
  if (
    !["baseline", "focused", "lint", "contracts", "schema"].includes(step) ||
    !/^sha256:[0-9a-f]{64}$/.test(image) ||
    ![workspace, venv].every(
      (p) => isAbsolute(p) && !p.includes(",") && realpathSync(p) === p && statSync(p).isDirectory()
    ) ||
    ![base, head].every((sha) => /^[0-9a-f]{40}$/.test(sha))
  )
    throw new Error("Invalid verification inputs")
  const git = (...args) => execFileSync("/usr/bin/git", ["--no-optional-locks", ...args], { encoding: "utf8" })
  if (git("rev-parse", "HEAD").trim() !== head || git("status", "--porcelain"))
    throw new Error("Candidate tree changed")
  git("merge-base", "--is-ancestor", base, head)
  const { changed, tests } = validateDiff(git("diff", "--no-ext-diff", "--no-renames", "--raw", "-z", base, head, "--"))
  const fixtures = workspace + "/apps/backend/tests/fixtures"
  const scratch = ["files", "mock_data"].map((name) => "apps/backend/tests/fixtures/" + name)
  if (realpathSync(fixtures) !== fixtures || git("ls-files", ...scratch)) throw new Error("Unexpected fixture path")
  for (const path of scratch) {
    mkdirSync(path, { recursive: true, mode: 0o700 })
    if (realpathSync(path) !== workspace + "/" + path) throw new Error("Invalid fixture path")
  }
  const suite = [
    "apps/backend/tests/unit",
    "apps/backend/tests/test_core_import_smoke.py",
    "apps/backend/tests/test_config_validation.py",
    "apps/backend/lawyer_rag/tests/test_whatsapp_analysis.py",
    "apps/backend/lawyer_rag/tests/test_whatsapp_ingest.py"
  ]
  const schema = [
    "TestOpenAPISchemaValidity::test_openapi_has_required_fields",
    "TestOpenAPISchemaValidity::test_all_routes_documented",
    "TestOpenAPISchemaValidity::test_schemas_defined",
    "TestSchemaConsistency::test_schema_references_valid",
    "TestSchemaExport::test_schema_is_json_serializable",
    "TestOpenAPISchemaValidity::test_health_endpoint_documented"
  ].map((test) => "apps/backend/tests/contracts/test_openapi_schema.py::" + test)
  const targets = { baseline: suite, focused: tests, contracts: ["apps/backend/tests/contracts"], schema }
  const command =
    step === "lint"
      ? ["/venv/bin/ruff", "check", "--no-cache", "--", ...changed]
      : [
          "/venv/bin/python",
          "-m",
          "pytest",
          "-q",
          "-p",
          "no:cacheprovider",
          "-o",
          "addopts=",
          ...(step === "contracts" ? ["-m", "contract or openapi or backward_compat"] : []),
          "--",
          ...targets[step]
        ]
  const bind = (source, target) => ["--mount", "type=bind,source=" + source + ",target=" + target + ",readonly"]
  console.log(step, base, head, ...command)
  execFileSync(
    "/usr/bin/docker",
    [
      "run",
      "--pull=never",
      "--rm",
      "--network=none",
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--user",
      process.getuid() + ":" + process.getgid(),
      "--pids-limit",
      "140",
      "--memory=2g",
      "--cpus=2",
      ...bind("/usr/lib", "/usr/lib"),
      ...bind("/usr/bin/python3.12", "/usr/bin/python3"),
      ...bind(venv, "/venv"),
      ...bind(workspace, "/work"),
      "--workdir",
      "/work",
      "--tmpfs",
      "/tmp:rw,nosuid,nodev,size=512m,mode=1777",
      ...scratch.flatMap((path) => ["--tmpfs", "/work/" + path + ":rw,nosuid,nodev,noexec,size=16m,mode=1777"]),
      "-e",
      "HOME=/tmp",
      "-e",
      "CI=true",
      "-e",
      "PYTHONDONTWRITEBYTECODE=1",
      "-e",
      "PYTHONPATH=apps/backend:libs/common/src:libs/ingestion/src",
      "--entrypoint",
      "/usr/bin/timeout",
      image,
      "-k",
      "5",
      step === "contracts" ? "1200" : "95",
      ...command
    ],
    { stdio: "inherit" }
  )
  console.log("AUTOCODE_VERIFIED", base, head, "backend-" + step)
}

// Node resolves symlinks for module URLs but preserves argv[1] as entered.
// The production runtime is an atomic symlink to the installed snapshot.
if (import.meta.main) verify()
