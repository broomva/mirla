"""Exercise raw worker frames before they can reach the terminal."""
import contextlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import terminal
import verify


class TerminalTests(unittest.TestCase):
    def test_duplicate_grade_blocks_second_release(self):
        reader, writer = os.pipe()
        output = io.StringIO()
        with (os.fdopen(reader, "rb") as stream, os.fdopen(writer, "wb", buffering=0) as pipe,
              patch.dict(os.environ, MIRLA_TEST_SOCKET="/tmp/mirla." + "0"*32),
              patch.object(subprocess, "Popen") as spawn, contextlib.redirect_stdout(output)):
            worker = spawn.return_value.__enter__.return_value
            worker.stdout = stream

            def respond(data):
                request = json.loads(data)
                turn = request["turn"]
                if turn == 3:
                    raise AssertionError("Released a contradictory second reply")
                text = verify.ANSWERS[turn-1]
                row = dict(session=request["session"], turn=turn, history=verify.COMMANDS[:turn],
                           events=verify.lifecycle(False), mode="scripted", outcome="completed",
                           spent=5, held=0, pending=0, delivery=text, text=text, grade="passed")
                frame = json.dumps(row)
                if turn == 2:
                    frame = '{"grade":"failed",' + frame[1:]
                return pipe.write(frame.encode() + b"\n")

            worker.stdin.write.side_effect = respond
            with self.assertRaisesRegex(ValueError, "Duplicate worker field"):
                terminal.run(False)
        self.assertEqual(output.getvalue(), verify.ANSWERS[0] + "\n")

    def test_single_control_only(self):
        for args, status in [([], 0), (["valid"], 0), (["valid", "failed"], 2), (["unknown"], 2)]:
            result = subprocess.run([sys.executable, "-I", "-B", str(HERE / "verify.py"), *args],
                                    capture_output=True)
            self.assertEqual(result.returncode, status, args)
