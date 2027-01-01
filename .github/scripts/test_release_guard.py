"""Exercise release policy without GitHub or Docker credentials."""

from contextlib import contextmanager
import unittest
from unittest.mock import patch

import release_guard as guard
import verify_run


SHA = "a" * 40
HEAD = "b" * 40
REPO = "owner/repo"
TAG = "v1.3.0"
OWNER = "1234"


class Versions(unittest.TestCase):
    def test_strict_semver_and_increments(self):
        self.assertEqual(guard.highest(["v1.2.9", "v1.10.0", "v3.0.0-rc.1", "v02.0.0",
                                        "v2.00.1", "v1.9.9"]), "v1.10.0")
        self.assertEqual(guard.next_tag("v1.2.3", "major"), "v2.0.0")
        self.assertEqual(guard.next_tag("v1.2.3", "minor"), "v1.3.0")
        self.assertEqual(guard.next_tag("v1.2.3", "patch"), "v1.2.4")
        self.assertEqual(guard.next_tag(None, "patch"), "v0.0.1")
        with self.assertRaises(ValueError):
            guard.next_tag("v1.2.3", "prerelease")

    def test_pending_tag_reserves_version(self):
        with patch.object(guard, "github_api", side_effect=[
            [{"name": "v1.3.0"}, {"name": "v2.0.0-rc.1"}],
            [{"tag_name": "v1.2.0", "prerelease": False, "draft": False},
             {"tag_name": "v3.0.0", "prerelease": False, "draft": True}],
        ]):
            self.assertEqual(guard.history(), ("v1.3.0", "v1.2.0"))


class Publication(unittest.TestCase):
    @contextmanager
    def policy(self, *, main=SHA, target=SHA, comparison="ahead",
               merge_base=SHA, reserved=TAG, previous="v1.2.0"):
        def api(path):
            if path == "git/ref/heads/main":
                return {"object": {"sha": main}}
            if path == f"compare/{SHA}...{main}":
                return {"status": comparison, "merge_base_commit": {"sha": merge_base}}
            raise AssertionError(f"Unexpected API path: {path}")

        with (patch.object(guard, "github_api", side_effect=api),
              patch.object(guard, "tag_object", return_value=({"type": "commit", "sha": target}, None)),
              patch.object(guard, "history", return_value=(reserved, previous))):
            yield

    def stable(self):
        return guard.publication("stable", SHA, f"refs/tags/{TAG}")

    def test_edge_must_still_be_current(self):
        with self.policy():
            self.assertEqual(guard.publication("edge", SHA, "refs/heads/main"), ("edge", ""))
            with self.assertRaises(ValueError):
                guard.publication("edge", SHA, "refs/heads/feature")
        with self.policy(main=HEAD):
            self.assertIsNone(guard.publication("edge", SHA, "refs/heads/main"))

    def test_can_publish_ancestor(self):
        with self.policy(main=HEAD):
            self.assertEqual(self.stable(), (TAG, "v1.2.0"))

    def test_stable_rejects_moved_tags_diverged_history_and_old_versions(self):
        for overrides in (
            {"target": HEAD},
            {"main": HEAD, "comparison": "diverged"},
            {"main": HEAD, "merge_base": HEAD},
            {"reserved": "v1.4.0"},
            {"previous": TAG},
        ):
            with self.subTest(overrides=overrides), self.policy(**overrides):
                with self.assertRaises(ValueError):
                    self.stable()
        with self.policy():
            with self.assertRaises(ValueError):
                guard.publication("stable", SHA, "refs/tags/v1.3.0-rc.1")


class PreviousChecks(unittest.TestCase):
    def setUp(self):
        self.target = {"type": "commit", "sha": SHA}
        self.annotation = {
            "message": f"Release {TAG}\n\nTriggered-by: @test-owner\nValidation-run: 42",
            "verification": {"verified": True},
        }
        self.run = {
            "path": ".github/workflows/stable.yml", "event": "workflow_dispatch",
            "run_attempt": 1, "head_branch": "main",
            "head_repository": {"full_name": REPO},
            "actor": {"id": int(OWNER), "login": "test-owner"},
            "triggering_actor": {"id": int(OWNER)},
        }
        self.gate = {"name": f"checks / Validate {SHA}", "conclusion": "success"}
        self.tag_job = {"name": f"Tag {TAG} at {SHA}", "status": "in_progress", "conclusion": None}

    def verified(self, jobs=None):
        with (patch.object(verify_run, "tag_object", return_value=(self.target, self.annotation)),
              patch.object(verify_run, "github_api", side_effect=[
                  self.run, {"jobs": jobs if jobs is not None else [self.gate, self.tag_job]},
              ])):
            return verify_run.verified(TAG, SHA, REPO, OWNER)

    def test_verified_exact_attempt_while_tag_runs(self):
        self.assertTrue(self.verified())

    def test_reject_wrong_tag_signature_revision_or_attempt(self):
        self.annotation["verification"]["verified"] = False
        self.assertFalse(self.verified())
        self.annotation["verification"]["verified"] = True
        self.target["sha"] = HEAD
        self.assertFalse(self.verified())
        self.target["sha"] = SHA
        self.run["run_attempt"] = 2
        self.assertFalse(self.verified())

    def test_reject_missing_duplicate_or_failed_exact_job(self):
        for jobs in (
            [self.tag_job],
            [self.gate, self.gate, self.tag_job],
            [{**self.gate, "name": f"checks / Validate {HEAD}"}, self.tag_job],
            [{**self.gate, "conclusion": "skipped"}, self.tag_job],
            [self.gate, {**self.tag_job, "status": "completed", "conclusion": "failure"}],
        ):
            with self.subTest(jobs=jobs):
                self.assertFalse(self.verified(jobs))


if __name__ == "__main__":
    unittest.main()
