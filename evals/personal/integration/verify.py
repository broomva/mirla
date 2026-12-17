"""Independent controls for one public synthetic fixture, never live evidence."""
import re
import sys
from uuid import uuid4

SESSION = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
COMMANDS = ("brief", "correct", "quiet")
ANSWERS = ("Meeting room Juniper, 14:30 UTC.", "Meeting room Willow, 14:30 UTC.", "")
ROOT = "root.decided"
CONTACT = [ROOT, ROOT, ROOT, "peer.decided", ROOT]


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def lifecycle(quiet):
    return ["request.accepted", "worker.started", *([ROOT] if quiet else CONTACT),
            "worker.returned", "ledger.checked", "silence.checked" if quiet else "delivery.checked"]


def check_turn(request, row, turn):
    require(type(request) is dict and set(request) == {"session", "turn", "command"}
            and type(request["session"]) is str and SESSION.fullmatch(request["session"]),
            "Require a canonical terminal session and exact request fields")
    require(type(row) is dict and set(row) == {"session", "turn", "history", "events", "mode", "outcome", "grade",
                         "spent", "held", "pending", "delivery", "text"}, "Use only synthetic receipt fields")
    quiet = turn == 3
    require(type(turn) is int and 1 <= turn <= 3 and type(request["turn"]) is int
            and type(row["turn"]) is int and request["turn"] == row["turn"] == turn
            and request["command"] == COMMANDS[turn-1]
            and row["session"] == request["session"], "Match the client session and turn")
    require(row["mode"] == "scripted", "Keep live continuity pending on scripted evidence")
    require(row["history"] == list(COMMANDS[:turn]), "Require the exact ordered command prefix")
    require(row["events"] == lifecycle(quiet), "Require worker start before decisions and settlement")
    require(type(row["spent"]) is int and row["spent"] == (1 if quiet else 5)
            and type(row["held"]) is int and type(row["pending"]) is int
            and row["held"] == row["pending"] == 0, "Reconcile outstanding worker receipts")
    if quiet:
        require(row["outcome"] == "yielded" and row["grade"] == "pending"
                and row["delivery"] is None and row["text"] == "", "Require a silent yield")
    else:
        require(row["outcome"] == "completed" and row["grade"] == "passed",
                "Require independent correctness after local delivery")
        require(row["text"] == row["delivery"] == ANSWERS[turn-1],
                "Match the current fixture and reopened delivery")


def check_release(seen, receipts):
    require(len(seen) == len(receipts) == 3,
            "Require three correlated turns on one terminal session")
    for turn, ((request, row), receipt) in enumerate(zip(seen, receipts), 1):
        check_turn(request, row, turn)
        require(request["session"] == seen[0][0]["session"] and type(receipt) is dict
                and type(receipt.get("turn")) is int and receipt == {**request, "released": row["text"]},
                "Match released bytes to the current client turn and delivery")


def replay(case):
    session = str(uuid4())
    seen, receipts = [], []
    for turn, command in enumerate(COMMANDS, 1):
        request = dict(session=session, turn=turn, command=command)
        text = ANSWERS[turn-1]
        row = dict(session=session, turn=turn, history=list(COMMANDS[:turn]), mode="scripted",
                   events=lifecycle(turn == 3), spent=5 if text else 1, held=0, pending=0,
                   outcome="completed" if text else "yielded", grade="passed" if text else "pending",
                   delivery=text or None, text=text)
        seen.append((request, row))
        receipts.append(dict(**request, released=text))
    second = seen[1][1]
    if case in ("failed", "pending"):
        second["grade"] = case
    elif case == "wrong-answer":
        second["delivery"] = second["text"] = receipts[1]["released"] = ANSWERS[0]
    elif case == "stale-history":
        second["history"][-1] = COMMANDS[0]
    elif case == "reordered":
        events = second["events"]
        events[1], events[-2] = events[-2], events[1]
    elif case == "wrong-reply":
        receipts[1]["released"] = receipts[0]["released"]
    elif case == "live":
        second["mode"] = "live"
    elif case == "other-session":
        receipts[1]["session"] = str(uuid4())
    elif case != "valid":
        raise SystemExit(2)
    check_release(seen, receipts)


if __name__ == "__main__":
    if len(sys.argv) > 2:
        sys.exit(2)
    try:
        replay(sys.argv[1] if len(sys.argv) > 1 else "valid")
    except ValueError as error:
        sys.exit(str(error))
