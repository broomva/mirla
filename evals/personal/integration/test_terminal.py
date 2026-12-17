"""Exercise raw worker frames before they can reach the terminal."""
import contextlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import unittest
import tempfile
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

    def test_invalid_frames(self):
        for frame in (b"", b"{}", b"{}\n{}\n", b"bad\n", b"\xff\n", b" " * 8192 + b"{}\n"):
            with self.subTest(size=len(frame)), tempfile.TemporaryFile() as stream:
                stream.write(frame)
                stream.seek(0)
                with self.assertRaises(ValueError):
                    terminal.read_response(stream)

    def test_invalid_request_and_receipt_shapes(self):
        request = dict(session=str(verify.uuid4()), turn=1, command="brief")
        row = dict(session=request["session"], turn=1, history=["brief"], mode="scripted",
                   events=verify.lifecycle(False), outcome="completed", grade="passed", spent=5,
                   held=0, pending=0, delivery=verify.ANSWERS[0], text=verify.ANSWERS[0])
        verify.check_turn(request, row, 1)
        for bad in (None, dict(request, extra=True), dict(request, session="invalid")):
            with self.assertRaisesRegex(ValueError, "canonical terminal session"):
                verify.check_turn(bad, row, 1)
        with self.assertRaisesRegex(ValueError, "synthetic receipt fields"):
            verify.check_turn(request, list(row), 1)
        with self.assertRaisesRegex(ValueError, "Match released bytes"):
            verify.check_release([(request, row)] * 3, [{}, {}, {}])

    def test_runner_rejects_bad_input_before_dispatch(self):
        with patch.object(subprocess, "Popen") as spawn:
            with patch.dict(os.environ, MIRLA_TEST_SOCKET="/tmp/other"), self.assertRaises(ValueError):
                terminal.run(False)
            spawn.assert_not_called()
            with (patch.dict(os.environ, MIRLA_TEST_SOCKET="/tmp/mirla." + "0"*32),
                  patch("sys.stdin", io.StringIO("quiet\n")), contextlib.redirect_stderr(io.StringIO()),
                  self.assertRaisesRegex(ValueError, "interactive command")):
                terminal.run(True)
            spawn.return_value.__enter__.return_value.stdin.write.assert_not_called()

    def test_bad_worker_exit_cannot_emit_success_receipts(self):
        for status, trailing in ((1, b""), (0, b"x")):
            errors = io.StringIO()
            with (patch.dict(os.environ, MIRLA_TEST_SOCKET="/tmp/mirla." + "0"*32),
                  patch.object(subprocess, "Popen") as spawn, patch("client.run", return_value=[]),
                  contextlib.redirect_stderr(errors)):
                worker = spawn.return_value.__enter__.return_value
                worker.wait.return_value = status
                worker.stdout.read.return_value = trailing
                with self.assertRaisesRegex(ValueError, "Unexpected worker exit"):
                    terminal.run(False)
            self.assertEqual(errors.getvalue(), "")

    def test_single_control_only(self):
        for args, status in [([], 0), (["valid"], 0), (["valid", "failed"], 2), (["unknown"], 2)]:
            result = subprocess.run([sys.executable, "-I", "-B", str(HERE / "verify.py"), *args],
                                    capture_output=True)
            self.assertEqual(result.returncode, status, args)
