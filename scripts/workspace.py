"""Check the public instruction routes and CI action pins."""
import json
import re
import stat
import sys
from graphlib import CycleError, TopologicalSorter
from pathlib import Path
from urllib.parse import unquote, urlsplit

import mistune
import yaml

ROOT = Path(__file__).resolve().parents[1]


class UniqueLoader(yaml.SafeLoader):
    def construct_mapping(self, node, deep=False):
        mapping = super().construct_mapping(node, deep)
        if len(mapping) != len(node.value):
            raise SystemExit(f"Remove duplicate YAML keys near line {node.start_mark.line + 1}.")
        return mapping


def load_yaml(text):
    return yaml.load(text, Loader=UniqueLoader)


def load_json(text):
    def unique(pairs):
        mapping = dict(pairs)
        if len(mapping) != len(pairs):
            raise SystemExit("Remove duplicate JSON keys.")
        return mapping

    return json.loads(text, object_pairs_hook=unique)


def check_pin(ref):
    if isinstance(ref, str) and ref.startswith("./"):
        path = Path(ref)
        target = (ROOT / path).resolve()
        if (".." in path.parts or "\\" in ref or target == ROOT or not target.is_relative_to(ROOT)):
            raise SystemExit("Use a local action path inside the repository.")
        return
    if not isinstance(ref, str) or not re.fullmatch(r"[^@]+@[a-fA-F0-9]{40}", ref):
        raise SystemExit(f"{ref}: mutable action reference. Pin a reviewed release by full commit SHA.")


def action_inputs(options):
    if not isinstance(options, dict):
        raise SystemExit("Expected a mapping of action inputs.")
    inputs = {}
    for name, value in options.items():
        if not isinstance(name, str) or not name.strip():
            raise SystemExit("Expected a nonempty action input name.")
        # The runner maps action inputs to uppercase INPUT_ environment keys.
        key = name.replace(" ", "_").upper()
        if key in inputs:
            raise SystemExit(f"Remove duplicate action input {name}.")
        inputs[key] = value
    return inputs


def check_checkout(options):
    options = action_inputs(options)
    if options.get("PERSIST-CREDENTIALS") is not False:
        raise SystemExit("Set actions/checkout persist-credentials to false.")
    if "REPOSITORY" in options:
        ref = options.get("REF")
        if not isinstance(ref, str) or not re.fullmatch(r"[a-fA-F0-9]{40}", ref):
            raise SystemExit("Pin external checkout ref to a full commit SHA.")


parse_markdown = mistune.create_markdown(renderer="ast", plugins=["table"])


def guide_links(nodes):
    for node in nodes:
        if node["type"] == "link":
            yield node["attrs"]["url"]
        elif node["type"] != "image":
            yield from guide_links(node.get("children", ()))


def heading_ids(path):
    def text(nodes):
        for node in nodes:
            if node["type"] in ("text", "codespan"):
                yield node["raw"]
            yield from text(node.get("children", ()))

    ids = set()
    for heading in parse_markdown(path.read_text()):
        if heading["type"] != "heading":
            continue
        title = "".join(text(heading["children"])).strip().lower()
        base = re.sub(r"[^\w -]", "", title).replace(" ", "-")
        slug = base
        suffix = 0
        while slug in ids:
            suffix += 1
            slug = f"{base}-{suffix}"
        ids.add(slug)
    return ids


def check_guide(directory, root):
    guide = directory / "AGENTS.md"
    if guide.is_symlink() or not guide.is_file() or not guide.read_text().strip():
        raise SystemExit(f"{guide}: add a local AGENTS.md with entry points and a focused check.")
    bridge = directory / "CLAUDE.md"
    if bridge.is_symlink() or not bridge.is_file() or bridge.read_text().strip() != "@AGENTS.md":
        raise SystemExit(f"{bridge}: use @AGENTS.md as the sole Claude import.")
    targets = set()
    for link in guide_links(parse_markdown(guide.read_text())):
        route = urlsplit(link)
        if route.scheme or route.netloc:
            continue
        name, fragment = route.path, route.fragment
        target = (directory / unquote(name)).resolve() if name else guide.resolve()
        if not target.is_relative_to(root.resolve()) or not target.is_file():
            raise SystemExit(f"{guide}: broken route {link}. Link the existing file.")
        if fragment and target.suffix.lower() == ".md" and unquote(fragment) not in heading_ids(target):
            raise SystemExit(f"{guide}: broken heading {link}. Update the fragment.")
        targets.add(target)
    return targets


def check_governance(gate, jobs):
    for field, minimum in (
        ("paths", {
            "AGENTS.md", "CLAUDE.md", "METALAYER.md", ".control/policy.yaml",
            ".control/rules.yaml", ".control/rcs-parameters.toml", ".github/workflows/check.yml",
            "scripts/check.sh", "scripts/governance.sh", "scripts/test-root.ts",
            "scripts/workspace.py", "scripts/test_workspace.py",
        }),
        ("required_checks", {"check", "security", "stability-check"}),
    ):
        values = gate.get(field) if isinstance(gate, dict) else None
        if (not isinstance(values, list)
                or not all(isinstance(value, str) and value.strip() for value in values)
                or not minimum.issubset(values)):
            raise SystemExit(f"Restore {field} as a list containing {sorted(minimum)}.")
    if gate.get("required_strata") not in (["A", "C"], ["C", "A"]):
        raise SystemExit("Set required_strata to [A, C] for independent Codex and Vertex Gemini reviews.")
    pending = list(gate["required_checks"])
    graph = {}
    while pending:
        name = pending.pop()
        if name in graph:
            continue
        job = jobs.get(name)
        if not isinstance(job, dict):
            raise SystemExit(f"Restore the required CI job {name}.")
        needs = job.get("needs", [])
        if isinstance(needs, str):
            needs = [needs]
        if not isinstance(needs, list) or not all(isinstance(dep, str) and dep.strip() for dep in needs):
            raise SystemExit(f"{name}: invalid job prerequisites.")
        graph[name] = needs
        pending.extend(needs)
        steps = job.get("steps", [])
        if "uses" in job or not isinstance(steps, list) or not steps:
            raise SystemExit(f"{name}: required checks and prerequisites must define their steps directly.")
        for step in steps:
            commands = [step[k] for k in ("run", "uses") if isinstance(step, dict) and k in step]
            if len(commands) != 1 or not isinstance(commands[0], str) or not commands[0].strip():
                raise SystemExit(f"{name}: each step needs exactly one nonempty run or uses string.")
        for item in [job, *steps]:
            if not isinstance(item, dict) or item.get("continue-on-error", False) is not False:
                raise SystemExit(f"{name}: require failures to propagate from the job and each step.")
            if item.get("if", True) is not True:
                raise SystemExit(f"{name}: keep required jobs and steps unconditional.")
    try:
        TopologicalSorter(graph).prepare()
    except CycleError as exc:
        raise SystemExit("Remove cyclic required job dependencies.") from exc


def workspace_manifests(root, pattern):
    directories = [root]
    try:
        for part in pattern.split("/"):
            children = []
            for directory in directories:
                if part == "*":
                    children.extend(sorted(directory.iterdir()))
                else:
                    children.append(directory / part)
            directories = []
            for child in children:
                try:
                    if stat.S_ISDIR(child.stat().st_mode):
                        directories.append(child)
                except FileNotFoundError:
                    continue
        for directory in directories:
            manifest = directory / "package.json"
            try:
                manifest.stat()
            except FileNotFoundError:
                continue
            yield manifest
    except OSError as exc:
        raise SystemExit(f"Cannot inspect workspace pattern {pattern}: {exc}") from exc


def check_workspace_guides(root, patterns, required_indexes=()):
    if not isinstance(patterns, list) or not patterns or any(
        not isinstance(pattern, str)
        or any(part != "*" and not re.fullmatch(r"[A-Za-z0-9_@-][A-Za-z0-9_@.-]*", part)
               for part in pattern.split("/"))
        for pattern in patterns
    ):
        raise SystemExit("Declare workspaces as a nonempty list of relative paths with literal names or single * segments.")
    indexes = {root: check_guide(root, root)}

    def require_link(index, directory):
        guide = directory / "AGENTS.md"
        if guide.resolve() not in indexes[index]:
            raise SystemExit(f"{index / 'AGENTS.md'}: add a link to {guide.relative_to(index)}.")

    def route(directory):
        if directory in indexes:
            return
        if not directory.is_relative_to(root):
            raise SystemExit("Keep workspace indexes inside the repository.")
        parent = directory.parent
        while parent != root and not (parent / "AGENTS.md").is_file():
            parent = parent.parent
        route(parent)
        require_link(parent, directory)
        indexes[directory] = check_guide(directory, root)

    for index in required_indexes:
        route(index)
    for pattern in patterns:
        for manifest in workspace_manifests(root, pattern):
            route(manifest.parent)


def check_action(step, manager):
    if "uses" not in step:
        return
    ref = step["uses"]
    check_pin(ref)
    options = step.get("with", {})
    if ref.lower().startswith("actions/checkout@"):
        check_checkout(options)
    if ref.lower().startswith("oven-sh/setup-bun@") and "bun@" + str(action_inputs(options).get("BUN-VERSION")) != manager:
        raise SystemExit(f"Match setup-bun to {manager}.")


def check_workflows(workflows, manager):
    try:
        entries = sorted(workflows.iterdir())
    except OSError as exc:
        raise SystemExit(f"Cannot enumerate workflows. Check directory permissions: {exc}") from exc
    required = None
    for workflow in entries:
        if workflow.suffix.lower() not in {".yml", ".yaml"}:
            continue
        jobs = load_yaml(workflow.read_text())["jobs"]
        for job in jobs.values():
            for step in [job, *job.get("steps", [])]:
                check_action(step, manager)
        if workflow.name == "check.yml":
            required = jobs
    if required is None:
        raise SystemExit("Restore .github/workflows/check.yml.")
    return required


def check_workspace():
    manifest = load_json((ROOT / "package.json").read_text())
    check_workspace_guides(ROOT, manifest.get("workspaces"), (ROOT / "apps", ROOT / "packages"))
    tasks = load_json((ROOT / "turbo.json").read_text())["tasks"]
    for name in {"test", "//#test", *(key for key in tasks if key.endswith("#test"))}:
        if tasks.get(name, {}).get("cache") is not False:
            raise SystemExit(f"turbo.json: set cache to false for {name} so skipped suites cannot be replayed.")
    workflows = ROOT / ".github/workflows"
    jobs = check_workflows(workflows, manifest["packageManager"])
    policy = load_yaml((ROOT / ".control/policy.yaml").read_text())
    check_governance(policy["auto_merge"]["gates"].get("governance"), jobs)


if __name__ == "__main__":
    if len(sys.argv) == 2:
        check_pin(sys.argv[1])
    elif len(sys.argv) == 1:
        check_workspace()
    else:
        raise SystemExit("Usage: workspace.py [action-reference]")
