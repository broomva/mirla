# Disposable local computers

PA-03–05 and PA-15. The trusted server supplies a local Docker Unix socket,
an approved immutable image ID, time and output limits, the admitted execution and host callbacks
bound to it. Use `authorize` to check current work permission and reopen each
input reference before preparation, launch and output release. Rebuild and
staging require the same owner, agent revision, workspace, goal and grant. Only expose the task fields to a planner.
Keep the Docker daemon, policy, workspace execution and broker handles private.

- Resolve each revision through current workspace access. For connected
  sources use the broker on each operation, check the receipt and independently
  authorize the released bytes. Reject unavailable or revoked data. A disconnect
  cannot recall input bytes already delivered to a worker.
- Resolve each package against an approved catalog by exact name, version and
  digest. Return an offline Bash installer or null. Include its dependencies
  in the approved payload. The digest covers the complete installer. A denial
  stops preparation before compute starts. The policy callbacks must enforce
  their own transport deadlines, response sizes and grants.
- Use a trusted credential-free Linux image containing GNU timeout, Python 3.11+
  at /usr/bin/python3, Bash and approved tools. The engine must enforce cgroup
  limits. Image pulls, image volumes, host binds and external networking are
  disabled. The trusted entrypoint runs as root with only UID/GID switching and
  process termination capabilities. It runs each installer and the submitted
  Bash script as UID 65534 with an empty capability set and a minimal environment.
- Read ordered files at /input/0, /input/1 and so on. Work in /scratch and
  write requested regular files at /stage/0 onward. All mounts are disposable
  tmpfs. Bash starts with errexit, nounset and pipefail. Each script must
  save each background job's PID from `$!` and propagate its exit status
  with `wait "$pid" || exit "$?"`. Bare `wait` hides job failures. The
  supervisor rejects unfinished jobs but cannot recover a status the script
  discards. Linux subreaper support and Python ctypes are required.
  Use files for results and diagnostics. Process output is discarded.
  No worker survives between invocations. A watchdog also bounds a lost
  client connection.
- Each invocation allows up to 32 inputs and eight installers sharing 12 MiB,
  128 KiB of code, 32 MiB of scratch, 256 MiB of memory, one CPU, 48 processes,
  at most 60 seconds shared across installs and execution, and up to 16 exports
  totaling at most 4 MiB. Admission, cumulative reservations and concurrency
  across invocations belong to the caller.
- Treat all returned bytes as untrusted. Keep checks and hidden test oracles
  outside the worker. Stage individual files against the observed base, then
  use workspace verification and publication. The private procedure records
  code, image, package and input pins, limits and output hashes. The checkpoint
  excludes code, file bodies, credentials and grants. Supply only nonsecret
  references and credential-free content. This interface cannot detect secrets
  deliberately embedded in submitted files or programs.
- Rebuild from the stored manifest with fresh authority, approved installers
  and immutable input revisions. Recheck the result independently. Container
  state is never serialized. ZIP timestamps can change the byte digest.
  Publication remains per file. There is no multi-file commit or live worker RPC.

## Local tests

Set MIRLA_DOCKER_SOCKET to a local absolute socket path and MIRLA_TEST_IMAGE
to the full sha256 image ID of a preloaded image meeting the requirements
above with Node, sed and GNU coreutils. No image is downloaded. Set
MIRLA_TEST_SOCKET to the disposable PostgreSQL socket used by CI. Run
`bun test packages/sandbox` and `bun run check`. Missing settings skip the
corresponding integration tests. A configured broken engine fails the tests.

The synthetic A2/A19 checks install the locked ExcelJS distribution offline,
reopen and edit XLSX files, and compare both builds with the external grader.
A34 checks a fixed-column regression, changed columns and held-out values.
A8/A20 cover failed execution, conflicting publication and disconnected reads.
A36 checks an editable HTML brief and heading structure only. Blind audience
review, visual quality, full accessibility, live providers, model behavior
and production isolation assurance remain outside these tests.
