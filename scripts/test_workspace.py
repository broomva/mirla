"""Exercise the governance baseline independently of the checked-in policy."""
import runpy
import unittest
from tempfile import TemporaryDirectory
from pathlib import Path

workspace = runpy.run_path(str(Path(__file__).with_name("workspace.py")))
check_governance = workspace["check_governance"]
check_workspace_guides = workspace["check_workspace_guides"]


class GovernanceTest(unittest.TestCase):
    def test_new_workspace_requires_local_guidance(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            leaf = root / "apps" / "new"
            leaf.mkdir(parents=True)
            patterns = ["apps/*", "packages/*"]
            check_workspace_guides(root, patterns)  # No manifest yet.
            (leaf / "package.json").write_text("{}")
            for name, content, error in (
                ("CLAUDE.md", "@AGENTS.md", "AGENTS.md"),
                ("AGENTS.md", "  ", "AGENTS.md"),
                ("AGENTS.md", "[entry](missing.ts)", "broken route"),
                ("CLAUDE.md", "@../AGENTS.md", "sole Claude import"),
            ):
                (leaf / name).write_text(content)
                with self.subTest(content=content), self.assertRaisesRegex(SystemExit, error):
                    check_workspace_guides(root, patterns)
            (leaf / "AGENTS.md").write_text("[manifest](package.json)")
            (leaf / "CLAUDE.md").unlink()
            with self.assertRaisesRegex(SystemExit, "sole Claude import"):
                check_workspace_guides(root, patterns)
            (leaf / "CLAUDE.md").write_text("@AGENTS.md\n")
            check_workspace_guides(root, patterns)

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
