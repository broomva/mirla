"""Exercise the governance baseline independently of the checked-in policy."""
import runpy
import unittest
from pathlib import Path

check_governance = runpy.run_path(str(Path(__file__).with_name("workspace.py")))["check_governance"]


class GovernanceTest(unittest.TestCase):
    def test_required_gates(self):
        gate = {"required_checks": ["check", "security", "stability-check"], "required_strata": ["A", "B", "C"]}
        jobs = dict.fromkeys(gate["required_checks"])
        check_governance(gate, jobs)
        for field, values in gate.items():
            for invalid in ([], "", None, values[:-1], [*values, None]):
                with self.subTest(field=field, invalid=invalid), self.assertRaisesRegex(SystemExit, field):
                    check_governance({**gate, field: invalid}, jobs)
        del jobs["security"]
        with self.assertRaisesRegex(SystemExit, "security"):
            check_governance(gate, jobs)


if __name__ == "__main__":
    unittest.main()
