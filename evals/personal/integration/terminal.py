"""Run only the fixed offline meeting replay. Never print unverified worker data."""
import json
import os
from pathlib import Path
import re
import select
import subprocess
import sys
import time

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from verify import check_turn, check_release


def unique_fields(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("Duplicate worker field")
    return fields


def read_response(stream):
    deadline = time.monotonic() + 30
    line = bytearray()
    while len(line) < 8192:
        remaining = deadline - time.monotonic()
        if remaining <= 0 or not select.select([stream], [], [], remaining)[0]:
            raise TimeoutError
        chunk = os.read(stream.fileno(), 8192 - len(line))
        if not chunk:
            break
        line.extend(chunk)
        if b"\n" in line:
            if line.count(b"\n") != 1 or not line.endswith(b"\n"):
                break
            return json.loads(line.decode("utf-8"), object_pairs_hook=unique_fields)
    raise ValueError("Invalid worker frame")


def run(interactive):
    from client import run as client

    socket = os.environ.get("MIRLA_TEST_SOCKET", "")
    if not re.fullmatch(r"/tmp/mirla\.[0-9a-f]{32}", socket):
        raise ValueError("Use the disposable terminal runner")
    seen = []
    with subprocess.Popen(
        ["bun", "--no-env-file", str(HERE / "worker.ts")],
        env={"PATH": os.environ["PATH"], "MIRLA_TEST_SOCKET": socket},
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    ) as worker:
        def exchange(request):
            if seen and request["session"] != seen[0][0]["session"]:
                raise ValueError("Session changed")
            worker.stdin.write(json.dumps(request, separators=(",", ":")).encode() + b"\n")
            worker.stdin.flush()
            response = read_response(worker.stdout)
            check_turn(request, response, len(seen)+1)
            seen.append((request.copy(), response))
            return {k: response[k] for k in ("session", "turn", "text")}

        try:
            receipts = client(exchange, interactive=interactive)
            worker.stdin.close()
            if worker.wait(timeout=10) or worker.stdout.read(1):
                raise ValueError("Unexpected worker exit or extra response")
            check_release(seen, receipts)
            if interactive:
                print(file=sys.stderr)
            for (_, row), receipt in zip(seen, receipts):
                print(json.dumps({**row, "released": receipt["released"],
                                  "liveContinuity": "pending"}), file=sys.stderr)
        finally:
            if worker.poll() is None:
                worker.kill()


if __name__ == "__main__":
    try:
        if sys.argv[1:] not in ([], ["--interactive"]):
            raise ValueError
        run(bool(sys.argv[1:]))
    except (Exception, KeyboardInterrupt):
        sys.exit("Terminal verification incomplete. Check the fixture, worker and local receipts.")
