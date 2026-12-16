"""Trusted entrypoint inside the disposable container. No host execution."""
import base64
import ctypes
import json
import os
import stat
import subprocess
import sys
import time

# Adopt orphaned descendants, including those that changed process groups.
PR_SET_CHILD_SUBREAPER = 36
if ctypes.CDLL(None).prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0:
    sys.exit(25)

request = json.load(sys.stdin)
deadline = time.monotonic() + request["seconds"]
os.umask(0o022)
for index, content in enumerate(request["inputs"]):
    with open(f"/input/{index}", "xb") as target:
        target.write(base64.b64decode(content, validate=True))

for index, code in enumerate([*request["installers"], request["code"]]):
    path = f"/input/script-{index}"
    with open(path, "xb") as target:
        target.write(base64.b64decode(code, validate=True))
    try:
        result = subprocess.run(
            ["/bin/bash", "-euo", "pipefail", path],
            user=65534, group=65534, extra_groups=[], cwd="/scratch",
            env={"HOME": "/scratch", "TMPDIR": "/scratch",
                 "PATH": "/usr/local/bin:/usr/bin:/bin"},
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL, timeout=deadline - time.monotonic(),
        )
    except subprocess.TimeoutExpired:
        sys.exit(20)
    if result.returncode:
        sys.exit(21 if index < len(request["installers"]) else 22)

    # A completed shell must have joined all its jobs before the next phase.
    try:
        os.waitpid(-1, os.WNOHANG)
    except ChildProcessError:
        pass
    else:
        sys.exit(25)

# Read owner-only results as their creator without granting a DAC override.
os.setgroups([])
os.setgid(65534)
os.setuid(65534)

# The stage mount point cannot be replaced. Check the opened descriptor,
# never a pathname checked before opening. Return only requested slots.
remaining = request["bytes"]
outputs = []
for index in range(request["count"]):
    fd = os.open(f"/stage/{index}", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as source:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 65534 or info.st_nlink != 1:
            sys.exit(23)
        data = source.read(remaining + 1)
        remaining -= len(data)
        if remaining < 0:
            sys.exit(24)
        outputs.append(base64.b64encode(data).decode("ascii"))
json.dump(outputs, sys.stdout)
