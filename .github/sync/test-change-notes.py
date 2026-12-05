import importlib.util
import json
from pathlib import Path
import os
import subprocess
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("change_notes", Path(__file__).with_name("change-notes.py"))
notes = importlib.util.module_from_spec(spec)
spec.loader.exec_module(notes)


class Reports(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.old = os.getcwd()
        os.chdir(self.temp.name)
        self.addCleanup(os.chdir, self.old)
        self.git("init", "-q")
        self.git("config", "user.name", "Test")
        self.git("config", "user.email", "test@example.test")
        self.git("config", "commit.gpgsign", "false")
        Path("editor.txt").write_text("old")
        self.commit("Existing editor")
        self.fork = self.git("rev-parse", "HEAD")
        Path("editor.txt").write_text("new")
        self.commit("Add import review <@everyone>")
        Path("with spaces.txt").write_text("new")
        self.commit("Fix multi-file import")
        self.review = Path("review.json")
        self.review.write_text(json.dumps({"changes": [
            {"kind": "feature", "summary": "Review mixed imports <@everyone>", "files": ["editor.txt"]},
            {"kind": "fix", "summary": "Handle filenames with spaces", "files": ["with spaces.txt"]}
        ]}))

    def git(self, *args):
        return subprocess.check_output(["git", *args], text=True).strip()

    def commit(self, subject):
        self.git("add", "--all")
        self.git("commit", "-qm", subject)

    def test_complete_candidate_evidence_and_slack_status(self):
        notes.report(self.fork, self.review, "out")
        report = Path("out/changes.md").read_text()
        self.assertIn("Features and behavior", report)
        self.assertIn("Fixes", report)
        self.assertIn("Add import review", report)
        self.assertIn("Fix multi-file import", report)
        self.assertIn("with spaces.txt", report)
        self.assertNotIn("Existing editor", report)
        held = notes.slack("https://github.com/o/r/pull/1", "", "true", "checks success, scope pass, fork guard pass, review hold",
                           "https://github.com/o/r/actions/runs/1", "out/changes.txt")
        rows = dict(held["table"])
        self.assertIn("nothing landed", rows["Status"])
        self.assertEqual(rows["Checks"], "success")
        self.assertEqual(rows["Scope"], "pass")
        self.assertEqual(rows["Fork guard"], "pass")
        self.assertEqual(rows["Review"], "hold")
        self.assertIn("<@everyone>", rows["Proposed changes"])
        self.assertNotIn("<@everyone>", held["text"])
        self.assertIn("View sync PR and full report", held["text"])
        landed = notes.slack("https://github.com/o/r/pull/1", "yes", "false", "passed",
                             "https://github.com/o/r/actions/runs/1", "out/changes.txt")
        self.assertEqual(landed["title"], "landed")
        self.assertIn("Changes landed (consuming-app deployment not verified)", dict(landed["table"]))

    def test_unavailable_or_unsupported_summary_is_explicit(self):
        for review in ("{}", "not json", '{"changes":[{"kind":"feature","summary":"Imaginary","files":["missing"]}]}'):
            self.review.write_text(review)
            notes.report(self.fork, self.review, "out")
            text = Path("out/changes.md").read_text()
            self.assertIn("Feature summary unavailable", text)
            self.assertIn("Fix multi-file import", text)
            self.assertNotIn("Imaginary", text)
        payload = notes.slack("", "", "true", "", "https://example.test/run", "missing")
        self.assertIn("Failed before opening a PR", dict(payload["table"])["Status"])
        self.assertIn("report unavailable", dict(payload["table"])["Candidate changes"])

    def test_long_slack_report_links_unabridged_notes(self):
        changes = [{"kind": "feature", "summary": f"Feature {i} " + "x" * 200,
                    "files": ["editor.txt"]} for i in range(80)]
        self.review.write_text(json.dumps({"changes": changes}))
        notes.report(self.fork, self.review, "out")
        self.assertIn("Feature 79", Path("out/changes.md").read_text())
        text = notes.slack("https://example.test/pr", "", "true", "hold",
                           "https://example.test/run", "out/changes.txt")
        self.assertLess(sum(len(cell) for row in text["table"] for cell in row), 4000)
        self.assertIn("More changes", dict(text["table"])["Proposed changes"])
        self.assertIn("full report", text["text"])

    def test_no_net_changes_and_post_landing_failure(self):
        self.review.write_text('{"changes":[]}')
        notes.report(self.git("rev-parse", "HEAD"), self.review, "out")
        self.assertIn("No net file changes", Path("out/changes.md").read_text())
        text = notes.slack("https://example.test/pr", "yes", "true", "passed",
                           "https://example.test/run", "out/changes.txt")
        status = dict(text["table"])["Status"]
        self.assertIn("Landed", status)
        self.assertIn("step failed", status)
        self.assertNotIn("nothing landed", status)


if __name__ == "__main__":
    unittest.main()
