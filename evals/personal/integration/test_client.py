"""Unit tests for the isolated synthetic integration client."""
import contextlib
import importlib.util
import io
import re
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

_SPEC = importlib.util.spec_from_file_location("client", Path(__file__).with_name("client.py"))
client = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(client)

_UUID4 = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\Z")
_EXP = {1: "Meeting room Juniper, 14:30 UTC.", 2: "Meeting room Willow, 14:30 UTC.", 3: ""}
_CMDS = ("brief", "correct", "quiet")


def _ok_exchange(seen=None):
    def exchange(req):
        if seen is not None:
            seen.append(dict(req))
        reply = {"session": req["session"], "turn": req["turn"], "text": _EXP[req["turn"]]}
        req["command"] = "mutated"
        return reply
    return exchange


def _r(req, **over):
    return {"session": req["session"], "turn": 1, "text": _EXP[1], **over}


class ClientTest(unittest.TestCase):
    def test_scripted_replay_and_receipts(self):
        seen, out, err = [], io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            receipts = client.run(_ok_exchange(seen))
        self.assertEqual((err.getvalue(), out.getvalue()), ("", f"{_EXP[1]}\n{_EXP[2]}\n"))
        sid = seen[0]["session"]
        self.assertRegex(sid, _UUID4)
        self.assertEqual(seen, [{"session": sid, "turn": i, "command": c} for i, c in enumerate(_CMDS, 1)])
        self.assertEqual(receipts, [{"session": sid, "turn": i, "command": c, "released": _EXP[i]} for i, c in enumerate(_CMDS, 1)])
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertNotEqual(client.run(_ok_exchange())[0]["session"], sid)

    @patch.object(uuid, "uuid4", return_value=uuid.UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"))
    def test_negative_correlations_and_controls_fail_closed(self, _session):
        other = "12345678-1234-4123-8123-123456789012"
        cases = (
            ("none", lambda r: None),
            ("extra_key", lambda r: _r(r, extra=1)),
            ("missing_key", lambda r: {"session": r["session"], "turn": 1}),
            ("wrong_session", lambda r: _r(r, session=other)),
            ("upper_session", lambda r: _r(r, session=r["session"].upper())),
            ("non_v4", lambda r: _r(r, session="00000000-0000-0000-0000-000000000000")),
            ("wrong_turn", lambda r: _r(r, turn=2)),
            ("bool_turn", lambda r: _r(r, turn=True)),
            ("ansi_ctrl", lambda r: _r(r, text="\x1b[31mUNTRUSTED\x1b[0m")),
            ("trailing_nl", lambda r: _r(r, text=f"{_EXP[1]}\n")),
            ("bidi_ctrl", lambda r: _r(r, text=f"\u202e{_EXP[1]}")),
            ("bad_utf8", lambda r: _r(r, text="\ud800")),
            ("wrong_text", lambda r: _r(r, text="RAW_UNTRUSTED")),
        )
        for label, fn in cases:
            out = io.StringIO()
            with self.subTest(case=label), contextlib.redirect_stdout(out), self.assertRaises(ValueError) as ctx:
                client.run(fn)
            self.assertEqual(out.getvalue(), "")
            self.assertNotIn("UNTRUSTED", str(ctx.exception))

    def test_earlier_reply_substitution_and_quiet_leakage(self):
        for label, tv in (("same_turn_tag", 1), ("retagged_turn2", 2)):
            out = io.StringIO()
            fn = lambda r, t=tv: {"session": r["session"], "turn": 1 if r["turn"] == 1 else t, "text": _EXP[1]}
            with self.subTest(sub=label), contextlib.redirect_stdout(out), self.assertRaises(ValueError):
                client.run(fn)
            self.assertEqual(out.getvalue(), f"{_EXP[1]}\n")
        for leaked in (_EXP[1], _EXP[2], " ", "\n", "\x1b[31mLEAK\x1b[0m", "UNTRUSTED_QUIET"):
            out = io.StringIO()
            fn = lambda r, p=leaked: {"session": r["session"], "turn": r["turn"], "text": p if r["turn"] == 3 else _EXP[r["turn"]]}
            with self.subTest(leaked=repr(leaked)), contextlib.redirect_stdout(out), self.assertRaises(ValueError) as ctx:
                client.run(fn)
            self.assertEqual(out.getvalue(), f"{_EXP[1]}\n{_EXP[2]}\n")
            self.assertNotIn("LEAK", str(ctx.exception))
            self.assertNotIn("UNTRUSTED", str(ctx.exception))

    def test_interactive_mode_and_invalid_args(self):
        out, err = io.StringIO(), io.StringIO()
        with patch("sys.stdin", io.StringIO("brief\ncorrect\r\nquiet\n")), contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            receipts = client.run(_ok_exchange(), interactive=True)
        self.assertEqual((out.getvalue(), [r["command"] for r in receipts]), (f"{_EXP[1]}\n{_EXP[2]}\n", list(_CMDS)))
        self.assertIn("brief", err.getvalue())
        calls, out, err = [], io.StringIO(), io.StringIO()
        with patch("sys.stdin", io.StringIO("brief\nquit\n")), contextlib.redirect_stdout(out), contextlib.redirect_stderr(err), self.assertRaises(RuntimeError):
            client.run(_ok_exchange(calls), interactive=True)
        self.assertEqual((len(calls), out.getvalue()), (1, f"{_EXP[1]}\n"))
        for bad in ("correct\n", "brief \n", "\x1b[31mBAD\n", ""):
            calls, out, err = [], io.StringIO(), io.StringIO()
            with self.subTest(bad=repr(bad)), patch("sys.stdin", io.StringIO(bad)), contextlib.redirect_stdout(out), contextlib.redirect_stderr(err), self.assertRaises(ValueError) as ctx:
                client.run(_ok_exchange(calls), interactive=True)
            self.assertEqual((calls, out.getvalue()), ([], ""))
            self.assertNotIn("BAD", str(ctx.exception))
        for bad_call in (lambda: client.run("bad"), lambda: client.run(_ok_exchange(), interactive=1)):
            with self.assertRaises(TypeError):
                bad_call()
