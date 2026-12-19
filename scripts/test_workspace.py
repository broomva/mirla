"""Exercise the governance baseline independently of the checked-in policy."""
import runpy
import subprocess
import sys
import unittest
from unittest.mock import patch
from tempfile import TemporaryDirectory
from pathlib import Path

workspace = runpy.run_path(str(Path(__file__).with_name("workspace.py")))
check_governance = workspace["check_governance"]
check_workspace_guides = workspace["check_workspace_guides"]


class GovernanceTest(unittest.TestCase):
    def test_heading_routes(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            guide = root / "AGENTS.md"
            (root / "CLAUDE.md").write_text("@AGENTS.md")
            (root / "README.md").write_text("## Local `tests`!\n## Local tests\n")
            for link in ("README.md?plain=1#obsolete", "README.md#obsolete", "#removed", "README.md#local-tests-2"):
                guide.write_text(f"[missing]({link})")
                with self.subTest(link=link), self.assertRaisesRegex(SystemExit, "broken heading"):
                    workspace["check_guide"](root, root)
            guide.write_text("# Work safely\n[local](#work-safely) [test](README.md?plain=1#local-tests-1)")
            workspace["check_guide"](root, root)

    def test_external_urls_inside_local_routes(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            guide = root / "AGENTS.md"
            (root / "CLAUDE.md").write_text("@AGENTS.md")
            (root / "README.md").write_text("# Setup")
            for link, error in (
                ("missing.md?source=https://example.com", "broken route"),
                ("README.md#https://example.com", "broken heading"),
            ):
                guide.write_text(f"[missing]({link})")
                with self.subTest(link=link), self.assertRaisesRegex(SystemExit, error):
                    workspace["check_guide"](root, root)
            guide.write_text("[remote](https://example.com/missing.md) "
                             "[local](README.md?source=https://example.com#setup)")
            self.assertEqual(workspace["check_guide"](root, root), {root / "README.md"})

    def test_local_action_paths(self):
        pin = workspace["check_pin"]
        pin("./.github/actions/example")
        pin("actions/checkout@" + "Ab" * 20)
        for ref in ("./", "./.", "./../outside", "./actions/../outside", "./..\\outside"):
            with self.subTest(ref=ref), self.assertRaisesRegex(SystemExit, "local action"):
                pin(ref)

    def test_workspace_declarations(self):
        for patterns in (None, [], "apps/*", {"packages": ["apps/*"]}, [None], [" "], ["../*"], ["/tmp/*"],
                         ["packages/{billing,identity}"], ["!apps/*"], ["packages/**"], ["apps/[ab]"]):
            with self.subTest(patterns=patterns), self.assertRaisesRegex(SystemExit, "workspaces"):
                check_workspace_guides(workspace["ROOT"], patterns)

    def test_workflow_discovery_requires_readable_directory_and_checked_jobs(self):
        with TemporaryDirectory() as tmp:
            workflows = Path(tmp)
            check = workspace["check_workflows"]
            with self.assertRaisesRegex(SystemExit, "Restore .*check.yml"):
                check(workflows, "bun@1.4.5")
            required = workflows / "check.yml"
            required.write_text("jobs: {check: {steps: [{uses: actions/checkout@v4}]}}")
            with patch.object(Path, "iterdir", side_effect=PermissionError("access denied")):
                with self.assertRaisesRegex(SystemExit, "Cannot enumerate workflows"):
                    check(workflows, "bun@1.4.5")
            with self.assertRaisesRegex(SystemExit, "mutable action"):
                check(workflows, "bun@1.4.5")
            (workflows / "other.yaml").write_text(required.read_text())
            required.write_text("jobs: {check: {steps: [{run: echo ok}]}}")
            with self.assertRaisesRegex(SystemExit, "mutable action"):
                check(workflows, "bun@1.4.5")

    def test_unreadable_workspace_directory(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / "AGENTS.md").write_text("Root")
            (root / "CLAUDE.md").write_text("@AGENTS.md")
            (root / "integrations").mkdir()
            with patch.object(Path, "iterdir", side_effect=PermissionError("access denied")):
                with self.assertRaisesRegex(SystemExit, "Cannot inspect workspace pattern integrations"):
                    check_workspace_guides(root, ["integrations/*"])

    def test_new_workspace_requires_local_guidance(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            leaf = root / "apps" / "new"
            leaf.mkdir(parents=True)
            for directory, link in ((root, "apps/AGENTS.md"), (root / "apps", "new/AGENTS.md")):
                (directory / "CLAUDE.md").write_text("@AGENTS.md")
                (directory / "AGENTS.md").write_text(f"[guide]({link})")
            patterns = ["apps/*", "packages/*"]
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

    def test_index_routes_survive_workspace_moves(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            parent = root / "apps"
            leaf = parent / "web"
            leaf.mkdir(parents=True)
            for directory in (root, parent, leaf):
                (directory / "AGENTS.md").write_text("Guide")
                (directory / "CLAUDE.md").write_text("@AGENTS.md")
            (leaf / "package.json").write_text("{}")
            patterns = ["apps/*"]
            with self.assertRaisesRegex(SystemExit, "apps/AGENTS.md"):
                check_workspace_guides(root, patterns)
            (root / "AGENTS.md").write_text("[apps](apps/AGENTS.md)")
            with self.assertRaisesRegex(SystemExit, "web/AGENTS.md"):
                check_workspace_guides(root, patterns)
            link = "[web](web/AGENTS.md)"
            for example in (f"`{link}`", f"```md\n{link}\n```", f"~~~\n{link}\n~~~", f"!{link}"):
                (parent / "AGENTS.md").write_text(example)
                with self.subTest(example=example), self.assertRaisesRegex(SystemExit, "web/AGENTS.md"):
                    check_workspace_guides(root, patterns)
            (parent / "AGENTS.md").write_text(link)
            check_workspace_guides(root, patterns)
            alias = root / "alias"
            alias.symlink_to(root, target_is_directory=True)
            check_workspace_guides(alias, patterns, [alias / "apps"])
            alias.unlink()
            (parent / "alias").symlink_to(leaf, target_is_directory=True)
            check_workspace_guides(root, patterns)
            (parent / "alias").unlink()
            leaf.rename(parent / "client")
            with self.assertRaisesRegex(SystemExit, "broken route"):
                check_workspace_guides(root, patterns)
            (parent / "AGENTS.md").write_text("[client](client/AGENTS.md)")
            check_workspace_guides(root, patterns)

    def test_distinct_workspaces_cannot_share_guide_symlinks(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            web, new = root / "web", root / "new"
            for leaf in (web, new):
                leaf.mkdir()
                (leaf / "package.json").write_text("{}")
            (root / "AGENTS.md").write_text("[web](web/AGENTS.md)")
            (root / "CLAUDE.md").write_text("@AGENTS.md")
            (web / "AGENTS.md").write_text("Web guide")
            (web / "CLAUDE.md").write_text("@AGENTS.md")
            for name in ("AGENTS.md", "CLAUDE.md"):
                (new / name).symlink_to(web / name)
            with self.assertRaisesRegex(SystemExit, "AGENTS.md"):
                check_workspace_guides(root, ["*"])
            (new / "AGENTS.md").unlink()
            (new / "AGENTS.md").write_text("New guide")
            (root / "AGENTS.md").write_text("[web](web/AGENTS.md) [new](new/AGENTS.md)")
            with self.assertRaisesRegex(SystemExit, "CLAUDE.md"):
                check_workspace_guides(root, ["*"])

    def test_nested_index_routes(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            packages = root / "packages"
            group = packages / "group"
            leaf = group / "new"
            leaf.mkdir(parents=True)
            (leaf / "package.json").write_text("{}")
            for directory, guide in ((root, "[packages](packages/AGENTS.md)"),
                                     (packages, "[group](group/AGENTS.md)"),
                                     (group, "[new](new/AGENTS.md)"), (leaf, "New")):
                (directory / "AGENTS.md").write_text(guide)
                (directory / "CLAUDE.md").write_text("@AGENTS.md")
            patterns = ["packages/group/*"]
            check_workspace_guides(root, patterns)
            (packages / "AGENTS.md").write_text("Missing group")
            with self.assertRaisesRegex(SystemExit, "group/AGENTS.md"):
                check_workspace_guides(root, patterns)
            (group / "AGENTS.md").unlink()
            (group / "CLAUDE.md").unlink()
            (packages / "AGENTS.md").write_text("[new](group/new/AGENTS.md)")
            check_workspace_guides(root, patterns)

    def test_governance_paths_have_l3_coverage(self):
        import tomllib
        control = workspace["ROOT"] / ".control"
        policy = workspace["load_yaml"]((control / "policy.yaml").read_text())
        paths = policy["auto_merge"]["gates"]["governance"]["paths"]
        parameters = tomllib.loads((control / "rcs-parameters.toml").read_text())
        self.assertFalse(set(paths) - set(parameters["gates"]["l3_paths"]["patterns"]))

    def test_direct_link_without_parent_index(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            leaf = root / "evals" / "example"
            leaf.mkdir(parents=True)
            (leaf / "package.json").write_text("{}")
            (leaf / "AGENTS.md").write_text("Example")
            (root / "AGENTS.md").write_text("[example](evals/example/AGENTS.md)")
            for directory in (root, leaf):
                (directory / "CLAUDE.md").write_text("@AGENTS.md")
            check_workspace_guides(root, ["evals/*"])
            with self.assertRaisesRegex(SystemExit, "evals/AGENTS.md"):
                check_workspace_guides(root, ["evals/*"], (root / "evals",))

    def test_extra_arguments_fail(self):
        result = subprocess.run(
            [sys.executable, "-I", workspace["__file__"], "actions/checkout@v4", "extra"],
            capture_output=True, text=True,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Usage:", result.stderr)

    def test_setup_bun_case(self):
        for name in ("oven-sh/setup-bun", "Oven-Sh/Setup-Bun"):
            step = {"uses": name + "@" + "a" * 40, "with": {"bun-version": "1.4.5"}}
            workspace["check_action"](step, "bun@1.4.5")
            with self.subTest(name=name), self.assertRaisesRegex(SystemExit, "setup-bun"):
                workspace["check_action"](step, "bun@1.4.6")

    def test_action_input_names(self):
        checkout = workspace["check_checkout"]
        mixed = {"Persist-Credentials": False, "Repository": "example/tools"}
        with self.assertRaisesRegex(SystemExit, "commit SHA"):
            checkout({"persist-credentials": False, "Repository": "example/tools", "ref": "main"})
        checkout({**mixed, "REF": "a" * 40})
        for key in ("repository", "persist-credentials", "ref"):
            with self.subTest(key=key), self.assertRaisesRegex(SystemExit, "duplicate"):
                checkout({**mixed, "REF": "a" * 40, key: "other"})
        bun = {"uses": "oven-sh/setup-bun@" + "a" * 40, "with": {"Bun-Version": "1.4.5"}}
        workspace["check_action"](bun, "bun@1.4.5")

    def test_external_checkout_requires_commit(self):
        checkout = workspace["check_checkout"]
        local = {"persist-credentials": False}
        checkout(local)
        external = {**local, "repository": "example/tools"}
        checkout({**external, "ref": "a" * 40})
        for ref in (None, "", "main", "v1", "a" * 39, "g" * 40, 42):
            options = external if ref is None else {**external, "ref": ref}
            with self.subTest(ref=ref), self.assertRaisesRegex(SystemExit, "commit SHA"):
                checkout(options)
        for options in ({}, {**local, "persist-credentials": True}):
            with self.assertRaisesRegex(SystemExit, "persist-credentials"):
                checkout(options)

    def test_duplicate_json_keys(self):
        for text in ('{"workspaces":[],"workspaces":["apps/*"]}',
                     '{"tasks":{"test":{"cache":true,"cache":false}}}'):
            with self.subTest(text=text), self.assertRaisesRegex(SystemExit, "duplicate JSON"):
                workspace["load_json"](text)

    def test_duplicate_yaml_keys(self):
        for text in ("gate: {required_strata: [B], required_strata: [B,C]}",
                     "with:\n  ref: main\n  ref: stable"):
            with self.assertRaisesRegex(SystemExit, "duplicate YAML"):
                workspace["load_yaml"](text)

    def test_required_gates(self):
        gate = {
            "paths": [
                "AGENTS.md", "CLAUDE.md", "METALAYER.md", ".control/policy.yaml",
                ".control/rules.yaml", ".control/rcs-parameters.toml", ".github/workflows/check.yml",
                "scripts/check.sh", "scripts/governance.sh", "scripts/test-root.ts",
                "scripts/workspace.py", "scripts/test_workspace.py",
            ],
            "required_checks": ["check", "security", "stability-check"],
            "required_strata": ["B", "C"],
        }
        step = {"run": "echo check"}
        jobs = {name: {"steps": [step]} for name in gate["required_checks"]}
        check_governance(gate, jobs)
        check_governance({**gate, "required_strata": ["C", "B"]}, jobs)
        for panel in (
            ["A", "C"], ["C", "A"], ["A", "B"], ["B", "A"],
            ["A", "A"], ["B", "B"], ["C", "C"],
            ["B", "C", "B"], ["B", "C", "C"], ["A", "B", "C"], ["B", "C", "D"], ["B", "C", "unknown"],
            [], ["B"], ["C"],
            "B,C", "BC", ("B", "C"), {"B", "C"}, {"B": True, "C": True},
            ["b", "c"], [" B", "C"], ["B", "C "], [1, 2], ["B", None], None, True, 42,
        ):
            with self.subTest(panel=panel), self.assertRaisesRegex(SystemExit, "required_strata"):
                check_governance({**gate, "required_strata": panel}, jobs)
        chain = {**jobs, "security": {**jobs["security"], "needs": "prepare"},
                 "prepare": {"steps": [step], "needs": ["build"]}, "build": {"steps": [step]}}
        check_governance(gate, chain)
        for override in ({"if": False}, {"needs": "missing"}, {"needs": "security"}, {"needs": None}):
            with self.subTest(override=override), self.assertRaises(SystemExit):
                check_governance(gate, {**chain, "build": {**chain["build"], **override}})
        for name, job in jobs.items():
            reusable = {"uses": "./.github/workflows/reusable.yml"}
            with self.assertRaisesRegex(SystemExit, "directly"):
                check_governance(gate, {**chain, "build": reusable})
            for invalid in (None, {}, reusable, {"steps": []}, {"steps": [None]}, {"uses": " "},
                            {**reusable, "steps": []}, {**reusable, "steps": [step]},
                            {**reusable, "runs-on": "ubuntu-latest"}):
                with self.subTest(name=name, job=invalid), self.assertRaisesRegex(SystemExit, name):
                    check_governance(gate, {**jobs, name: invalid})
            for broken in ({}, {"run": ""}, {"run": 1}, {"uses": None}, {"uses": " "},
                           {"uses": "./action", "run": "echo hi"}):
                with self.subTest(step=broken), self.assertRaisesRegex(SystemExit, name):
                    check_governance(gate, {**jobs, name: {"steps": [broken]}})
            for value in (False, "false", "${{ false }}", None):
                for invalid in ({**job, "if": value}, {"steps": [step, {**step, "if": value}]}):
                    with self.subTest(name=name, job=invalid), self.assertRaisesRegex(SystemExit, name):
                        check_governance(gate, {**jobs, name: invalid})
            for value in (True, "false", None, "${{ always() }}"):
                flag = {"continue-on-error": value}
                for invalid in ({**job, **flag}, {"steps": [step, {**step, **flag}]}):
                    with self.subTest(name=name, job=invalid), self.assertRaisesRegex(SystemExit, name):
                        check_governance(gate, {**jobs, name: invalid})
        jobs["security"] = {"continue-on-error": False, "steps": [{**step, "continue-on-error": False}]}
        check_governance(gate, jobs)
        for field, values in gate.items():
            with self.subTest(missing=field), self.assertRaisesRegex(SystemExit, field):
                check_governance({k: v for k, v in gate.items() if k != field}, jobs)
            shortened = [values[:i] + values[i + 1:] for i in range(len(values))]
            for invalid in ([], "", None, [*values, None], *shortened):
                with self.subTest(field=field, invalid=invalid), self.assertRaisesRegex(SystemExit, field):
                    check_governance({**gate, field: invalid}, jobs)
        del jobs["security"]
        with self.assertRaisesRegex(SystemExit, "security"):
            check_governance(gate, jobs)


if __name__ == "__main__":
    unittest.main()
