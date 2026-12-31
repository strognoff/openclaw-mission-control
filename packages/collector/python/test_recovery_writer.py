#!/usr/bin/env python3
"""Tests for the native recovery writer.

The writer is the integration point a lane's own runner calls with its
own durable stage-specific outcome. These tests pin the semantics that
matter: it reports, it never acts, it never fabricates success, and it
never re-opens a terminal incident.
"""
import importlib.util
import json
import os
import pathlib
import sys
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent

spec = importlib.util.spec_from_file_location(
    "recovery_writer", HERE / "recovery_writer.py")
w = importlib.util.module_from_spec(spec)
# dataclasses resolves the module through sys.modules, so it must be
# registered BEFORE the module body is executed.
sys.modules[spec.name] = w
spec.loader.exec_module(w)


class ReportOutcomeTests(unittest.TestCase):

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="mc-recovery-writer-")
        self.journal = os.path.join(self.tmp, "journal.jsonl")
        self.lane = [l for l in w.LANES if l.job_id == "df-pm"][0]

    def rows(self):
        return w.read_journal(self.journal)

    def test_failure_is_recorded_as_an_incident(self):
        res = w.report_outcome(
            self.lane, status="failed", stage="media",
            run_id="run_20261231T120000Z-abcdef",
            detected_at="2026-12-31T12:05:00Z",
            summary="render failed: LlmIdleTimeoutError (elapsedMs=59994)",
            path=self.journal)
        self.assertTrue(res["ok"])
        self.assertEqual(res["written"], 1)
        rows = self.rows()
        self.assertEqual(len(rows), 1)
        row = rows[0]
        self.assertEqual(row["jobId"], "df-pm")
        self.assertEqual(row["status"], "requires_attention")
        self.assertTrue(row["autoRecoverAllowed"])
        self.assertFalse(row["verified"])

    def test_validation_failure_is_parked_not_retried(self):
        res = w.report_outcome(
            self.lane, status="failed", stage="media",
            run_id="run_20261231T120000Z-abcdef",
            detected_at="2026-12-31T12:05:00Z",
            summary="scenes 2 and 3 were blocked for text",
            path=self.journal)
        self.assertEqual(res["written"], 1)
        row = self.rows()[0]
        self.assertEqual(row["status"], "requires_attention")
        self.assertFalse(row["autoRecoverAllowed"])
        self.assertEqual(row["classifiedAs"], "validation")

    def test_success_is_not_an_incident(self):
        w.report_outcome(
            self.lane, status="success", stage="verify",
            run_id="run_20261231T120000Z-abcdef",
            detected_at="2026-12-31T12:05:00Z",
            summary="DF PM orchestrator: success run_id=x video_id=y",
            path=self.journal)
        self.assertEqual(self.rows(), [])

    def test_explicit_public_verification_closes_same_occurrence_only(self):
        run="run_20261231T120000Z-abcdef"
        w.report_outcome(self.lane,status="failed",stage="media",run_id=run,detected_at="2026-12-31T12:05:00Z",summary="render failed",path=self.journal)
        self.assertEqual(w.report_outcome(self.lane,status="success",stage="publish",run_id="other",detected_at="2026-12-31T13:00:00Z",summary="",path=self.journal,verified=True)["written"],0)
        self.assertEqual(w.report_outcome(self.lane,status="success",stage="publish",run_id=run,detected_at="2026-12-31T13:00:00Z",summary="",path=self.journal)["written"],0)
        self.assertEqual(w.report_outcome(self.lane,status="success",stage="publish",run_id=run,detected_at="2026-12-31T13:00:00Z",summary="",path=self.journal,verified=True)["written"],1)
        first,last=self.rows()
        self.assertEqual(first["incidentKey"],last["incidentKey"])
        self.assertEqual(first["detectedAt"],last["detectedAt"])
        self.assertEqual(last["phase"],"media")
        self.assertTrue(last["verified"])
        self.assertEqual(w.report_outcome(self.lane,status="success",stage="publish",run_id=run,detected_at="2026-12-31T13:01:00Z",summary="",path=self.journal,verified=True)["written"],0)

    def test_skip_is_not_an_incident(self):
        res = w.report_outcome(
            self.lane, status="skipped_no_topic", stage="select_topic",
            run_id="run_20261231T120000Z-abcdef",
            detected_at="2026-12-31T12:05:00Z",
            summary="no eligible topic",
            path=self.journal)
        self.assertEqual(res["written"], 0)
        self.assertEqual(res["reason"], "not_a_failure")
        self.assertEqual(self.rows(), [])

    def test_verified_incident_is_never_reopened(self):
        w.report_outcome(
            self.lane, status="failed", stage="media",
            run_id="run_20261231T120000Z-abcdef",
            detected_at="2026-12-31T12:05:00Z",
            summary="render failed: LlmIdleTimeoutError (elapsedMs=59994)",
            path=self.journal)
        key = self.rows()[0]["incidentKey"]
        with open(self.journal, "a") as fh:
            fh.write(json.dumps({
                "incidentKey": key, "jobId": "df-pm", "phase": "media",
                "status": "verified", "classifiedAs": "transient",
                "safeCause": "resume_from_artifact", "attempt": 0,
                "maxAttempts": 3, "detectedAt": "2026-12-31T12:05:00Z",
                "updatedAt": "2026-12-31T13:00:00Z", "nextCheckAt": None,
                "autoRecoverAllowed": False, "verified": True,
            }, sort_keys=True) + chr(10))
        res = w.report_outcome(
            self.lane, status="failed", stage="media",
            run_id="run_20261231T140000Z-abcdef",
            detected_at="2026-12-31T14:05:00Z",
            summary="render failed: LlmIdleTimeoutError (elapsedMs=59994)",
            path=self.journal)
        self.assertEqual(res["written"], 1)
        self.assertNotEqual(res["incidentKey"],key)
        latest = w.latest_by_key(self.rows())[key]
        self.assertEqual(latest["status"], "verified")

    def test_repeated_failure_observation_does_not_invent_retry(self):
        for stamp in ("2026-12-31T12:05:00Z","2026-12-31T12:05:00Z","2026-12-31T12:06:00Z"):
            w.report_outcome(self.lane,status="failed",stage="media",run_id="run_a",detected_at=stamp,summary="render failed: LlmIdleTimeoutError",path=self.journal)
        self.assertEqual(len(self.rows()),1)
        self.assertEqual(self.rows()[0]["attempt"],0)
        self.assertEqual(self.rows()[0]["status"],"requires_attention")

    def test_missing_timestamp_or_occurrence_refused(self):
        for run,stamp in ((None,"2026-12-31T12:05:00Z"),("run_a",None),("run_a","not-a-date")):
            result=w.report_outcome(self.lane,status="failed",stage="media",run_id=run,detected_at=stamp,summary="failed",path=self.journal)
            self.assertFalse(result["ok"])
        self.assertFalse(os.path.exists(self.journal))

    def test_fifo_and_symlink_refused_without_blocking(self):
        os.mkfifo(self.journal)
        args=dict(status="failed",stage="media",run_id="run_a",detected_at="2026-12-31T12:05:00Z",summary="failed",path=self.journal)
        self.assertFalse(w.report_outcome(self.lane,**args)["ok"])
        os.unlink(self.journal)
        target=self.journal+".target"
        pathlib.Path(target).write_text("preserve")
        os.symlink(target,self.journal)
        self.assertFalse(w.report_outcome(self.lane,**args)["ok"])
        self.assertEqual(pathlib.Path(target).read_text(),"preserve")

    def test_dry_run_writes_nothing(self):
        res = w.report_outcome(
            self.lane, status="failed", stage="media",
            run_id="run_20261231T120000Z-abcdef",
            detected_at="2026-12-31T12:05:00Z",
            summary="render failed: LlmIdleTimeoutError (elapsedMs=59994)",
            path=self.journal, dry_run=True)
        self.assertEqual(res["written"], 0)
        self.assertEqual(self.rows(), [])

    def test_unlisted_lane_is_refused(self):
        lane = w.Lane("not-a-real-job", "media")
        res = w.report_outcome(
            lane, status="failed", stage="media", run_id="r",
            detected_at="2026-12-31T12:05:00Z", summary="boom",
            path=self.journal)
        self.assertFalse(res["ok"])
        self.assertEqual(res["reason"], "job_not_allowed")
        self.assertEqual(self.rows(), [])

    def test_row_carries_only_contract_fields(self):
        w.report_outcome(
            self.lane, status="failed", stage="media",
            run_id="run_20261231T120000Z-abcdef",
            detected_at="2026-12-31T12:05:00Z",
            summary="render failed: LlmIdleTimeoutError (elapsedMs=59994)",
            path=self.journal)
        allowed = {
            "incidentKey", "jobId", "phase", "status", "classifiedAs",
            "safeCause", "attempt", "maxAttempts", "detectedAt",
            "updatedAt", "nextCheckAt", "autoRecoverAllowed", "verified",
        }
        row = self.rows()[0]
        self.assertEqual(set(row.keys()), allowed)
        self.assertRegex(row["incidentKey"], r"^inc_[0-9a-f]{16}$")
        self.assertNotIn("Timeout", row["incidentKey"])


class ClassificationTests(unittest.TestCase):

    def test_the_real_receipts_classify_as_expected(self):
        cases = [
            ("orchestrator: failed at stage=media", "validation"),
            ("render failed: LlmIdleTimeoutError (elapsedMs=59994)", "transient"),
            ("invalid_grant: Token has been expired or revoked.", "auth"),
            ("scenes 2 and 3 were blocked for text", "validation"),
            ("out of memory: shared memory limit", "admission"),
            ("429 Too Many Requests", "rate"),
            ("NO_ELIGIBLE_DARK_TOPIC", "data"),
            ("quality exception: the caption appears over a turtle image", "validation"),
            ("PV PM production is blocked at the final stitch", "validation"),
            ("missing facts in the research bundle", "data"),
        ]
        for text, expected in cases:
            got = w.classify(text, phase="media").classified_as
            self.assertEqual(got, expected, text)

    def test_only_the_retryable_classes_are_retryable(self):
        for name in ("transient", "provider", "rate", "admission"):
            self.assertTrue(w.classified_is_retryable(name))
        for name in ("data", "validation", "auth", "permanent", "unknown"):
            self.assertFalse(w.classified_is_retryable(name))


if __name__ == "__main__":
    unittest.main(verbosity=2)
