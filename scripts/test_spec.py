"""Each mutation must fail for its intended reason, never an incidental exception."""
import copy
from pathlib import Path
import unittest

import yaml

from check_spec import check, DOCS, FILES


class SpecTests(unittest.TestCase):
    baseline = yaml.safe_load(Path("mirla.arch.yaml").read_text())

    def setUp(self):
        self.docs = {p: Path(p).read_text() for p in DOCS}
        self.model = copy.deepcopy(self.baseline)
        self.files = FILES.copy()

    def edge(self, a, b, kind="uses"):
        self.model["edges"].append({"from": a, "to": b, "type": kind})

    def reject(self, code):
        with self.assertRaisesRegex(ValueError, "^" + code + ":"):
            check(self.docs, self.model, self.files)

    def test_baseline(self):
        check(self.docs, self.model, self.files)

    def test_direct_db(self):
        self.edge("sandbox_exec", "pkg_db")
        self.reject("sandbox-never-touches-db")

    def test_audit_database(self):
        self.edge("pkg_audit", "pkg_db", "writes")
        self.reject("audit-is-readonly")

    def test_audit_entity(self):
        self.edge("pkg_audit", "e_budget", "writes")
        self.reject("audit-is-readonly")

    def test_indirect_db(self):
        self.model["nodes"].append(dict(id="helper", type="component", status="target", layer="domain"))
        self.edge("sandbox_exec", "helper")
        self.edge("helper", "pkg_db")
        self.reject("sandbox-egress")

    def test_duplicate(self):
        self.model["nodes"].append(self.model["nodes"][0])
        self.reject("duplicate-id")

    def test_rule_replacement(self):
        self.model["rules"][0] = self.model["rules"][1]
        self.edge("sandbox_exec", "pkg_db")
        self.reject("rule-set")

    def test_weakened_rule(self):
        self.model["rules"][0]["to"] = {"id": "unreachable"}
        self.reject("rule-shape")

    def test_direct_gateway(self):
        self.edge("eve_agent", "model_route", "calls")
        self.reject("mediation")

    def test_direct_code(self):
        self.files.add("apps/agent/agent/agent.ts")
        self.reject("spec-only")

    def test_lost_coverage(self):
        self.docs["ACCEPTANCE.md"] = self.docs["ACCEPTANCE.md"].replace("| **A38**", "| omitted")
        self.reject("slice-coverage")

    def test_duplicate_scenario(self):
        self.docs["ARCHITECTURE.md"] = self.docs["ARCHITECTURE.md"].replace("**SC5 (", "**SC6 (")
        self.reject("index")

    def test_owner_auth(self):
        for fallback in ["localDev()", "anotherProvider()"]:
            with self.subTest(fallback=fallback):
                self.docs["SPEC.md"] = Path("SPEC.md").read_text().replace(
                    "[betterAuthSession()]", f"[betterAuthSession(), {fallback}]")
                self.reject("owner-auth")

    def test_owner_auth_in_companion_documents(self):
        for doc in sorted(DOCS - {"SPEC.md"}):
            with self.subTest(doc=doc):
                self.docs[doc] += "\neveChannel({ auth: [betterAuthSession(), localDev()] })"
                self.reject("owner-auth")
                self.docs[doc] = Path(doc).read_text()

    def test_signer_database(self):
        self.edge("signer", "pg_db")
        self.reject("signer-egress")

    def test_unrestricted_dispatch(self):
        self.edge("dispatch", "pkg_db")
        self.reject("dispatch-egress")

    def test_direct_enqueue(self):
        self.edge("eve_agent", "outbox", "writes")
        self.reject("outbox")

    def test_missing_admission_write(self):
        self.model["edges"] = [e for e in self.model["edges"]
                               if (e["from"], e["to"]) != ("admission", "outbox")]
        self.reject("outbox")

    def test_no_journal_writer(self):
        self.model["edges"] = [e for e in self.model["edges"]
                               if (e["to"], e["type"]) != ("e_events", "writes")]
        self.reject("journal")

    def test_optional_hook_writes_journal(self):
        self.edge("eve_hooks", "e_events", "writes")
        self.reject("journal")

    def test_decision_without_evidence(self):
        next(d for d in self.model["decisions"] if d["id"] == "adr_eve_native")["status"] = "accepted"
        self.reject("decision-status")

    def test_missing_layer_order(self):
        next(r for r in self.model["rules"] if r["id"] == "clean-layering").pop("layers")
        self.reject("layer-order")

    def test_missing_prerequisites(self):
        self.docs["EXECUTION.md"] = self.docs["EXECUTION.md"].replace(
            "Prerequisites —", "Removed —", 1)
        self.reject("prerequisites")

    def test_missing_edge_kind(self):
        self.model["edges"][0].pop("type")
        self.reject("shape")

    def test_unfiltered_telemetry(self):
        self.edge("eve_hooks", "otel_sink", "emits")
        self.reject("mediation")

    def test_premature_claim(self):
        for unit, case in [("L09", "A7-delivery"), ("L09", "A13"), ("L15", "A17"),
                           ("P03", "W6"), ("L13", "C1"), ("T01", "W3"), ("C04", "A46")]:
            with self.subTest(unit=unit, case=case):
                first, rest = Path("EXECUTION.md").read_text().split(f"### {unit} · ")
                self.docs["EXECUTION.md"] = first + f"### {unit} · " + rest.replace(
                    "**Trace** — ", f"**Trace** — {case} ", 1)
                self.reject("premature")

    def test_signer_in_application(self):
        next(n for n in self.model["nodes"] if n["id"] == "signer")["parent"] = "b_kernel"
        self.reject("custody-boundary")

    def test_second_signer_placement(self):
        self.edge("signer", "inf_node", "runs-on")
        self.reject("placement")

    def test_missing_verifier_runtime(self):
        self.model["edges"] = [e for e in self.model["edges"]
                               if (e["from"], e["type"]) != ("witness", "runs-on")]
        self.reject("placement")

    def test_app_in_submission_runtime(self):
        self.edge("eve_agent", "inf_submission", "deploys-to")
        self.reject("placement")

    def test_witness(self):
        self.edge("pkg_broker", "checkpoint", "writes")
        self.reject("custody")

    def test_missing_witness(self):
        self.model["edges"] = [e for e in self.model["edges"] if (e["from"], e["type"]) != ("witness", "writes")]
        self.reject("missing-witness")

    def test_held_ui(self):
        self.docs["EXECUTION.md"] = self.docs["EXECUTION.md"].replace(
            "Prerequisites — C05 T05 ·", "Prerequisites — C05 T05 W03 ·")
        self.reject("conditional")

    def test_host_without_deletion(self):
        self.docs["EXECUTION.md"] = self.docs["EXECUTION.md"].replace(
            "L09 L10 L11 L12 L19 ·", "L09 L10 L11 L12 ·")
        self.reject("prerequisite")

    def test_silent_notification(self):
        self.edge("s_private", "s_remote", "next")
        self.reject("terminal")

    def test_broken_link(self):
        self.docs["SPEC.md"] += "[x](CONTRACTS.md#lost)"
        self.reject("broken-link")


if __name__ == "__main__":
    unittest.main()
