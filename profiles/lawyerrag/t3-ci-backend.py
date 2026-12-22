"""Run the LawyerRAG backend PR checks inside a disposable container."""

import json
import os
import subprocess
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT = Path("/work")
BACKEND = ROOT / "apps/backend"
PG = "mcp_test:disposable_ci_only@127.0.0.1:5432/"
PYTHON = "/venv/bin/python"
RUFF = "/venv/bin/ruff"


def run(*args, cwd=ROOT, env=None):
    subprocess.run(args, check=True, cwd=cwd, env=env)


def pytest(name, paths, *, minimum=1, cwd=BACKEND, allow_skip=False, **variables):
    report = Path("/tmp") / f"{name}.xml"
    run(
        PYTHON,
        "-m",
        "pytest",
        "-q",
        "-p",
        "no:cacheprovider",
        "-o",
        "addopts=",
        "--junitxml",
        str(report),
        *paths,
        cwd=cwd,
        env={**os.environ, **variables},
    )
    cases = ET.parse(report).findall(".//testcase")
    skipped = sum(c.find("skipped") is not None for c in cases)
    if len(cases) - skipped < minimum or (skipped and not allow_skip):
        raise RuntimeError(f"Missing or skipped required {name} tests")
    if any(
        case.find("failure") is not None or case.find("error") is not None
        for case in cases
    ):
        raise RuntimeError(f"Unsuccessful {name} tests")
    return {"passed": len(cases) - skipped, "skipped": skipped}


def main():
    sys.path.insert(0, str(ROOT))
    from scripts.classify_ci_changes import classify

    paths = json.loads(sys.argv[1])
    flags = classify(paths)
    if not flags["backend"] or any(
        enabled
        for key, enabled in flags.items()
        if key
        not in {"backend", "smart_scan", "agent_bridge", "backend_full_contracts"}
    ):
        raise RuntimeError("The local backend lane cannot attest this change")
    run(PYTHON, "scripts/check_repository_integrity.py")
    run(PYTHON, "-m", "unittest", "discover", "-s", "tests", "-p", "test_ci_*.py")
    run(PYTHON, "scripts/check_backend_test_paths.py")
    run(PYTHON, "scripts/check_release_guardrails.py")
    run("/bin/bash", "scripts/guardrails/verify-release-tag-order.sh")
    run(RUFF, "check", "--no-cache", ".", "--select", "F821,E9", cwd=BACKEND)
    suites = {"imports": pytest("imports", ["tests/test_dependency_import_smoke.py"])}
    mcp_url = f"postgresql+asyncpg://{PG}mcp_test"
    suites["mcp"] = pytest(
        "mcp",
        [
            f"tests/test_mcp_{kind}_postgres.py"
            for kind in ("connections", "context", "research", "capabilities")
        ],
        minimum=2,
        MCP_RECEIPT_TEST_DATABASE_URL=mcp_url,
        MCP_CONTEXT_TEST_DATABASE_URL=mcp_url,
    )
    suites["prosesskriv"] = pytest(
        "prosesskriv",
        ["tests/test_prosesskriv.py"],
        minimum=20,
        PROSESSKRIV_TEST_DSN=f"postgresql+psycopg://{PG}prosesskriv_test",
        POSTGRES_SSLMODE="disable",
    )
    if flags["agent_bridge"]:
        run(
            RUFF,
            "check",
            "--no-cache",
            "libs/common/src/lawyer_rag_common/agent_bridge",
            "libs/common/tests/test_agent_bridge.py",
            "scripts/mcp_research_audit.py",
            "scripts/test_mcp_research_audit.py",
        )
        suites["bridge"] = pytest(
            "bridge",
            [
                "libs/common/tests/test_agent_bridge.py",
                "libs/common/tests/test_mcp_proxy_tools.py",
                "libs/common/tests/test_mcp_client_transport.py",
                "scripts/test_mcp_research_audit.py",
            ],
            cwd=ROOT,
        )
        suites["hosted_mcp"] = pytest(
            "hosted_mcp",
            [
                "tests/test_mcp_server.py",
                "tests/test_mcp_research.py",
                "tests/test_mcp_capabilities.py",
                "tests/test_mcp_backend_parity.py",
                "tests/test_agent_bridge_deployment.py",
            ],
        )
    if flags["smart_scan"]:
        suites["smart_scan"] = pytest(
            "smart_scan", ["lawyer_rag/tests/test_smart_scan_golden_benchmark.py"]
        )
        dataset = "apps/backend/lawyer_rag/data/eval_sets/smart_scan/barnevern/full_vedlegg/v1/"
        run(
            PYTHON,
            "scripts/benchmark_smart_scan_full_vedlegg.py",
            "--dataset",
            dataset + "cases.json",
            "--recorded-output",
            dataset + "recorded_outputs/smoke.json",
            "--profile",
            "smoke",
            "--output-dir",
            "/tmp/smartscan-eval",
            "--quality-gate",
        )
    # Keep the selected contract suite in addition to the separate mandatory six schema checks.
    if flags["backend_full_contracts"]:
        suites["contracts"] = pytest(
            "contracts",
            ["tests/contracts", "-m", "contract or openapi or backward_compat"],
            allow_skip=True,
        )
    changed_tests = [
        p.removeprefix("apps/backend/")
        for p in paths
        if Path(p).name.startswith("test_")
    ]
    if not changed_tests:
        raise RuntimeError("Missing regression tests")
    suites["changed"] = pytest("changed", changed_tests)
    print(
        "LOCAL_BACKEND_RESULT "
        + json.dumps({"suites": suites, "flags": flags}, sort_keys=True)
    )


if __name__ == "__main__":
    main()
