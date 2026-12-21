#!/usr/bin/env python3
"""Trusted host release adapter. Configuration and credentials stay outside Git.

Preparation is repeatable and cannot deploy production. It records exact image
IDs and real isolated staging observations before returning a release identity.
"""
import argparse
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time


ABSENT_IMAGE_LINE = re.compile(
    r"^(?:error(?:\s+response\s+from\s+daemon)?:\s*)?no such (?:image|object):", re.IGNORECASE
)


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def run(argv, *, timeout=120, env=None, log=None):
    p = subprocess.run(argv, capture_output=True, text=True, timeout=timeout, env=env)
    if log:
        Path(log).write_text(p.stdout + p.stderr)
    if p.returncode:
        raise RuntimeError(f"{Path(argv[0]).name} failed with exit {p.returncode}; see scoped log")
    return p.stdout.strip()


def save(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(value, indent=2) + "\n")
    temp.chmod(0o600)
    temp.replace(path)


class Adapter:
    def __init__(self, config):
        self.c = config
        self.root = Path(config["stateDirectory"])
        self.root.mkdir(parents=True, exist_ok=True)
        self.source = Path(config["sourceRepository"])
        spec = importlib.util.spec_from_file_location("established_release", config["legacyAdapter"])
        self.legacy = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.legacy)

    @property
    def minimum_free_gib(self):
        value = self.c.get("minimumBuildFreeGiB", 30)
        if type(value) is not int or value < 1:
            raise RuntimeError("minimumBuildFreeGiB must be a positive integer")
        return value

    def manifest(self, sha, tag):
        images = {}
        for service in ("backend", "reports-ui"):
            image = f"lawyerrag/{service}:{tag}"
            identity = json.loads(run(["docker", "image", "inspect", image]))[0]["Id"]
            if not re.fullmatch(r"sha256:[a-f0-9]{64}", identity):
                raise RuntimeError("Image has no immutable identity")
            images[service] = {"reference": image, "id": identity}
        return {"version": 1, "revision": sha, "tag": tag, "images": images}

    def load(self, sha):
        m = json.loads((self.root / "manifests" / f"{sha}.json").read_text())
        if m["revision"] != sha or self.manifest(sha, m["tag"]) != m:
            raise RuntimeError("Release image identity changed")
        return m

    def assert_running_images(self, manifest):
        pods = self.legacy.kube("get", "pods")["items"]
        for app in ("backend", "backend-worker", "reports-ui"):
            selected = [p for p in pods if p["metadata"].get("labels", {}).get("app.kubernetes.io/name") == app
                        and not p["metadata"].get("deletionTimestamp")]
            if not selected:
                raise RuntimeError("Release workload is missing")
            image = manifest["images"]["backend" if app == "backend-worker" else app]["id"]
            for pod in selected:
                statuses = pod.get("status", {}).get("containerStatuses", [])
                expected_names = {app, "daprd"} if app != "reports-ui" else {app}
                if not expected_names.issubset({s["name"] for s in statuses}) or not all(s.get("ready") for s in statuses):
                    raise RuntimeError("Release workload or Dapr sidecar is not ready")
                if next(s for s in statuses if s["name"] == app).get("imageID") != image:
                    raise RuntimeError("Running image differs from staged immutable image")

    def bootstrap(self):
        live = self.legacy.live_revision()
        self.legacy.check(live["sha"])
        m = self.manifest(live["sha"], live["tag"])
        self.assert_running_images(m)
        if self.legacy.live_revision() != live:
            raise RuntimeError("Production changed during baseline observation")
        save(self.root / "manifests" / f'{live["sha"]}.json', m)
        return {"revision": live["sha"], "artifactSha256": digest(m)}

    def check(self, sha, expected):
        with Path(self.c["releaseLock"]).open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return self._check(sha, expected)

    def _check(self, sha, expected):
        m = self.load(sha)
        if digest(m) != expected:
            raise RuntimeError("Requested artifact differs from retained manifest")
        if self.legacy.live_revision()["sha"] != sha:
            raise RuntimeError("Target revision does not match requested release")
        self.legacy.assert_deployments({"sha":sha,"tag":m["tag"]})
        self.assert_running_images(m)
        healthy = True
        try:
            self.legacy.application_workflow()
        except Exception:
            healthy = False
        if self.legacy.live_revision()["sha"] != sha:
            raise RuntimeError("Target changed during observation")
        return {"targetId": self.c["targetId"], "deployedSha": sha,
                "artifactSha256": expected, "healthy": healthy, "workflowPassed": healthy,
                "observedAt": int(time.time() * 1000), "rolloutState": "settled"}

    def stage(self, manifest):
        compose_path = Path(self.c["stagingCompose"])
        definition = json.loads(compose_path.read_text())
        # Enforce isolation before applying any generated configuration.
        if any(not n.get("internal") for n in definition["networks"].values()):
            raise RuntimeError("Staging must use only internal networks")
        for service in definition["services"].values():
            if service.get("network_mode") or service.get("privileged"):
                raise RuntimeError("Staging cannot access host networking or privilege")
        for service in ("backend", "backend-worker", "reports-ui"):
            definition["services"][service]["image"] = manifest["images"]["backend" if service == "backend-worker" else service]["id"]
        project_name = definition.get("name") or compose_path.parent.name
        fd, temp_name = tempfile.mkstemp(
            prefix=f".compose-{manifest['revision'][:12]}-{os.getpid()}-",
            suffix=".json",
            dir=compose_path.parent,
        )
        temp_compose = Path(temp_name)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                os.fchmod(handle.fileno(), 0o600)
                handle.write(json.dumps(definition, indent=2) + "\n")
            compose = ["docker", "compose", "-p", str(project_name), "-f", str(temp_compose)]
            # Restart disposable infrastructure after an operator stops staging.
            run([*compose, "up", "-d", "--wait", "--wait-timeout", "120",
                 "postgres", "redis", "placement", "scheduler"], timeout=180)
            # Production also runs migrations separately from application startup.
            run([*compose, "stop", "backend", "backend-worker", "reports-ui"], timeout=60)
            run([*compose, "run", "--rm", "--no-deps", "--entrypoint", "python", "backend",
                 "-m", "alembic", "-c", self.c["alembicPath"], "upgrade", "heads"],
                timeout=600, log=self.root / "staging-migrations.log")
            run([*compose, "up", "-d", "--wait", "--wait-timeout", "240"],
                timeout=300, log=self.root / "staging-start.log")
            probe_id = run([*compose, "exec", "-T", "backend", "python", "-m",
                            "lawyer_rag.workflows.deployment_probe", "start", "--timeout-seconds", "120"], timeout=180, log=self.root/"staging-workflow-start.log")
            if not re.fullmatch(r"dapr-probe-[a-f0-9]{32}", probe_id):
                raise RuntimeError("Staging durable workflow did not return its exact identity")
            try:
                run([*compose,"exec","-T","backend","python","-m",
                     "lawyer_rag.workflows.deployment_probe","finish","--instance-id",probe_id,
                     "--timeout-seconds","120"],timeout=180,log=self.root/"staging-workflow.log")
            finally:
                run([*compose,"exec","-T","backend","python","-m",
                     "lawyer_rag.workflows.deployment_probe","cleanup","--instance-id",probe_id],timeout=60)
            checks = []
            started = time.monotonic()
            while True:
                # Requests execute inside the internal network; no production secret,
                # production database, external model or public endpoint is used.
                probe = """import json,os,urllib.request
key=os.environ['LAWYER_RAG_API_KEY']
for path in ['/healthz','/readyz','/v1/matters']:
 req=urllib.request.Request('http://127.0.0.1:8000'+path,headers={'X-API-Key':key})
 with urllib.request.urlopen(req,timeout=20) as r:
  assert r.status==200
  value=json.load(r)
  if path=='/readyz': assert value.get('durable') is True and value.get('phase') == 'running', value
with urllib.request.urlopen('http://reports-ui/',timeout=20) as r:
 assert r.status==200 and b'id="root"' in r.read(2000000)
print('authenticated-matter-list, readiness, frontend-shell: passed')
"""
                run([*compose, "exec", "-T", "backend", "python", "-c", probe], timeout=60)
                for service in ("backend", "backend-worker", "reports-ui"):
                    cid = run([*compose, "ps", "-q", service])
                    info = json.loads(run(["docker", "inspect", cid]))[0]
                    if info["Image"] != manifest["images"]["backend" if service == "backend-worker" else service]["id"] or not info["State"]["Running"]:
                        raise RuntimeError("Staging image identity changed")
                checks.append({"observedAt": int(time.time()*1000), "passed": True})
                if time.monotonic()-started >= self.c.get("stagingObservationSeconds",60):
                    break
                time.sleep(10)
        finally:
            temp_compose.unlink(missing_ok=True)
        result = {"revision":manifest["revision"],"artifactSha256":digest(manifest),"passed":True,
                  "windowSeconds":int(time.monotonic()-started),"checks":checks,
                  "coverage":["real database migrations","cross-service durable Dapr workflow","authenticated matter listing","API readiness","frontend shell","exact container identities"],
                  "limitations":["No external model calls or private legal data"]}
        save(self.root / "staging" / f'{manifest["revision"]}.json',result)
        return result

    def prepare(self, sha):
        path = self.root / "manifests" / f"{sha}.json"
        if path.exists():
            m = self.load(sha)
        else:
            self.legacy.git("fetch", "--no-tags", "origin", "main")
            self.legacy.git("merge-base", "--is-ancestor", sha, "origin/main")
            self.legacy.git("merge-base", "--is-ancestor", self.legacy.live_revision()["sha"], sha)
            if shutil.disk_usage(self.source).free < self.minimum_free_gib*1024**3:
                raise RuntimeError("Release deferred: insufficient build storage")
            # Reserve a tag locally; publish only after this artifact passes staging.
            releases = json.loads(run(["gh","release","list","--repo",self.legacy.REPO,"--limit","100","--json","tagName,isDraft,isPrerelease"]))
            versions = [tuple(map(int,self.legacy.SEMVER.fullmatch(r["tagName"]).groups(default="0")))
                        for r in releases if not r["isDraft"] and not r["isPrerelease"] and self.legacy.SEMVER.fullmatch(r["tagName"])]
            v=max(versions)
            # Isolated staging can reserve an unpublished tag in the same Docker
            # daemon. Keep those immutable references and allocate after them.
            references = run(["docker", "image", "ls", "--format", "{{.Repository}}:{{.Tag}}"])
            reserved_patches = [v[2]]
            for reference in references.splitlines():
                repository, separator, local_tag = reference.rpartition(":")
                match = self.legacy.SEMVER.fullmatch(local_tag)
                if separator and repository in ("lawyerrag/backend", "lawyerrag/reports-ui") and match:
                    local = tuple(map(int, match.groups(default="0")))
                    if local[:2] == v[:2]:
                        reserved_patches.append(local[2])
            tag=f"v{v[0]}.{v[1]}.{max(reserved_patches)+1}"
            if self.legacy.git("status","--porcelain","--untracked-files=no"):
                raise RuntimeError("Release checkout has local changes")
            self.legacy.git("checkout","--detach",sha)
            env=dict(os.environ,APP_VERSION=f"{tag}@{sha[:12]}",LAWYER_RAG_VERSION=tag,VITE_APP_VERSION=tag)
            run(["docker","compose","--env-file",str(self.source/".env"),"--project-name","lawyerrag_native_build",
                 "--file",str(self.source/"docker-compose.yml"),"build","--pull","backend","reports-ui"],
                timeout=5400,env=env,log=self.root/f"build-{sha}.log")
            services = ("backend", "reports-ui")
            for service in services:
                target = f"lawyerrag/{service}:{tag}"
                inspected = subprocess.run(
                    ["docker", "image", "inspect", target],
                    capture_output=True,
                    text=True,
                    timeout=120,
                )
                if inspected.returncode == 0:
                    raise RuntimeError("Release tag already has an image; refusing overwrite")
                stderr_lines = [line.strip() for line in str(inspected.stderr or "").splitlines() if line.strip()]
                if (
                    inspected.returncode != 1
                    or not stderr_lines
                    or not all(ABSENT_IMAGE_LINE.match(line) for line in stderr_lines)
                ):
                    raise RuntimeError("Docker image inspection failed; refusing tag overwrite")
            build_ids = {}
            for service in services:
                source_image = f"lawyerrag_native_build-{service}:latest"
                build_id = json.loads(run(["docker", "image", "inspect", source_image]))[0]["Id"]
                if not re.fullmatch(r"sha256:[a-f0-9]{64}", build_id):
                    raise RuntimeError("Built image has no immutable identity")
                build_ids[service] = build_id
            for service in services:
                target = f"lawyerrag/{service}:{tag}"
                run(["docker", "tag", f"lawyerrag_native_build-{service}:latest", target])
            m = self.manifest(sha, tag)
            for service in services:
                if m["images"][service]["id"] != build_ids[service]:
                    raise RuntimeError("Tagged image identity differs from built image")
            save(path, m)
            save(self.legacy.ROOT / "release-plans" / f"{sha}.json", {"sha": sha, "tag": tag})
        self.stage(m)
        return {"targetId":self.c["targetId"],"revision":sha,"artifactSha256":digest(m),"staged":True}

    def deploy(self, sha, expected, rollback=False, failed_sha=None):
        if rollback:
            if not isinstance(failed_sha, str) or not re.fullmatch(r"[a-f0-9]{40}", failed_sha):
                raise RuntimeError("Exact AUTOCODE_FAILED_SHA required")
        elif failed_sha is not None and not re.fullmatch(r"[a-f0-9]{40}", failed_sha):
            raise RuntimeError("Exact AUTOCODE_FAILED_SHA required")
        m = self.load(sha)
        if digest(m) != expected:
            raise RuntimeError("Deployment artifact mismatch")
        if not rollback:
            staged = json.loads((self.root / "staging" / f"{sha}.json").read_text())
            if not staged["passed"] or staged["artifactSha256"] != expected:
                raise RuntimeError("Deployment lacks exact-artifact staging evidence")
            previous = os.environ.get("MIN_RELEASE_FREE_GIB")
            os.environ["MIN_RELEASE_FREE_GIB"] = str(self.minimum_free_gib)
            try:
                self.legacy.deploy(sha)
            except RuntimeError as exc:
                if "(exit 75)" in str(exc):
                    raise RuntimeError("Release deferred: deployment lock busy or storage/disk pressure (exit 75)") from None
                raise
            finally:
                if previous is None:
                    os.environ.pop("MIN_RELEASE_FREE_GIB", None)
                else:
                    os.environ["MIN_RELEASE_FREE_GIB"] = previous
        else:
            with Path(self.c["releaseLock"]).open("a") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                current = self.legacy.live_revision()["sha"]
                if current == sha:
                    return self._check(sha, expected)
                if current != failed_sha:
                    raise RuntimeError("Live release differs from failed candidate; refusing rollback overwrite")
                if self.legacy.git("status", "--porcelain", "--untracked-files=no"):
                    raise RuntimeError("Release checkout has local changes")
                self.legacy.git("checkout", "--detach", sha)
                if self.legacy.git("rev-parse", "HEAD") != sha:
                    raise RuntimeError("Rollback checkout revision mismatch")
                legacy_adapter = self.c.get("legacyAdapter")
                if not legacy_adapter:
                    raise RuntimeError("Rollback tooling helper is not configured")
                prepare_tools = Path(legacy_adapter).resolve().parent / "prepare-k3s-tools.py"
                if not prepare_tools.is_file():
                    raise RuntimeError("Rollback tooling helper is missing")
                prepared_out = run([sys.executable, str(prepare_tools), str(self.source), sha], timeout=120)
                lines = [line.strip() for line in prepared_out.splitlines() if line.strip()]
                if not lines:
                    raise RuntimeError("prepare-k3s-tools returned no tool root")
                raw_tool_root = Path(lines[-1])
                if not raw_tool_root.is_absolute() or not raw_tool_root.is_dir():
                    raise RuntimeError("prepare-k3s-tools returned an invalid tool root")
                allowed_tools_root = (prepare_tools.parent / "k3s-release-tools").resolve()
                tool_root = raw_tool_root.resolve()
                if tool_root == allowed_tools_root or not tool_root.is_relative_to(allowed_tools_root):
                    raise RuntimeError("prepare-k3s-tools returned a tool root outside k3s-release-tools")
                deploy_script = tool_root / "scripts/k3s/deploy-release.sh"
                if not deploy_script.is_file():
                    raise RuntimeError("Rollback deployment script is missing")
                rollback_env = dict(
                    os.environ,
                    DEPLOYED_TAG_FILE=str(self.source / ".deployed-release-tag"),
                    DEPLOYED_SHA_FILE=str(self.source / ".deployed-release-sha"),
                    DEPLOY_TOOL_ROOT=str(tool_root),
                )
                run(
                    [
                        str(deploy_script),
                        m["tag"],
                        sha,
                        m["images"]["backend"]["reference"],
                        m["images"]["reports-ui"]["reference"],
                    ],
                    timeout=1800,
                    env=rollback_env,
                    log=self.root / f"rollback-{sha}.log",
                )
                return self._check(sha, expected)
        return self.check(sha, expected)


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("--config",required=True)
    parser.add_argument("operation",choices=["bootstrap","stage-current","prepare","check","deploy","rollback"])
    a=parser.parse_args()
    adapter=Adapter(json.loads(Path(a.config).read_text()))
    with (adapter.root/"adapter.lock").open("a") as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        if a.operation=="bootstrap": result=adapter.bootstrap()
        elif a.operation=="stage-current":
            current=adapter.bootstrap(); result=adapter.stage(adapter.load(current["revision"]))
        else:
            sha=os.environ.get("AUTOCODE_SHA","")
            if not re.fullmatch(r"[a-f0-9]{40}",sha): raise RuntimeError("Exact AUTOCODE_SHA required")
            if os.environ.get("AUTOCODE_TARGET_ID")!=adapter.c["targetId"]: raise RuntimeError("Wrong target")
            if a.operation=="prepare": result=adapter.prepare(sha)
            elif a.operation=="check": result=adapter.check(sha,os.environ["AUTOCODE_ARTIFACT_SHA256"])
            elif a.operation=="rollback":
                failed_sha=os.environ.get("AUTOCODE_FAILED_SHA","")
                if not re.fullmatch(r"[a-f0-9]{40}",failed_sha):
                    raise RuntimeError("Exact AUTOCODE_FAILED_SHA required")
                result=adapter.deploy(sha,os.environ["AUTOCODE_ARTIFACT_SHA256"],rollback=True,failed_sha=failed_sha)
            else: result=adapter.deploy(sha,os.environ["AUTOCODE_ARTIFACT_SHA256"],rollback=False)
        print(json.dumps(result))

if __name__=="__main__":
    try: main()
    except Exception as error:
        print(f"Autonomous release adapter: {type(error).__name__}: {error if isinstance(error,RuntimeError) else 'operation failed; inspect private logs'}",file=sys.stderr)
        sys.exit(1)
