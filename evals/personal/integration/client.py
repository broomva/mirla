"""Isolated synthetic integration client with strict fail-closed validation."""
import re
import sys
import unicodedata
import uuid

STEPS = (
    (1, "brief", "Meeting room Juniper, 14:30 UTC."),
    (2, "correct", "Meeting room Willow, 14:30 UTC."),
    (3, "quiet", ""),
)
_UUID4_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
_REPLY_KEYS = frozenset(("session", "turn", "text"))


def _is_uuid4(value):
    return type(value) is str and _UUID4_RE.fullmatch(value) is not None


def _has_controls(text):
    try:
        text.encode("utf-8", "strict")
    except UnicodeEncodeError:
        return True
    return any(ord(c) < 0x20 or ord(c) == 0x7F or unicodedata.category(c)[0] == "C" for c in text)


def _validate_reply(reply, session, turn, expected):
    if type(reply) is not dict or reply.keys() != _REPLY_KEYS:
        raise ValueError("invalid reply envelope")
    if not _is_uuid4(reply["session"]) or reply["session"] != session:
        raise ValueError("reply session mismatch")
    if type(reply["turn"]) is not int or reply["turn"] != turn:
        raise ValueError("reply turn mismatch")
    text = reply["text"]
    if type(text) is not str or _has_controls(text):
        raise ValueError("invalid reply text")
    if text != expected:
        raise ValueError("unexpected output on quiet turn" if expected == "" else "reply text mismatch")
    return text


def _prompt_turn(turn, expected):
    sys.stderr.write(f"turn {turn} [{expected}|quit]: ")
    sys.stderr.flush()
    raw = sys.stdin.readline()
    if raw == "":
        raise ValueError("interactive input closed")
    choice = raw[:-2] if raw.endswith("\r\n") else raw[:-1] if raw.endswith("\n") else raw
    if choice == "quit":
        raise RuntimeError("interactive session aborted")
    if _has_controls(choice) or choice != expected:
        raise ValueError("unexpected interactive command")


def run(exchange, interactive=False):
    """Run the fixed synthetic three-turn exchange and return client receipts."""
    if not callable(exchange) or type(interactive) is not bool:
        raise TypeError("invalid client arguments")
    session = str(uuid.uuid4())
    if not _is_uuid4(session):
        raise ValueError("invalid session identifier")
    receipts = []
    for turn, command, expected in STEPS:
        if interactive:
            _prompt_turn(turn, command)
        reply = exchange({"session": session, "turn": turn, "command": command})
        text = _validate_reply(reply, session, turn, expected)
        if text:
            sys.stdout.write(f"{text}\n")
            sys.stdout.flush()
        receipts.append({"session": session, "turn": turn, "command": command, "released": text})
    return receipts
