import importlib.util
import json
import os
import re
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location("adapter", Path(__file__).with_name("native-release-adapter.py"))
adapter = importlib.util.module_from_spec(spec)
spec.loader.exec_module(adapter)

BACKEND_ID = "sha256:" + "1" * 64
UI_ID = "sha256:" + "2" * 64


class ReleaseAdapterTests(unittest.TestCase):
    def fixture(self):
        instance = adapter.Adapter.__new__(adapter.Adapter)
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        instance.root = Path(directory.name)
        instance.source = Path(directory.name) / "source"
        instance.source.mkdir()
        instance.c = {"targetId": "isolated-test", "releaseLock": str(Path(directory.name) / "release.lock")}
        instance.legacy = Mock(spec=["live_revision", "assert_deployments", "application_workflow", "git"])
        instance.legacy.live_revision.return_value = {"sha": "a" * 40}
        manifest = {
            "revision": "a" * 40,
            "tag": "v1.0.0",
            "images": {
                "backend": {"reference": "lawyerrag/backend:v1.0.0", "id": BACKEND_ID},
                "reports-ui": {"reference": "lawyerrag/reports-ui:v1.0.0", "id": UI_ID},
            },
        }
        instance.load = Mock(return_value=manifest)
        instance.assert_running_images = Mock()
        return instance, manifest

    def prepare_fixture(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        instance = adapter.Adapter.__new__(adapter.Adapter)
        instance.root = Path(directory.name) / "state"
        instance.root.mkdir()
        instance.source = Path(directory.name)
        instance.c = {"targetId": "isolated-test", "minimumBuildFreeGiB": 1}
        instance.legacy = Mock()
        instance.legacy.ROOT = Path(directory.name)
        instance.legacy.REPO = "example/project"
        instance.legacy.SEMVER = re.compile(r"v(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?")
        instance.legacy.git.return_value = ""
        instance.legacy.live_revision.return_value = {"sha": "b" * 40}
        instance.stage = Mock()
        instance.manifest = Mock(
            side_effect=lambda sha, tag: {
                "version": 1,
                "revision": sha,
                "tag": tag,
                "images": {
                    "backend": {"reference": f"lawyerrag/backend:{tag}", "id": BACKEND_ID},
                    "reports-ui": {"reference": f"lawyerrag/reports-ui:{tag}", "id": UI_ID},
                },
            }
        )
        return instance

    def inspect_missing(self, argv, **kwargs):
        return Mock(returncode=1, stderr=f"Error: No such image: {argv[-1]}")

    def build_inspect_output(self, argv):
        if argv == ["docker", "image", "inspect", "lawyerrag_native_build-backend:latest"]:
            return json.dumps([{"Id": BACKEND_ID}])
        if argv == ["docker", "image", "inspect", "lawyerrag_native_build-reports-ui:latest"]:
            return json.dumps([{"Id": UI_ID}])
        return ""

    def test_prepare_preserves_unpublished_local_staging_tag_and_stages_next_patch(self):
        instance = self.prepare_fixture()
        commands = []

        def command(argv, **kwargs):
            commands.append(argv)
            if argv[:3] == ["gh", "release", "list"]:
                return json.dumps([{"tagName": "v3.0.34", "isDraft": False, "isPrerelease": False}])
            if argv[:3] == ["docker", "image", "ls"]:
                return (
                    "lawyerrag/backend:v3.0.35\n"
                    "other/backend:v3.0.99\n"
                    "lawyerrag/reports-ui:v3.1.99\n"
                    "lawyerrag/backend:v4.0.99\n"
                    "lawyerrag/backend:<none>"
                )
            if argv[:3] == ["docker", "image", "inspect"]:
                return self.build_inspect_output(argv)
            return ""

        with patch.object(adapter, "run", side_effect=command), \
             patch.object(adapter.shutil, "disk_usage", return_value=Mock(free=2 * 1024**3)), \
             patch.object(adapter.subprocess, "run", side_effect=self.inspect_missing):
            result = instance.prepare("a" * 40)
        self.assertTrue(result["staged"])
        self.assertEqual(instance.stage.call_args.args[0]["tag"], "v3.0.36")
        tags = [argv for argv in commands if argv[:2] == ["docker", "tag"]]
        self.assertEqual([argv[-1] for argv in tags], ["lawyerrag/backend:v3.0.36", "lawyerrag/reports-ui:v3.0.36"])
        self.assertEqual(json.loads((instance.root / "manifests" / ("a" * 40 + ".json")).read_text())["tag"], "v3.0.36")
        self.assertFalse(any("v3.0.35" in str(argv) for argv in tags))

    def test_prepare_accounts_for_partial_reservation_and_ignores_other_repositories(self):
        instance = self.prepare_fixture()

        def command(argv, **kwargs):
            if argv[:3] == ["gh", "release", "list"]:
                return json.dumps([{"tagName": "v3.0.26", "isDraft": False, "isPrerelease": False}])
            if argv[:3] == ["docker", "image", "ls"]:
                return "lawyerrag/reports-ui:v3.0.28\nother/backend:v3.0.999\nlawyerrag/backend:v4.0.999\nlawyerrag/backend:<none>"
            if argv[:3] == ["docker", "image", "inspect"]:
                return self.build_inspect_output(argv)
            return ""

        with patch.object(adapter, "run", side_effect=command), \
             patch.object(adapter.shutil, "disk_usage", return_value=Mock(free=2 * 1024**3)), \
             patch.object(adapter.subprocess, "run", side_effect=self.inspect_missing):
            instance.prepare("a" * 40)
        self.assertEqual(instance.stage.call_args.args[0]["tag"], "v3.0.29")

    def test_prepare_requires_local_reservation_inventory_before_build(self):
        instance = self.prepare_fixture()

        def command(argv, **kwargs):
            if argv[:3] == ["gh", "release", "list"]:
                return json.dumps([{"tagName": "v3.0.26", "isDraft": False, "isPrerelease": False}])
            raise RuntimeError("Docker inventory unavailable")

        with patch.object(adapter, "run", side_effect=command) as run, \
             patch.object(adapter.shutil, "disk_usage", return_value=Mock(free=2 * 1024**3)):
            with self.assertRaisesRegex(RuntimeError, "inventory unavailable"):
                instance.prepare("a" * 40)
        instance.stage.assert_not_called()
        instance.manifest.assert_not_called()
        self.assertFalse(any(call.args[0][:2] == ["docker", "compose"] for call in run.call_args_list))

    def test_prepare_refuses_racing_tag_without_manifest_or_staging(self):
        instance = self.prepare_fixture()

        def command(argv, **kwargs):
            if argv[:3] == ["gh", "release", "list"]:
                return json.dumps([{"tagName": "v3.0.26", "isDraft": False, "isPrerelease": False}])
            return ""

        with patch.object(adapter, "run", side_effect=command) as run, \
             patch.object(adapter.shutil, "disk_usage", return_value=Mock(free=2 * 1024**3)), \
             patch.object(adapter.subprocess, "run", return_value=Mock(returncode=0, stderr="")):
            with self.assertRaisesRegex(RuntimeError, "refusing overwrite"):
                instance.prepare("a" * 40)
        instance.stage.assert_not_called()
        self.assertFalse((instance.root / "manifests" / ("a" * 40 + ".json")).exists())
        self.assertFalse(any(call.args[0][:2] == ["docker", "tag"] for call in run.call_args_list))

    def test_prepare_second_service_collision_tags_neither_image(self):
        instance = self.prepare_fixture()

        def command(argv, **kwargs):
            if argv[:3] == ["gh", "release", "list"]:
                return json.dumps([{"tagName": "v3.0.26", "isDraft": False, "isPrerelease": False}])
            return ""

        def inspect(argv, **kwargs):
            if argv[-1].startswith("lawyerrag/backend:"):
                return Mock(returncode=1, stderr="Error: No such image: lawyerrag/backend:v3.0.27")
            return Mock(returncode=0, stderr="")

        with patch.object(adapter, "run", side_effect=command) as run, \
             patch.object(adapter.shutil, "disk_usage", return_value=Mock(free=2 * 1024**3)), \
             patch.object(adapter.subprocess, "run", side_effect=inspect):
            with self.assertRaisesRegex(RuntimeError, "refusing overwrite"):
                instance.prepare("a" * 40)
        instance.stage.assert_not_called()
        self.assertFalse((instance.root / "manifests" / ("a" * 40 + ".json")).exists())
        self.assertFalse(any(call.args[0][:2] == ["docker", "tag"] for call in run.call_args_list))

    def test_prepare_unexpected_docker_inspect_error_fails_closed(self):
        instance = self.prepare_fixture()

        def command(argv, **kwargs):
            if argv[:3] == ["gh", "release", "list"]:
                return json.dumps([{"tagName": "v3.0.26", "isDraft": False, "isPrerelease": False}])
            return ""

        with patch.object(adapter, "run", side_effect=command) as run, \
             patch.object(adapter.shutil, "disk_usage", return_value=Mock(free=2 * 1024**3)), \
             patch.object(
                 adapter.subprocess,
                 "run",
                 return_value=Mock(returncode=2, stderr="Cannot connect to the Docker daemon"),
             ):
            with self.assertRaisesRegex(RuntimeError, "Docker image inspection failed; refusing tag overwrite"):
                instance.prepare("a" * 40)
        instance.stage.assert_not_called()
        self.assertFalse((instance.root / "manifests" / ("a" * 40 + ".json")).exists())
        self.assertFalse(any(call.args[0][:2] == ["docker", "tag"] for call in run.call_args_list))

    def test_prepare_mixed_docker_inspect_stderr_exit_1_fails_closed(self):
        instance = self.prepare_fixture()

        def command(argv, **kwargs):
            if argv[:3] == ["gh", "release", "list"]:
                return json.dumps([{"tagName": "v3.0.26", "isDraft": False, "isPrerelease": False}])
            return ""

        with patch.object(adapter, "run", side_effect=command) as run, \
             patch.object(adapter.shutil, "disk_usage", return_value=Mock(free=2 * 1024**3)), \
             patch.object(
                 adapter.subprocess,
                 "run",
                 return_value=Mock(
                     returncode=1,
                     stderr="Error response from daemon: No such image: lawyerrag/backend:v3.0.27\npermission denied",
                 ),
             ):
            with self.assertRaisesRegex(RuntimeError, "Docker image inspection failed; refusing tag overwrite"):
                instance.prepare("a" * 40)
        instance.stage.assert_not_called()
        self.assertFalse((instance.root / "manifests" / ("a" * 40 + ".json")).exists())
        self.assertFalse(any(call.args[0][:2] == ["docker", "tag"] for call in run.call_args_list))

    def test_settled_workflow_regression_is_negative_health_not_unknown_success(self):
        instance, manifest = self.fixture()
        instance.legacy.application_workflow.side_effect = RuntimeError("broken navigation")
        result = instance.check("a" * 40, adapter.digest(manifest))
        self.assertFalse(result["healthy"])
        self.assertFalse(result["workflowPassed"])
        self.assertEqual(result["rolloutState"], "settled")

    def test_wrong_identity_never_authorizes_rollback_from_negative_health(self):
        instance, manifest = self.fixture()
        instance.legacy.live_revision.return_value = {"sha": "b" * 40}
        with self.assertRaisesRegex(RuntimeError, "revision"):
            instance.check("a" * 40, adapter.digest(manifest))
        instance.legacy.application_workflow.assert_not_called()

    def test_target_change_during_health_observation_stays_unknown(self):
        instance, manifest = self.fixture()
        instance.legacy.live_revision.side_effect = [{"sha": "a" * 40}, {"sha": "b" * 40}]
        with self.assertRaisesRegex(RuntimeError, "changed"):
            instance.check("a" * 40, adapter.digest(manifest))

    def test_tampered_artifact_does_not_run_production_observation(self):
        instance, _ = self.fixture()
        with self.assertRaisesRegex(RuntimeError, "artifact"):
            instance.check("a" * 40, "b" * 64)
        instance.legacy.live_revision.assert_not_called()

    def test_retagged_release_is_rejected_before_use(self):
        with tempfile.TemporaryDirectory() as directory:
            instance = adapter.Adapter.__new__(adapter.Adapter)
            instance.root = Path(directory)
            manifest = {"revision": "a" * 40, "tag": "v1.0.0", "images": {"backend": "original"}}
            adapter.save(instance.root / "manifests" / ("a" * 40 + ".json"), manifest)
            instance.manifest = Mock(return_value={**manifest, "images": {"backend": "replaced"}})
            with self.assertRaisesRegex(RuntimeError, "identity changed"):
                instance.load("a" * 40)

    def test_configured_build_minimum_reaches_legacy_deployment_and_is_restored(self):
        instance, manifest = self.fixture()
        instance.root = Path(instance.c["releaseLock"]).parent
        instance.c["minimumBuildFreeGiB"] = 5
        sha = "a" * 40
        artifact = adapter.digest(manifest)
        adapter.save(instance.root / "staging" / (sha + ".json"), {"passed": True, "artifactSha256": artifact})
        before = os.environ.get("MIN_RELEASE_FREE_GIB")
        seen = []
        instance.legacy = Mock()
        instance.legacy.deploy.side_effect = lambda _: seen.append(os.environ.get("MIN_RELEASE_FREE_GIB"))
        instance.check = Mock(return_value={"healthy": True})
        self.assertEqual(instance.deploy(sha, artifact), {"healthy": True})
        self.assertEqual(seen, ["5"])
        self.assertEqual(os.environ.get("MIN_RELEASE_FREE_GIB"), before)
        instance.legacy.deploy.side_effect = RuntimeError("deployment failed")
        with self.assertRaisesRegex(RuntimeError, "deployment failed"):
            instance.deploy(sha, artifact)
        self.assertEqual(os.environ.get("MIN_RELEASE_FREE_GIB"), before)

    def test_deploy_converts_exit_75_to_release_deferred(self):
        instance, manifest = self.fixture()
        sha = "a" * 40
        artifact = adapter.digest(manifest)
        adapter.save(instance.root / "staging" / (sha + ".json"), {"passed": True, "artifactSha256": artifact})
        instance.legacy = Mock()
        instance.legacy.deploy.side_effect = RuntimeError(
            "Deployment did not complete (exit 75); see scoped deployment log"
        )
        with self.assertRaisesRegex(
            RuntimeError, r"Release deferred: deployment lock busy or storage/disk pressure \(exit 75\)"
        ):
            instance.deploy(sha, artifact, rollback=False)

    def test_rollback_uses_prepare_k3s_tools_checks_out_previous_sha_and_sets_state_files(self):
        instance, manifest = self.fixture()
        baseline_sha = "a" * 40
        failed_sha = "f" * 40
        artifact = adapter.digest(manifest)

        legacy_dir = instance.root / "legacy"
        legacy_dir.mkdir()
        legacy_adapter = legacy_dir / "lawyerrag-release.py"
        legacy_adapter.write_text("# legacy\n")
        prepare_tools = legacy_dir / "prepare-k3s-tools.py"
        prepare_tools.write_text("# tools\n")
        instance.c["legacyAdapter"] = str(legacy_adapter)

        tool_root = legacy_dir / "k3s-release-tools" / f"{baseline_sha}-abc"
        deploy_script = tool_root / "scripts" / "k3s" / "deploy-release.sh"
        deploy_script.parent.mkdir(parents=True)
        deploy_script.write_text("#!/usr/bin/env bash\nexit 0\n")

        instance.legacy.live_revision.return_value = {"sha": failed_sha}

        def fake_git(*args):
            if args == ("status", "--porcelain", "--untracked-files=no"):
                return ""
            if args == ("checkout", "--detach", baseline_sha):
                return ""
            if args == ("rev-parse", "HEAD"):
                return baseline_sha
            raise AssertionError(f"unexpected git call: {args}")

        instance.legacy.git.side_effect = fake_git
        instance._check = Mock(return_value={"deployedSha": baseline_sha, "healthy": True, "rolloutState": "settled"})

        run_calls = []

        def fake_run(argv, **kwargs):
            run_calls.append((argv, kwargs))
            if argv[0] == sys.executable and argv[1] == str(prepare_tools):
                return f"noise line\n{tool_root}"
            return ""

        with patch.object(adapter, "run", side_effect=fake_run):
            result = instance.deploy(baseline_sha, artifact, rollback=True, failed_sha=failed_sha)

        self.assertEqual(result["deployedSha"], baseline_sha)
        instance.legacy.git.assert_any_call("status", "--porcelain", "--untracked-files=no")
        instance.legacy.git.assert_any_call("checkout", "--detach", baseline_sha)
        instance.legacy.git.assert_any_call("rev-parse", "HEAD")

        self.assertEqual(len(run_calls), 2)
        self.assertEqual(run_calls[0][0], [sys.executable, str(prepare_tools), str(instance.source), baseline_sha])
        self.assertEqual(run_calls[0][1]["timeout"], 120)

        deploy_argv, deploy_kwargs = run_calls[1]
        self.assertEqual(
            deploy_argv,
            [
                str(deploy_script),
                "v1.0.0",
                baseline_sha,
                "lawyerrag/backend:v1.0.0",
                "lawyerrag/reports-ui:v1.0.0",
            ],
        )
        self.assertEqual(deploy_kwargs["timeout"], 1800)
        self.assertEqual(deploy_kwargs["log"], instance.root / f"rollback-{baseline_sha}.log")
        self.assertEqual(deploy_kwargs["env"]["DEPLOYED_TAG_FILE"], str(instance.source / ".deployed-release-tag"))
        self.assertEqual(deploy_kwargs["env"]["DEPLOYED_SHA_FILE"], str(instance.source / ".deployed-release-sha"))
        self.assertEqual(deploy_kwargs["env"]["DEPLOY_TOOL_ROOT"], str(tool_root))
        instance._check.assert_called_once_with(baseline_sha, artifact)

    def test_rollback_skips_redeploy_when_baseline_live_and_refuses_mismatched_failed_sha(self):
        instance, manifest = self.fixture()
        baseline_sha = "a" * 40
        failed_sha = "f" * 40
        newer_sha = "9" * 40
        artifact = adapter.digest(manifest)
        instance._check = Mock(return_value={"deployedSha": baseline_sha, "healthy": True, "rolloutState": "settled"})

        # 1. Baseline already live: returns _check directly without redeploying.
        instance.legacy.live_revision.return_value = {"sha": baseline_sha}
        with patch.object(adapter, "run") as run_mock:
            result = instance.deploy(baseline_sha, artifact, rollback=True, failed_sha=failed_sha)
        self.assertEqual(result["deployedSha"], baseline_sha)
        run_mock.assert_not_called()
        instance.legacy.git.assert_not_called()
        instance._check.assert_called_once_with(baseline_sha, artifact)

        # 2. Newer/unrelated release is live: refuses rollback overwrite.
        instance._check.reset_mock()
        instance.legacy.live_revision.return_value = {"sha": newer_sha}
        with patch.object(adapter, "run") as run_mock:
            with self.assertRaisesRegex(RuntimeError, "refusing rollback overwrite"):
                instance.deploy(baseline_sha, artifact, rollback=True, failed_sha=failed_sha)
        run_mock.assert_not_called()
        instance.legacy.git.assert_not_called()
        instance._check.assert_not_called()

        # 3. Missing AUTOCODE_FAILED_SHA refuses rollback overwrite (deploy & main).
        instance._check.reset_mock()
        instance.legacy.live_revision.return_value = {"sha": failed_sha}
        with patch.object(adapter, "run") as run_mock:
            with self.assertRaisesRegex(RuntimeError, "Exact AUTOCODE_FAILED_SHA required"):
                instance.deploy(baseline_sha, artifact, rollback=True)
        run_mock.assert_not_called()
        instance.legacy.git.assert_not_called()
        instance._check.assert_not_called()

        cfg_path = instance.root / "adapter-config.json"
        cfg_path.write_text(json.dumps({"stateDirectory": str(instance.root), "targetId": "isolated-test"}))
        with patch.object(adapter, "Adapter", return_value=instance), \
             patch.object(sys, "argv", ["native-release-adapter.py", "--config", str(cfg_path), "rollback"]), \
             patch.dict(os.environ, {"AUTOCODE_SHA": baseline_sha, "AUTOCODE_TARGET_ID": "isolated-test", "AUTOCODE_ARTIFACT_SHA256": artifact}, clear=False):
            os.environ.pop("AUTOCODE_FAILED_SHA", None)
            with self.assertRaisesRegex(RuntimeError, "Exact AUTOCODE_FAILED_SHA required"):
                adapter.main()

    def test_rollback_fails_closed_when_prepare_k3s_tools_missing_or_outside_root(self):
        instance, manifest = self.fixture()
        baseline_sha = "a" * 40
        failed_sha = "f" * 40
        artifact = adapter.digest(manifest)
        legacy_dir = instance.root / "legacy"
        legacy_dir.mkdir()
        legacy_adapter = legacy_dir / "lawyerrag-release.py"
        legacy_adapter.write_text("# legacy\n")
        instance.c["legacyAdapter"] = str(legacy_adapter)
        instance.legacy.live_revision.return_value = {"sha": failed_sha}
        instance.legacy.git.side_effect = lambda *args: baseline_sha if args == ("rev-parse", "HEAD") else ""

        # Missing prepare-k3s-tools.py fails closed (no fallback to self.source).
        with patch.object(adapter, "run") as run_mock:
            with self.assertRaisesRegex(RuntimeError, "helper is missing"):
                instance.deploy(baseline_sha, artifact, rollback=True, failed_sha=failed_sha)
        run_mock.assert_not_called()

        # Tool root outside k3s-release-tools/ fails closed.
        prepare_tools = legacy_dir / "prepare-k3s-tools.py"
        prepare_tools.write_text("# tools\n")
        outside_root = instance.root / "outside-tools"
        outside_script = outside_root / "scripts" / "k3s" / "deploy-release.sh"
        outside_script.parent.mkdir(parents=True)
        outside_script.write_text("#!/usr/bin/env bash\nexit 0\n")
        with patch.object(adapter, "run", return_value=str(outside_root)) as run_mock:
            with self.assertRaisesRegex(RuntimeError, "outside k3s-release-tools"):
                instance.deploy(baseline_sha, artifact, rollback=True, failed_sha=failed_sha)
        self.assertEqual(run_mock.call_count, 1)

    def test_stage_leaves_canonical_compose_unchanged_on_success_and_failure(self):
        instance, manifest = self.fixture()
        compose_path = instance.root / "compose.json"
        canonical_doc = {
            "name": "autocode_lawyerrag_staging",
            "services": {
                "backend": {"image": "sha256:" + "0" * 64},
                "backend-worker": {"image": "sha256:" + "0" * 64},
                "reports-ui": {"image": "sha256:" + "0" * 64},
            },
            "networks": {"isolated": {"internal": True}},
        }
        canonical_bytes = (json.dumps(canonical_doc, indent=2) + "\n").encode("utf-8")
        compose_path.write_bytes(canonical_bytes)
        instance.c["stagingCompose"] = str(compose_path)
        instance.c["alembicPath"] = "/app/apps/backend/alembic.ini"
        instance.c["stagingObservationSeconds"] = 0

        seen_files = []

        def fake_stage_run(argv, **kwargs):
            if argv[:2] == ["docker", "compose"]:
                p_idx = argv.index("-p")
                f_idx = argv.index("-f")
                self.assertEqual(argv[p_idx + 1], "autocode_lawyerrag_staging")
                temp_path = Path(argv[f_idx + 1])
                self.assertNotEqual(temp_path.resolve(), compose_path.resolve())
                self.assertTrue(temp_path.exists())
                self.assertEqual(temp_path.stat().st_mode & 0o777, 0o600)
                seen_files.append(temp_path)
            if "lawyer_rag.workflows.deployment_probe" in argv and "start" in argv:
                return "dapr-probe-" + "a" * 32
            if argv[-2:] == ["-q", "backend"] or argv[-2:] == ["-q", "backend-worker"]:
                return "cid-backend"
            if argv[-2:] == ["-q", "reports-ui"]:
                return "cid-ui"
            if argv == ["docker", "inspect", "cid-backend"]:
                return json.dumps([{"Image": BACKEND_ID, "State": {"Running": True}}])
            if argv == ["docker", "inspect", "cid-ui"]:
                return json.dumps([{"Image": UI_ID, "State": {"Running": True}}])
            return ""

        with patch.object(adapter, "run", side_effect=fake_stage_run):
            result = instance.stage(manifest)
        self.assertTrue(result["passed"])
        self.assertEqual(compose_path.read_bytes(), canonical_bytes)
        self.assertTrue(seen_files)
        for temp_path in set(seen_files):
            self.assertFalse(temp_path.exists())

        # Failure path: canonical compose still byte-for-byte unchanged and temp file cleaned up.
        seen_fail_files = []

        def failing_stage_run(argv, **kwargs):
            if argv[:2] == ["docker", "compose"]:
                f_idx = argv.index("-f")
                seen_fail_files.append(Path(argv[f_idx + 1]))
            raise RuntimeError("staging step failed")

        with patch.object(adapter, "run", side_effect=failing_stage_run):
            with self.assertRaisesRegex(RuntimeError, "staging step failed"):
                instance.stage(manifest)
        self.assertEqual(compose_path.read_bytes(), canonical_bytes)
        self.assertEqual(len(seen_fail_files), 1)
        self.assertFalse(seen_fail_files[0].exists())

    def test_build_minimum_remains_positive_and_defaults_to_existing_policy(self):
        instance, _ = self.fixture()
        self.assertEqual(instance.minimum_free_gib, 30)
        for value in [0, -1, False, "5"]:
            instance.c["minimumBuildFreeGiB"] = value
            with self.assertRaisesRegex(RuntimeError, "positive integer"):
                _ = instance.minimum_free_gib


if __name__ == "__main__":
    unittest.main()
