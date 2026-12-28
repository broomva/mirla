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

    seen, edges, tickets, covered = set(), set(), set(), set()
    for block in re.split(r"^### ", docs["EXECUTION.md"], flags=re.M)[1:]:
        unit = block.split()[0]
        require(unit not in seen and f'id="unit-{unit.lower()}"' in docs["EXECUTION.md"], "unit", unit)
        ticket = re.search(r"\[(BRO-\d+)\]\(https://linear.app/broomva/issue/\1/", block)
        require(ticket and ticket[1] not in tickets, "ticket", unit)
        tickets.add(ticket[1])
        deps = re.search(r"Prerequisites — ([^·]+) ·", block)[1].split()
        if deps != ["–"]:
            require(set(deps) <= seen and len(deps) == len(set(deps)), "dependency", unit)
            edges.update((d, unit) for d in deps)
        seen.add(unit)
        for key in ("Verify", "Adverse control", "Recovery", "Trace"):
            require(f"- **{key}** — " in block, "brief", (unit, key))
        trace = re.search(r"^- \*\*Trace\*\* — (.+)$", block, re.M)[1].replace("·", "").split()
        require(unit != "L09" or "A7-delivery" not in trace, "smoke-scope")
        covered.update(trace)
    require(covered == expected, "trace", covered ^ expected)
    require(len(seen) == 58 and len(edges) == 136, "register-size")
    require(seen - {b for _, b in edges} == {"D01", "D02", "D04", "D05"}, "roots")


def graph(model):
    nodes, edges = {}, list(model["edges"])
    for section, references in (("nodes", None), ("decisions", "governs"), ("qualities", "applies_to")):
        for item in model[section]:
            key = item["id"]
            require(key not in nodes, "duplicate-id", key)
            nodes[key] = item
            if references:
                for dest in item[references]:
                    edges.append({"from":key, "to":dest, "type":"governs"})
                if item.get("supersedes"):
                    edges.append({"from":key, "to":item["supersedes"], "type":"supersedes"})
            else:
                require(item.get("status") == "target", "lifecycle", key)
                if item["type"] in {"entity", "datastore"} or key == "pkg_db":
                    require(item.get("layer") == "data", "data-layer", key)
    for n in model["nodes"]:
        if "parent" in n:
            require(n["parent"] in nodes, "parent", n["id"])

    require(Counter(r["id"] for r in model["rules"]) == Counter(RULES.keys()), "rule-set")
    order = TopologicalSorter()
    for r in model["rules"]:
        rid = r["id"]
        signature = (r["rule"], r.get("from"), r.get("to"), r.get("via", []))
        require(signature == RULES[rid], "rule-shape", rid)
        if rid == "clean-layering":
            require(r["layers"] == LAYERS, "layer-order")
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
    paths(model["edges"])


def paths(edges):
    # This slice has a closed surface. Check every inbound capability, even via new helpers.
    inputs = {
        "ai_gateway": "signer", "ext_mcp": "signer", "kapso_wa": "signer",
        "signer": "dispatch", "sandbox_exec": "dispatch", "release": "dispatch",
        "dispatch": "admission", "admission": "pkg_broker eve_hitl",
    }
    reads = {"pkg_audit", "projection", "observer", "living_world"}
    required = set("s_auth:s_denied s_recall:s_answer s_auth:s_forget s_egress:s_unknown "
                   "s_unknown:s_recover s_sched:s_idle s_silence:s_private".split())
    actual = defaultdict(set)
    for e in edges:
        a, b, kind = e["from"], e["to"], e["type"]
        if kind == "next":
            require(a not in {"s_denied","s_idle","s_private","s_unknown"} or
                    (a,b) == ("s_unknown","s_recover"), "terminal", e)
            required.discard(f"{a}:{b}")
        # Only deployment metadata leaves the isolated sandbox. Reject the first hop of a relay.
        if a == "sandbox_exec":
            require((kind,b) == ("runs-on","inf_sandbox"), "sandbox-egress", e)
        if a in reads:
            require((a == "living_world" and (kind,b) == ("calls","pkg_audit")) or
                    (kind == "reads" and b in {"pkg_db","pg_db","e_events","world_store",
                                                "object_store","projection","observer"}), "projection", e)
        if kind == "touches" and b in inputs:
            require((a,b) in {("s_sandbox","sandbox_exec"), ("s_egress","dispatch")}, "mediation", e)
        elif b in inputs:
            require(kind == "calls" and a in inputs[b].split(), "mediation", e)
            actual[b].add(a)
    require(not required, "missing-branch", sorted(required))
    require(all(actual[k] == set(v.split()) for k,v in inputs.items()), "missing-mediation")


def check(docs, model, files):
    require(set(files) == FILES, "spec-only", sorted(set(files) ^ FILES))
    links(docs)
    coverage(docs)
    graph(model)


if __name__ == "__main__":
    files = subprocess.check_output(["git", "ls-files", "-z"]).decode().strip("\0").split("\0")
    check({file: Path(file).read_text() for file in DOCS},
          yaml.safe_load(Path("mirla.arch.yaml").read_text()), files)
    print("Verified target graph, links, 114 obligations and 58 work units.")
