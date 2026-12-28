"""Static target checks only. No provider, credentials or runtime required."""
from collections import Counter, defaultdict
from graphlib import TopologicalSorter
from pathlib import Path
import re
import subprocess

import yaml


DOCS = {f"{f}.md" for f in "SPEC ARCHITECTURE SECURITY DESIGN ACCEPTANCE CONTRACTS EXECUTION".split()}
FILES = DOCS | {"mirla.arch.yaml", ".github/workflows/check.yml",
                "scripts/check_spec.py", "scripts/test_spec.py"}
SLICES = (
    "A1-core A2 A7-core A8 A9 A11 A13 A15 A16-core A17 A19 A25-core A26-core",
    "A3 A4 A5 A6 A10 A12 A14 A16-dream A18 A20 A21 A23 A24 A26-connectors "
    "A27 A28 A29 A30 A31 A32 A37 A38",
    "A1-channels A7-delivery A22 A25-sharing",
    "A33 A34 A35 A36 A39 A40 A41 A42 A43 A44 A45 A46 A47 A48",
)
LAYERS = ["interface", "domain", "data"]
RULES = {
    "sandbox-never-touches-db": ("forbid-dep", {"id":"sandbox_exec"}, {"layer":"data"}, []),
    "sandbox-never-touches-broker": ("forbid-dep", {"id":"sandbox_exec"}, {"id":"pkg_broker"}, []),
    "audit-is-readonly": ("forbid-dep", {"id":"pkg_audit"}, {"layer":"data"}, ["writes", "uses"]),
    "world-is-readonly-projection": ("forbid-dep", {"id":"living_world"}, {"layer":"data"}, ["writes", "uses"]),
    "steps-via-components": ("forbid-dep", {"type":"step"}, {"type":"datastore"}, []),
    "acyclic-runtime": ("no-cycle", None, None, ["calls", "uses", "depends-on"]),
    "clean-layering": ("layer-order", None, None, ["calls", "reads", "writes", "uses"]),
}


def require(ok, code, detail=""):
    if not ok:
        raise ValueError(f"{code}: {detail}")


def links(docs):
    anchors = {}
    for file, text in docs.items():
        headings = re.findall(r"^#{1,6}\s+(.+)$", text, re.M)
        anchors[file] = {re.sub(r"[^\w\s-]|_", "", h.lower()).replace(" ", "-") for h in headings}
        anchors[file].update(re.findall(r'<a id="([^"]+)"></a>', text))
    for file, text in docs.items():
        for url in re.findall(r"\]\(([^)\s]+)(?:\s+[^)]*)?\)", text):
            if url.startswith(("https://", "http://", "mailto:")):
                continue
            path, _, fragment = url.partition("#")
            target = path or file
            require(target in FILES and (not fragment or fragment in anchors.get(target, set())),
                    "broken-link", (file, url))


def coverage(docs):
    acceptance = docs["ACCEPTANCE.md"]
    sections = re.split(r"^### Slice (\d+) ·", acceptance, flags=re.M)
    require(sections[1::2] == ["1", "2", "3", "4"], "slice-index")
    for text, ids in zip(sections[2::2], SLICES):
        names = re.findall(r"^\| \*\*(A[\w-]+)\*\* \|", text, re.M)
        require(Counter(names) == Counter(ids.split()), "slice-coverage", ids)
    expected = set(" ".join(SLICES).split())
    for prefix, count, source, pattern in (
        ("PA-", 33, docs["SPEC.md"], r"^\| \*\*(PA-\d+)\*\* \|"),
        ("W", 13, acceptance, r"^\| \*\*(W\d+)\*\* \|"),
        ("G", 6, acceptance, r"^\| \*\*(G\d+) ·"),
        ("C", 3, acceptance, r"^- \*\*(C\d+) \("),
        ("SC", 6, docs["ARCHITECTURE.md"], r"^  - \*\*(SC\d+) \("),
    ):
        ids = {prefix + (f"{n:02}" if prefix == "PA-" else str(n)) for n in range(1, count+1)}
        require(Counter(re.findall(pattern, source, re.M)) == Counter(ids), "index", prefix)
        expected.update(ids)

    ready = {case: rank for rank, group in enumerate(SLICES, 1) for case in group.split()}
    rank_by_lane = dict(L=1, P=2, C=3, E=4, T=4, W=4)
    seen, roots, tickets, covered = set(), set(), set(), set()
    ancestors, traces = {}, {}
    for block in re.split(r"^### ", docs["EXECUTION.md"], flags=re.M)[1:]:
        require(block.strip(), "unit", "empty block")
        unit = block.split()[0]
        require(unit not in seen and f'id="unit-{unit.lower()}"' in docs["EXECUTION.md"], "unit", unit)
        ticket = re.search(r"\[(BRO-\d+)\]\(https://linear\.app/broomva/issue/\1/", block)
        require(ticket and ticket[1] not in tickets, "ticket", unit)
        tickets.add(ticket[1])
        matches = re.findall(r"Prerequisites — ([^·\n]+) ·", block)
        require(len(matches) == 1 and matches[0].strip(), "prerequisites", unit)
        deps = matches[0].split()
        if deps != ["–"]:
            require(set(deps) <= seen and len(deps) == len(set(deps)), "dependency", unit)
            ancestors[unit] = set(deps).union(*(ancestors[d] for d in deps))
        else:
            roots.add(unit)
            ancestors[unit] = set()
        seen.add(unit)
        for key in ("Verify", "Adverse control", "Recovery", "Trace"):
            require(f"- **{key}** — " in block, "brief", (unit, key))
        trace_lines = re.findall(r"^- \*\*Trace\*\* — (.+)$", block, re.M)
        require(len(trace_lines) == 1 and trace_lines[0].strip(), "brief", (unit, "Trace"))
        trace = trace_lines[0].replace("·", "").split()
        lane = unit[0]
        require(lane in {*rank_by_lane, "D", "R"} and re.fullmatch(r"[A-Z]\d{2}", unit), "lane", unit)
        traces[unit] = set(trace)
        if lane in rank_by_lane:
            for case in trace:
                if case.startswith("W"):
                    allowed = lane == "W"
                elif case.startswith("SC"):
                    allowed = lane == "T"
                elif case.startswith("C"):
                    allowed = lane == "C"
                else:
                    allowed = ready.get(case, 0) <= rank_by_lane[lane]
                require(allowed, "premature", (unit, case))
        covered.update(trace)
    require(covered == expected, "trace", covered ^ expected)
    # Pin identity, not the number of edges. A missing work unit can share all its traces.
    expected_units = {f"{prefix}{n:02}" for prefix, count in
                      dict(D=6, L=21, P=11, C=6, E=5, T=5, W=3, R=1).items()
                      for n in range(1, count+1)}
    require(seen == expected_units, "missing-unit", sorted(seen ^ expected_units))
    require(roots == {"D01", "D02", "D04", "D05"}, "roots")
    require(not any(d == "C06" or d.startswith("W") for d in ancestors["R01"]), "conditional")
    for unit, required in {
        "L09": "L03 L04 L05 L07 L08", "L10": "L06", "L15": "D06 L09 L10 L13 L14",
        "L18": "L13 L14 L16", "L20": "L10 L13 L17 L19", "P11": "P02 L20",
        "R01": "C05 T05",
    }.items():
        require(set(required.split()) <= ancestors.get(unit, set()), "prerequisite", unit)
    for unit, trace in traces.items():
        for case, owner in {"A13":"L18", "A17":"L16", "A18":"P08"}.items():
            if case in trace and unit[0] not in "DR":
                require(owner in ancestors[unit] | {unit}, "premature", (unit, case))
    require("A13" in traces["L18"], "interruption")


def graph(model):
    require(isinstance(model, dict), "model")
    for name in ("edges", "nodes", "decisions", "qualities", "rules"):
        require(isinstance(model.get(name), list), "section", name)
        fields = ("from", "to", "type") if name == "edges" else ("id",)
        for item in model[name]:
            require(isinstance(item, dict) and all(isinstance(item.get(k), str) and
                    item[k].strip() for k in fields), "shape", name)
    nodes, edges = {}, list(model["edges"])
    for section, references in (("nodes", None), ("decisions", "governs"), ("qualities", "applies_to")):
        for item in model[section]:
            key = item["id"]
            require(key not in nodes, "duplicate-id", key)
            nodes[key] = item
            if section == "decisions":
                status = "superseded" if key == "adr_custom_bun" else "proposed"
                require(item.get("status") == status, "decision-status", key)
                require(not item.get("supersedes") or isinstance(item["supersedes"], str),
                        "references", key)
            if references:
                require(isinstance(item.get(references), list) and
                        all(isinstance(x, str) for x in item[references]), "references", key)
                for dest in item[references]:
                    edges.append({"from":key, "to":dest, "type":"governs"})
                if item.get("supersedes"):
                    edges.append({"from":key, "to":item["supersedes"], "type":"supersedes"})
            else:
                require(item.get("status") == "target", "lifecycle", key)
                require(isinstance(item.get("type"), str), "node-type", key)
                if item["type"] in {"entity", "datastore"} or key == "pkg_db":
                    require(item.get("layer") == "data", "data-layer", key)
    for n in model["nodes"]:
        if "parent" in n:
            require(isinstance(n["parent"], str) and n["parent"] in nodes, "parent", n["id"])

    require(Counter(r["id"] for r in model["rules"]) == Counter(RULES.keys()), "rule-set")
    order = TopologicalSorter()
    for r in model["rules"]:
        rid = r["id"]
        signature = (r.get("rule"), r.get("from"), r.get("to"), r.get("via", []))
        require(signature == RULES[rid], "rule-shape", rid)
        if rid == "clean-layering":
            require(r.get("layers") == LAYERS, "layer-order")
        for edge in edges:
            a, b, t = edge["from"], edge["to"], edge["type"]
            require(a in nodes and b in nodes, "endpoint", edge)
            if r.get("via") and t not in r["via"]:
                continue
            if r["rule"] == "forbid-dep":
                match = all(r[s].items() <= nodes[edge[s]].items() for s in ("from", "to"))
                require(not match, rid, edge)
            elif r["rule"] == "no-cycle":
                order.add(a, b)
            else:
                layers = [nodes[k].get("layer") for k in (a,b)]
                require(all(x in LAYERS for x in layers), "layer-missing", edge)
                require(LAYERS.index(layers[0]) <= LAYERS.index(layers[1]), rid, edge)
    order.prepare()
    placement(nodes, model["edges"])
    paths(model["edges"])


# The private profile has three independent credential domains and a protected checkpoint.
HOSTS = {
    "pkg_auth": "inf_node", "admission": "inf_node", "recovery": "inf_node", "release": "inf_node",
    "projection": "inf_node", "telemetry": "inf_node",
    "dispatch": "inf_submission", "signer": "inf_submission",
    "observer": "inf_verification", "witness": "inf_verification",
    "checkpoint": "inf_checkpoint", "sandbox_exec": "inf_sandbox",
    "claim_proc": "inf_pg", "pg_db": "inf_pg",
}


def placement(nodes, edges):
    protected = set(HOSTS.values()) - {"inf_node"}
    actual = Counter()
    for host in set(HOSTS.values()):
        require(nodes.get(host, {}).get("type") == "infra", "placement", host)
    for host in ("inf_submission", "inf_verification", "inf_sandbox"):
        boundary = host.replace("inf_", "b_")
        members = {k for k, n in nodes.items() if n.get("parent") == boundary}
        expected = {k for k, h in HOSTS.items() if h == host}
        require(nodes.get(boundary, {}).get("type") == "boundary" and members == expected,
                "custody-boundary", (boundary, members ^ expected))
    for edge in edges:
        a, b, kind = edge["from"], edge["to"], edge["type"]
        if b in protected or (a in HOSTS and kind in {"runs-on", "deploys-to"}):
            require(kind == "runs-on" and HOSTS.get(a) == b, "placement", edge)
            actual[a] += 1
    require(actual == Counter(HOSTS.keys()), "placement", actual)


def paths(edges):
    # This slice has a closed surface. Check every inbound capability, even via new helpers.
    inputs = {
        "otel_sink": "telemetry", "telemetry": "eve_schedules eve_hooks",
        "model_route": "signer", "ext_mcp": "signer", "remote_transport": "signer",
        "signer": "dispatch", "claim_proc": "dispatch", "sandbox_exec": "admission", "release": "admission",
        "dispatch": "admission", "admission": "pkg_broker eve_hitl",
    }
    reads = {"pkg_audit", "projection", "observer", "living_world"}
    required = set("s_auth:s_denied s_recall:s_answer s_auth:s_forget s_egress:s_unknown "
                   "s_unknown:s_recover s_sched:s_idle s_silence:s_private".split())
    actual = defaultdict(set)
    # The submission role can only claim by reference and sign. No application callbacks.
    def exact(key, node, code, *expected):
        other = "from" if key == "to" else "to"
        actual = Counter((e[other], e["type"]) for e in edges if e[key] == node)
        require(actual == Counter(expected), code, actual)
    exact("to", "outbox", "outbox", ("admission", "writes"), ("claim_proc", "reads"), ("recovery", "reads"))
    exact("to", "e_claim", "claim-writer", ("pg_db", "stores"), ("claim_proc", "writes"))
    exact("from", "admission", "admission-scope", ("inf_node", "runs-on"), ("pkg_auth", "calls"),
          ("pkg_db", "uses"), ("outbox", "writes"), ("dispatch", "calls"), ("sandbox_exec", "calls"), ("release", "calls"))
    exact("from", "release", "release-scope", ("inf_node", "runs-on"), ("pkg_auth", "calls"),
          ("object_store", "writes"), ("e_artifacts", "writes"))
    exact("from", "dispatch", "dispatch-egress", ("inf_submission", "runs-on"), ("claim_proc", "calls"), ("signer", "calls"))
    exact("from", "claim_proc", "claim-scope", ("inf_pg", "runs-on"), ("outbox", "reads"),
          ("e_grants", "reads"), ("e_intent", "reads"), ("e_claim", "writes"))
    exact("to", "e_events", "journal", ("pkg_db", "writes"), ("pg_db", "stores"),
          ("projection", "reads"), ("pkg_audit", "reads"))
    witness_edges = {("witness", "observer", "reads"), ("witness", "checkpoint", "writes"),
                     ("observer", "checkpoint", "reads")}
    present = set()
    for e in edges:
        a, b, kind = e["from"], e["to"], e["type"]
        if kind == "runs-on" and HOSTS.get(a) == b:
            continue  # Verified deployment metadata grants no business access.
        if a == "signer":
            require(kind == "calls" and inputs.get(b) == "signer", "signer-egress", e)
        require(a not in {"e_claim", "e_grants", "e_intent", "outbox"}, "claim-relay", e)
        if {a, b} & {"witness", "checkpoint"}:
            require((a, b, kind) in witness_edges, "custody", e)
            present.add((a, b, kind))
        if kind == "next":
            require(a not in {"s_denied","s_idle","s_private","s_unknown"} or
                    (a,b) == ("s_unknown","s_recover"), "terminal", e)
            required.discard(f"{a}:{b}")
        # Only deployment metadata leaves the isolated sandbox. Reject the first hop of a relay.
        require(a != "sandbox_exec", "sandbox-egress", e)
        if a in reads:
            require((a == "living_world" and (kind,b) == ("calls","pkg_audit")) or
                    (kind == "reads" and b in {"pkg_db","pg_db","e_events","world_store",
                                                "object_store","projection","observer","checkpoint"}), "projection", e)
        if kind == "touches" and b in inputs:
            require((a,b) in {("s_sandbox","sandbox_exec"), ("s_egress","dispatch")}, "mediation", e)
        elif b in inputs:
            require(kind == "calls" and a in inputs[b].split(), "mediation", e)
            actual[b].add(a)
    require(present == witness_edges, "missing-witness")
    require(not required, "missing-branch", sorted(required))
    require(all(actual[k] == set(v.split()) for k,v in inputs.items()), "missing-mediation")


def check(docs, model, files):
    require(set(files) == FILES, "spec-only", sorted(set(files) ^ FILES))
    # Check literal channel examples throughout the documents. D03 checks actual source.
    owner = "eveChannel({auth:[betterAuthSession()]})"
    for name, text in docs.items():
        compact = re.sub(r"\s+", "", text)
        if name == "SPEC.md":
            require(owner in compact, "owner-auth", name)
        require("eveChannel({" not in compact.replace(owner, ""), "owner-auth", name)
    links(docs)
    coverage(docs)
    graph(model)


if __name__ == "__main__":
    files = subprocess.check_output(["git", "ls-files", "-z"]).decode().strip("\0").split("\0")
    check({file: Path(file).read_text() for file in DOCS},
          yaml.safe_load(Path("mirla.arch.yaml").read_text()), files)
    print("Verified target graph, links, obligation coverage and work prerequisites.")
