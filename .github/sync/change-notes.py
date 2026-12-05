"""Render candidate change evidence and status-aware Slack messages. Runs no candidate code."""
import argparse
import json
from pathlib import Path
import subprocess


def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()


def report(fork, review_path, output):
    head = git("rev-parse", "HEAD")
    # -z preserves spaces, tabs and newlines in paths. No limit on commits or changed files.
    files = subprocess.check_output([
        "git", "diff", "--name-only", "-z", fork, head
    ]).decode().rstrip("\0").split("\0")
    files = [name for name in files if name]
    commits = git("log", "--reverse", "--no-merges", "--format=%H %s", f"{fork}..{head}")
    try:
        changes = json.loads(Path(review_path).read_text())["changes"]
        if not isinstance(changes, list) or (files and not changes):
            raise ValueError("Missing change descriptions")
        for change in changes:
            if (change["kind"] not in ("feature", "fix", "maintenance")
                    or not isinstance(change["summary"], str) or not change["summary"].strip()
                    or not isinstance(change["files"], list) or not change["files"]
                    or not all(name in files for name in change["files"])):
                raise ValueError("Change description lacks changed-file evidence")
    except (OSError, ValueError, KeyError, TypeError):
        changes = None

    lines = ["## Changes in this sync candidate", "",
             f"Compared with released fork `{fork}`; candidate `{head}`.", "",
             "These changes are proposed until the sync lands on `braintrance`. Landing there does "
             "not itself prove the consuming app has deployed the editor.", ""]
    brief = []
    if changes is None:
        brief.append("Feature summary unavailable; inspect the complete commit and file inventory in the PR.")
        lines.extend([brief[0], ""])
    else:
        for kind, title in (("feature", "Features and behavior"), ("fix", "Fixes"),
                            ("maintenance", "Dependencies and maintenance")):
            group = [change for change in changes if change["kind"] == kind]
            if not group:
                continue
            lines.extend([f"### {title}", ""])
            for change in group:
                summary = " ".join(change["summary"].split())
                evidence = ", ".join(f"`{name}`" for name in change["files"])
                lines.append(f"- {summary} ({evidence})")
                brief.append(f"• [{kind}] {summary}")
            lines.append("")
        if not files:
            lines.extend(["No net file changes relative to the released fork.", ""])
            brief.append("No net file changes relative to the released fork.")

    summary = "\n".join(lines)
    inventory_start = len(lines)
    lines.extend(["<details><summary>Complete incoming commit inventory</summary>", "",
                  "Commit history can include intermediate or reverted changes; the feature notes "
                  "above describe the final candidate diff.", ""])
    lines.extend(f"- {line}" for line in commits.splitlines())
    lines.extend(["", "</details>", "", "<details><summary>Complete changed file inventory</summary>", ""])
    lines.extend(f"- `{name}`" for name in files)
    lines.extend(["", "</details>", ""])
    output = Path(output)
    output.mkdir(parents=True, exist_ok=True)
    (output / "summary.md").write_text(summary)
    (output / "inventory.md").write_text("\n".join(lines[inventory_start:]))
    (output / "changes.md").write_text("\n".join(lines))
    (output / "changes.txt").write_text("\n".join(brief))


def slack(pr, landed, failed, checks, run, notes_path):
    if landed == "yes":
        status = "Landed on braintrance"
        title = "landed"
        if failed == "true":
            status = "Landed on braintrance, but a workflow step failed"
            title = "landed with a workflow failure"
        heading = "Changes landed (consuming-app deployment not verified)"
    elif pr:
        status = "Held for review; nothing landed on braintrance"
        title = "held for review"
        heading = "Proposed changes"
    else:
        status = "Failed before opening a PR; no release confirmed"
        title = "failed"
        heading = "Candidate changes"
    table = [["Status", status]]
    # These are display fields only; landing decisions use the original job outputs.
    labels = {"checks": "Checks", "scope": "Scope", "fork guard": "Fork guard",
              "review": "Review", "login persistence": "Login persistence"}
    for item in filter(None, checks.split(", ")):
        for prefix, label in labels.items():
            if item.startswith(prefix + " "):
                table.append([label, item[len(prefix) + 1:]])
                break
        else:
            table.append(["Checks", item])
    try:
        notes = Path(notes_path).read_text().strip()
    except OSError:
        notes = "Change report unavailable; inspect the linked PR or workflow run."
    # Slack table cells are raw text: preserve literal characters without triggering mentions.
    shown = []
    for line in notes.splitlines():
        if len("\n".join([*shown, line])) > 3000:
            shown.append("… More changes in the full report linked above.")
            break
        shown.append(line)
    table.append([heading, "\n".join(shown)])
    links = [f"<{run}|View workflow run and artifact>"]
    if pr:
        links.append(f"<{pr}|View sync PR and full report>")
    return {"title": title, "text": " · ".join(links), "table": table, "link_names": False}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    report_parser = commands.add_parser("report")
    for name in ("fork", "review", "output"):
        report_parser.add_argument(f"--{name}", required=True)
    slack_parser = commands.add_parser("slack")
    for name in ("pr", "landed", "failed", "checks", "run", "notes"):
        slack_parser.add_argument(f"--{name}", default="")
    args = parser.parse_args()
    if args.command == "report":
        report(args.fork, args.review, args.output)
    else:
        print(json.dumps(slack(args.pr, args.landed, args.failed, args.checks, args.run, args.notes)))
