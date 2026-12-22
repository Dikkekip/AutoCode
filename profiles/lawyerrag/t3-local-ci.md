# LawyerRAG local CI and remote builds

The existing T3 dispatcher runs backend checks locally and can send the Reports UI
build to a second machine. The two jobs have separate receipts. A UI archive never
approves a PR or authorizes a deployment. No GitHub runner or second dispatcher is
needed.

## Backend checks

This profile accepts the reviewed backend Python scope enforced by
`verify-t3-backend.mjs`. For the proposed merge into current main it runs Ruff,
focused tests, the baseline suite and six schema checks. It also validates the
repository and release rules, CI workflows, changed files for secrets, OpenAPI,
imports, MCP and Prosesskriv with disposable PostgreSQL, changed tests, any
additional applicable backend suites and the repository's CI aggregate.
The test sets overlap. Unsupported scope or changed dependency inputs block a pass.

The backend job has 20 minutes for its checks, including the full contract
suite. The Docker client allows another 20 seconds for shutdown. The disposable
PostgreSQL instance expires after 22 minutes 30 seconds, and delivery renews
its project lease for 23 minutes before starting the database. Detached
preflight builds continue to run without holding the project lease.

Build the backend image with `Dockerfile.t3-local-ci` in a private context containing
only the Dockerfile, the reviewed Linux `uv` executable (tested with 0.12.3),
`apps/backend/uv.lock` and the three `pyproject.toml` files in the Dockerfile.
Use the exact upstream revision. The locked installation excludes the application
and its two local packages. Their sources come from the tested tree at runtime.

For a separate installation test of all four application wheels, use the ingestion
lockfile as well. For example, the ingestion service needs ReportLab, which is
absent from the backend lock. Check the downloaded wheel against the SHA-256 in
`apps/ingestion/uv.lock`. Install into a temporary directory with the network
disabled and run `test_dependency_import_smoke.py` outside the source tree so
imports exercise the installed packages. This test does not publish a status.

Use immutable local Docker image IDs for every job. The tested tools are Python
3.11, pgvector with PostgreSQL 16 (postgres UID 999), Gitleaks 8.24.3, actionlint
1.7.12 and Swagger CLI 4.0.4. The Swagger image uses a locked, script-free install
of `@apidevtools/swagger-cli` on Node 24 and runs its `bin/swagger-cli.js` as the
entrypoint. The backend container shares only the disposable database's isolated
network namespace. Test jobs receive read-only sources, temporary writable space,
CPU and memory limits, and no host credentials. All job images must exist locally.

Add the following fields to the private `continuous.delivery` settings after
independent review of the images and the current GitHub workflow tree. Replace
each placeholder. Use `dependencyDigest(checkout)` exported by `t3-local-ci.mjs`
on the same checkout used for the image. Keep all existing review, approval,
repository identity and release settings.

```json
{
  "requiredCheck": "AutoCode / Local CI",
  "localCi": {
    "mode": "isolated-backend-v1",
    "context": "AutoCode / Local CI",
    "preflight": true,
    "publish": true,
    "reportOnHold": true,
    "dependencies": "<64 hex digits>",
    "images": {
      "backend": "sha256:<backend image ID>",
      "postgres": "sha256:<database image ID>",
      "gitleaks": "sha256:<scanner image ID>",
      "actionlint": "sha256:<workflow linter image ID>",
      "swagger": "sha256:<OpenAPI validator image ID>"
    }
  }
}
```

The adapter checks that repository Actions are disabled and deployment workflows
remain disabled. It never changes GitHub settings. During a quota hold the existing
applied tick can test the current watched change or the oldest ready candidate.
It releases the project lease for the build. Two attempts per input are allowed
with a 30-minute delay. The evidence binds the reviewed SHA, verification receipt,
base, merged tree, runner code and image identities.

With all three switches enabled, a later quota hold permits one status-only
attempt for an already watched PR. The host verifies ownership, the current PR,
main and the complete cached proof before posting a success. It verifies the
returned GitHub status ID against the PR and records it privately. Other ticks
do not poll GitHub for that result. A failed test produces no success status.
The designated coordinator still owns creation, repair, merging and observation
of closure. It checks the status against the journal and enforces all other
checks and reviews. If main changes, the new integration needs its own proof
before the same status context can be updated.

## Restricted Reports UI worker

Use the OpenSSH server on the worker's Tailscale address. The user needs access
to the pinned GitHub origin, a clean repository at `/data/projects/lawyerrag-build`
and Docker. The build helper needs Python 3.12 or newer, GNU tar and gzip.
Provision the pinned Node image in `remote/build-reports-ui`. Install that helper
at the path in `remote/reports-ui-wrapper.py.in`, owned by the worker user, with
mode 0700 on the helper and its private directory. Use a separate local 0700
directory for the wrapper. Substitute the actual UID, home, escaped source and
destination IPv4 addresses and SSH port in the example wrapper during setup.
Check its digest constant and the dispatcher helper pin against the installed
helper. Install the wrapper as an owned regular file with mode 0700.

Generate a dedicated Ed25519 key on the dispatcher. Keep the private key there.
Back up the worker's authorized keys privately. Add the public key exactly once
with these options, replacing the example peer and path.

```text
from="100.64.0.1/32",restrict,command="/usr/bin/python3 -I /home/builder/.lawyerrag-reports-ui/wrapper.py" ssh-ed25519 <dedicated public key>
```

Store `id_ed25519`, `id_ed25519.pub` and `known_hosts` beside the journal in
`remote-build/` with directory mode 0700 and file modes 0600. Pin the server's
Ed25519 key using an independent trusted channel. The one-line host entry must
match the configured IP and port. Hash the complete files, including newlines.
Add the following example object under `continuous.remoteUi`.

```json
{
  "mode": "restricted-reports-ui-v1",
  "source": "100.64.0.1",
  "host": "100.64.0.2",
  "port": 22,
  "user": "builder",
  "knownHostsSha256": "<sha256 of known_hosts>",
  "publicKeySha256": "<sha256 of id_ed25519.pub>"
}
```

Check denial of an empty command, a shell command, extra arguments, PTYs and
port forwarding. The worker accepts only `reports-ui <sha>` with a 40-character
lowercase hexadecimal SHA. It fetches main into a temporary bare repository and
verifies the revision is on its history. It installs locked dependencies with scripts
disabled from manifests alone. Compilation runs offline with four CPUs and
6 GiB of memory. The worker checks the asset links, archive and digest, then
retains the latest verified archive and `summary.json` in its private directory.
The dispatcher validates the revision, UI tree, tool versions and digest before
recording success. It skips identical UI trees and backs off failed connections
from five minutes to two hours. Builds use the local tracking ref refreshed by
the existing delivery, discovery and release paths.

## Operating and rollback

Use `doctor`, `status` and a dry `tick` with the private config. Inspect
`delivery.localCi.last`, `delivery.localCi.report`, `delivery.next` and
`remoteUi`. A quota hold preserves the configured reserves. A held or started
report needs the guarded coordinator handoff to reconcile its GitHub receipt.
Never retry an ambiguous write by hand or clear evidence to bypass a hold.

Before changing configuration, pause intake and wait for active work and
unconfirmed operations to settle. Retain the private journal. Back up the runtime
reference, operator instructions and configuration together. Switch reviewed
revisions while holding the project lease and verify the operator digest.
To disable remote builds, remove `continuous.remoteUi` and revoke just the
dedicated public key on the worker. To restore the original hosted gate, remove
`localCi` and restore `requiredCheck` to `Required CI`. Hosted checks will stay
pending while Actions remain disabled. Changing GitHub settings or deploying
the archive is a separate operation.
