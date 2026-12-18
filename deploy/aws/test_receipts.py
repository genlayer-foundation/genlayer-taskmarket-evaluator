import copy
import datetime
import io
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

import host


class PublicReceiptsTest(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.execute("CREATE TABLE jobs (id TEXT PRIMARY KEY, record TEXT NOT NULL)")
        self.job = json.loads((Path(__file__).resolve().parents[2] /
                               "examples/taskmarket/settled-pilot.json").read_text())

    def save(self, key, job):
        self.db.execute("INSERT INTO jobs VALUES (?, ?)", (key, json.dumps(job)))

    def test_public_eligibility_projection_is_allowlisted_fresh_and_unique_to_its_chain(self):
        self.db.execute("CREATE TABLE assignment_public_issues (task TEXT, code TEXT, checked_at INTEGER)")
        now = int(datetime.datetime.now(datetime.timezone.utc).timestamp() * 1000)
        ids = ["0x" + str(n) * 64 for n in range(6)]
        self.db.executemany("INSERT INTO assignment_public_issues VALUES(?,?,?)", [
            (ids[0], "fees", now), (ids[1], "sensitive internal error", now),
            (ids[2], "stake", now - 601_000), (ids[3], "hook", now + 60_000),
            ("malformed", "mode", now), (ids[4], "visibility", now), (ids[5], "total", now)])
        self.save(ids[5], self.job)
        self.assertEqual(host.receipt_feed(self.db)["eligibility"], [])
        self.db.execute("PRAGMA application_id = 42431")
        row, = host.receipt_feed(self.db)["eligibility"]
        self.assertEqual((row["id"], row["reasonCode"], row["network"]), (ids[0], "fees", "tempo-testnet"))
        self.assertEqual(set(row), {"venue", "network", "id", "reasonCode", "updatedAt"})
        self.assertEqual(host.receipt_feed(self.db, 4217)["eligibility"], [])

    def test_deadline_check_identifies_itself_and_flags_an_unavailable_deadline(self):
        job = {"id": self.job["id"], "phase": "tracked"}
        task = {"id": job["id"], "chainId": 4217, "evaluatorDeadline": None}
        with patch.object(host.urllib.request, "urlopen", return_value=io.BytesIO(json.dumps(task).encode())) as get:
            self.assertFalse(host.approaching_deadline(job, 4217))
            self.assertIn("InternetCourt-Monitor", get.call_args.args[0].get_header("User-agent"))
        with patch.object(host.urllib.request, "urlopen", side_effect=OSError("unavailable")), patch("sys.stderr"):
            self.assertTrue(host.approaching_deadline(job, 4217))

    def test_only_live_settled_jobs_and_explicit_public_fields(self):
        self.job["judgments"][0]["signed"] = "private-signed-bytes"
        self.job["message"] = "internal-error"
        self.save("live", self.job)
        for key, change in (("pending", {"phase": "appealing"}), ("demo", {"scenario": "approval"}),
                            ("wrong-network", {"evidence": {"chainId": 1}})):
            self.save(key, {**self.job, **change})
        feed = host.receipt_feed(self.db)
        self.assertEqual(len(feed["evaluations"]), 1)
        case = feed["evaluations"][0]
        self.assertEqual(case["amountUnits"], "950000")
        self.assertEqual(case["settlementTx"], self.job["settlement"]["tx"])
        self.assertEqual(case["rulings"][0]["reason"], self.job["judgments"][0]["result"]["reasoning"])
        self.assertEqual(set(case), {"id", "venue", "network", "completedAt", "brief", "verdict",
                                     "settlementKind", "amountUnits", "settlementTx", "rulings", "rulingNetwork"})
        self.assertEqual(set(case["rulings"][0]), {"milestone", "tx", "evmTx", "bradburyPhase", "priceUnits", "rubric", "reason", "result"})
        self.assertEqual(case["rulings"][0]["bradburyPhase"], 2)
        self.assertEqual(case["rulings"][0]["evmTx"], self.job["judgments"][0]["evmTx"])
        for private in ("private-signed-bytes", "internal-error", "submission.md"):
            self.assertNotIn(private, json.dumps(feed))

    def test_project_and_dispute_evidence_exposes_distinct_receipts_and_all_recipients(self):
        fund_tx, appeal_tx = "0x" + "1" * 64, "0x" + "2" * 64
        worker = self.job["evidence"]["worker"]
        self.job["project"] = {"id": "77", "fundingTx": fund_tx, "internal_field": "keep-private"}
        self.job["nativeDispute"] = {"appealTx": appeal_tx, "appellant": worker, "resolver": worker,
                                     "status": "changed", "appealedAt": 100, "resolverDeadline": 200,
                                     "lapseEligibleAt": 201, "resolutionAt": 150, "verdict": "partial",
                                     "resolutionTx": self.job["settlement"]["tx"]}
        self.job["settlement"]["transfers"] = [{"role": "worker", "recipient": worker, "units": "700000"},
                                              {"role": "project_refund", "recipient": self.job["evidence"]["requester"], "units": "300000"}]
        self.job["settlement"]["transfers"].append({"role": "worker_stake_return", "recipient": worker, "units": "100000"})
        self.save("verified", self.job)
        row, = host.receipt_feed(self.db)["evaluations"]
        self.assertEqual(row["projectFunding"], {"projectId": "77", "tx": fund_tx})
        self.assertEqual(row["nativeDispute"]["appealTx"], appeal_tx)
        self.assertEqual(row["settlement"]["tx"], row["settlementTx"])
        self.assertEqual(row["settlement"]["transfers"], self.job["settlement"]["transfers"])
        self.assertNotIn("keep-private", json.dumps(row))
        self.assertFalse(host.valid_lifecycle({"settlement": dict(row["settlement"], private_field="unknown")}))

    def test_bounty_rulings_identify_each_entry_and_a_missed_cutoff_has_no_verdict(self):
        self.job["agreement"]["mode"] = "bounty"
        prize = self.job["judgments"][0]
        entries = [dict(prize, milestone="Entry " + str(i), entryTx="0x" + str(i)*64) for i in (1,2)]
        self.job["judgments"] = entries
        self.job["decision"]["winningEntry"] = entries[1]["entryTx"]
        self.save("demo-bounty", self.job)
        row = host.receipt_feed(self.db)["evaluations"][0]
        self.assertEqual(row["winningEntry"], row["rulings"][1]["entryTx"])
        self.assertEqual([r["milestone"] for r in row["rulings"]], ["Entry 1","Entry 2"])
        self.job.update(phase="window_closed",judgments=[],bountyDeadline=1900000000000)
        self.job.pop("decision")
        self.db.execute("DELETE FROM jobs WHERE id=?", ("demo-bounty",))
        self.save("demo-bounty", self.job)
        feed = host.receipt_feed(self.db)
        self.assertEqual(feed["closed"][0]["phase"],"window_closed")
        self.assertFalse(feed["inProgress"] or feed["evaluations"])

    def test_failed_jury_has_no_public_score_but_a_real_zero_is_preserved(self):
        job = copy.deepcopy(self.job)
        job["agreement"]["mode"] = "bounty"
        job["phase"] = "review"
        job.pop("settlement")
        job.pop("decision")
        prize = job["judgments"][0]
        job["judgments"] = [
            dict(prize, milestone="Entry " + str(i), entryTx="0x" + str(i)*64,
                 result=dict(prize["result"], verdict=verdict, success=success, score=0))
            for i, (verdict, success) in enumerate([("error", False), ("reject", True)], 1)]
        self.save("failed-read", job)
        row, = host.receipt_feed(self.db)["unsettled"]
        failed, rejected = row["rulings"]
        self.assertEqual(failed["result"], "error")
        self.assertEqual(failed["reason"], prize["result"]["reasoning"])
        self.assertNotIn("score", failed)
        self.assertEqual(rejected["score"], 0)

    def test_contradictory_checksums_are_visible_without_a_fabricated_ruling(self):
        job = copy.deepcopy(self.job)
        job["agreement"]["mode"] = "bounty"
        job["phase"] = "evaluating"
        job.pop("settlement")
        job.pop("decision")
        reason = "The submitted SHA-256 and Keccak-256 checksums disagree for the same file."
        job["judgments"] = [{"milestone":"Entry 1", "entryTx":"0x"+"1"*64, "entryIssue":reason},
                            {"milestone":"Entry 2", "entryTx":"0x"+"2"*64}]
        self.save("integrity", job)
        row, = host.receipt_feed(self.db)["inProgress"]
        first, second = row["rulings"]
        self.assertEqual(first["entryIssue"], reason)
        self.assertNotIn("tx", first)
        self.assertNotIn("result", first)
        self.assertNotIn("entryIssue", second)

    def test_proven_winner_is_published_with_the_unscored_replacement(self):
        self.job["agreement"]["mode"] = "bounty"
        winner = self.job["judgments"][0]
        winner["entryTx"] = "0x" + "1"*64
        winner["result"]["score"] = 100
        self.job["judgments"] = [winner, {"milestone":"Entry 2", "entryTx":"0x"+"2"*64, "tx":"0x"+"3"*64,
            "replaces":{"tx":"0x"+"4"*64}, "finalJuryIssue":"Finalized consensus did not accept the ruling"}]
        self.job["decision"].update(winningEntry=winner["entryTx"], rankingProof="perfect-tiebreak")
        self.save("settled", self.job)
        row, = host.receipt_feed(self.db)["evaluations"]
        self.assertEqual(row["rankingProof"], "perfect-tiebreak")
        self.assertTrue(row["rulings"][1]["unscored"])
        self.assertNotIn("score", row["rulings"][1])
        self.assertNotIn("result", row["rulings"][1])

    def test_ineligible_bounty_entries_have_public_reasons_without_fabricated_rulings(self):
        self.job["agreement"]["mode"] = "bounty"
        entry = {"milestone":"Entry 1", "entryTx":"0x"+"1"*64, "entryIssue":"Entry contains an unsupported file type."}
        self.job["judgments"] = [entry]
        self.job["decision"]["verdict"] = "reject"
        self.job["settlement"]["kind"] = "refund"
        self.save("all-excluded", self.job)
        row, = host.receipt_feed(self.db)["evaluations"]
        self.assertEqual(row["rulings"][0]["entryIssue"], entry["entryIssue"])
        self.assertNotIn("result", row["rulings"][0])
        self.assertNotIn("tx", row["rulings"][0])
        self.assertEqual(row["settlementKind"], "refund")
        self.job.update(phase="evaluating")
        del self.job["decision"], self.job["settlement"]
        self.db.execute("DELETE FROM jobs")
        self.save("all-excluded", self.job)
        self.assertEqual(len(host.receipt_feed(self.db)["inProgress"]), 1)

    def test_retries_upload_then_publishes_only_when_records_change(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(host, "ROOT", Path(directory)), \
                patch.object(host, "command") as upload:
            upload.side_effect = RuntimeError("storage unavailable")
            with self.assertRaises(RuntimeError):
                host.publish_receipts(host.receipt_feed(self.db)["evaluations"], "receipts")
            upload.side_effect = None
            host.publish_receipts(host.receipt_feed(self.db)["evaluations"], "receipts")
            host.publish_receipts(host.receipt_feed(self.db)["evaluations"], "receipts")
            self.assertEqual(upload.call_count, 2)
            refund = copy.deepcopy(self.job)
            refund["decision"]["verdict"] = "reject"
            refund["settlement"].update(kind="refund", units="1000000")
            self.save("refund", refund)
            host.publish_receipts(host.receipt_feed(self.db)["evaluations"], "receipts")
            self.assertEqual(upload.call_count, 3)
            public = host.receipt_feed(self.db)["evaluations"][0]
            self.assertEqual((public["verdict"], public["settlementKind"], public["amountUnits"]),
                             ("reject", "refund", "1000000"))

    def test_requester_settlement_preserves_jury_decision_and_two_amounts(self):
        self.job["judgments"][0]["result"]["verdict"] = "needs_review"
        self.job.pop("decision")
        self.job.pop("settlement")
        self.job["requesterResolution"] = {"timeoutTx": "0x" + "1" * 64, "tx": "0x" + "2" * 64,
            "block": "3", "refundUnits": "800000", "workerFeeUnits": "200000"}
        self.save("closed", self.job)
        feed = host.receipt_feed(self.db)
        self.assertFalse(feed["unsettled"])
        row, = feed["evaluations"]
        self.assertEqual((row["settledBy"], row["verdict"], row["amountUnits"], row["workerFeeUnits"]),
                         ("requester", "needs_review", "800000", "200000"))

    def test_external_payment_closes_a_case_without_inventing_a_ruling(self):
        job = self.job
        job.pop("decision")
        for judgment in job["judgments"]:
            judgment.pop("result", None)
        job["completedAt"] = job["updated"]
        job["settledOutsideCourt"] = True
        receipt = job["settlement"]
        receipt["transfers"] = [{"role":"worker","recipient":job["evidence"]["worker"],"units":receipt["units"]}]
        self.save("paid", job)
        feed = host.receipt_feed(self.db)
        row, = feed["evaluations"]
        self.assertFalse(feed["inProgress"])
        self.assertEqual((row["verdict"], row["settledBy"], row["settlementTx"]), ("no_verdict", "taskmarket", receipt["tx"]))
        self.assertNotIn("result",row["rulings"][0])

    def test_external_bounty_receipt_preserves_unscored_entry_and_no_court_winner(self):
        job = self.job
        job.pop("decision")
        job["agreement"]["mode"] = "bounty"
        job["bountyDeadline"] = 1797175372000
        job["completedAt"] = job["updated"]
        job["settledOutsideCourt"] = True
        first = dict(job["judgments"][0], milestone="Entry 1", entryTx="0x"+"1"*64)
        other = {"milestone":"Entry 2", "entryTx":"0x"+"2"*64, "tx":"0x"+"3"*64,
                 "finalJuryIssue":"Finalized consensus did not accept the ruling"}
        job["judgments"] = [first, other]
        receipt = job["settlement"]
        receipt["recipient"] = "0x"+"9"*40
        receipt["transfers"] = [{"role":"worker","recipient":receipt["recipient"],"units":receipt["units"]}]
        self.save("outside", job)
        feed = host.receipt_feed(self.db)
        row, = feed["evaluations"]
        self.assertEqual((row["verdict"], row["settledBy"]), ("no_verdict", "taskmarket"))
        self.assertEqual(row["settlement"]["transfers"], receipt["transfers"])
        self.assertNotIn("winner", row)
        self.assertNotIn("winningEntry", row)
        self.assertNotIn("score", row["rulings"][1])
        self.assertNotIn("result", row["rulings"][1])

    def test_external_bounty_settlement_keeps_entry_issues_off_the_payment_verdict(self):
        for kind, role in (("payment", "worker"), ("refund", "buyer_refund")):
            for result in ("error", "needs_review"):
                with self.subTest(kind=kind, result=result):
                    job = copy.deepcopy(self.job)
                    job.pop("decision")
                    job["agreement"]["mode"] = "bounty"
                    job["completedAt"] = job["updated"]
                    job["settledOutsideCourt"] = True
                    receipt = job["settlement"]
                    receipt.update(kind=kind, transfers=[{"role": role, "recipient": "0x"+"9"*40, "units": receipt["units"]}])
                    job["judgments"] = [
                        dict(job["judgments"][0], milestone="Entry 1", entryTx="0x"+"1"*64),
                        {"milestone":"Entry 2", "entryTx":"0x"+"2"*64, "tx":"0x"+"3"*64,
                         "result":{"verdict":result, "reasoning":"Page unavailable"}}]
                    self.db.execute("DELETE FROM jobs")
                    self.save("external", job)
                    row, = host.receipt_feed(self.db)["evaluations"]
                    self.assertEqual(row["verdict"], "no_verdict")
                    self.assertEqual(row["rulings"][1]["result"], result)
                    self.assertEqual(row["settlement"]["transfers"], receipt["transfers"])

    def test_expiry_refund_preserves_jury_history_without_a_rejection(self):
        job = self.job
        job.pop("decision")
        job["agreement"]["mode"] = "bounty"
        job["completedAt"] = job["updated"]
        job["settledOutsideCourt"] = True
        job["judgments"] = [{"milestone":"Entry 1", "entryTx":"0x"+"1"*64, "tx":"0x"+"2"*64,
                             "finalJuryIssue":"Finalized consensus did not accept the ruling"}]
        receipt = job["settlement"]
        receipt["kind"] = "refund"
        receipt["recipient"] = "0x"+"3"*40
        receipt["transfers"] = [{"role":"buyer_refund","recipient":receipt["recipient"],"units":receipt["units"]}]
        self.save("expired", job)
        row, = host.receipt_feed(self.db)["evaluations"]
        self.assertEqual((row["verdict"], row["settledBy"], row["settlementKind"]), ("no_verdict", "taskmarket", "refund"))
        self.assertEqual(row["settlement"]["transfers"], receipt["transfers"])
        self.assertEqual(row["rulings"][0]["tx"], job["judgments"][0]["tx"])
        self.assertNotIn("winner", row)
        self.assertNotIn("result", row["rulings"][0])

    def test_public_milestone_reports_agreed_web_access(self):
        self.job["agreement"]["milestones"][0]["webDomains"] = ["docs.genlayer.com"]
        self.save("live", self.job)
        ruling = host.receipt_feed(self.db)["evaluations"][0]["rulings"][0]
        self.assertEqual(ruling["webDomains"], ["docs.genlayer.com"])

    def test_mainnet_settlement_carries_its_testnet_ruling_label(self):
        self.job["evidence"]["chainId"] = 4217
        self.save("hybrid", self.job)
        self.assertEqual(host.receipt_feed(self.db)["evaluations"], [])
        row, = host.receipt_feed(self.db, 4217)["evaluations"]
        self.assertEqual((row["network"], row["rulingNetwork"]), ("tempo-mainnet", "bradbury-testnet"))

    def test_mainnet_finalized_review_is_visible_without_a_transfer(self):
        job = copy.deepcopy(self.job)
        job["evidence"]["chainId"] = 4217
        job["phase"] = "review"
        job.pop("decision")
        job.pop("settlement")
        job["judgments"][0]["result"]["verdict"] = "needs_review"
        job["judgments"][0]["signed"] = "private-signed-bytes"
        self.save("review", job)
        self.save("demo", {**job, "scenario": "uncertain"})
        self.save("incomplete", {**job, "judgments": [{"milestone": "guide"}]})
        feed = host.receipt_feed(self.db, 4217)
        self.assertEqual(feed["evaluations"], [])
        case, = feed["unsettled"]
        self.assertEqual((case["network"], case["verdict"], case["rewardUnits"]),
                         ("tempo-mainnet", "needs_review", job["agreement"]["rewardUnits"]))
        self.assertNotIn("settlementTx", case)
        self.assertNotIn("amountUnits", case)
        self.assertNotIn("private-signed-bytes", json.dumps(case))
        self.assertEqual(host.receipt_feed(self.db)["unsettled"], [])
        self.db.execute("UPDATE jobs SET record = ? WHERE id = 'review'", (json.dumps({
            **self.job, "evidence": job["evidence"]}),))
        settled = host.receipt_feed(self.db, 4217)
        self.assertEqual(settled["unsettled"], [])
        self.assertEqual(len(settled["evaluations"]), 1)

    def test_enrollment_without_evidence_uses_bound_journal_and_excludes_simulations(self):
        self.db.execute("PRAGMA application_id=42431")
        job = {k: self.job[k] for k in ("id", "agreement", "updated")}
        job.update(phase="tracked", judgments=[])
        self.save("enrolled", job)
        for phase in ("expired", "cancelled"):
            closed = {**job, "phase": phase}
            self.save(phase, closed)
            self.assertFalse(host.approaching_deadline(closed, 42431))
        self.save("demo", {**job, "scenario": "approval"})
        self.save("wrong-terms", {**job, "agreement": {**job["agreement"], "settlementNetwork": "tempo-mainnet"}})
        feed = host.receipt_feed(self.db)
        row, = feed["inProgress"]
        self.assertEqual((row["network"], row["phase"]), ("tempo-testnet", "tracked"))
        self.assertNotIn("verdict", row)
        self.assertNotIn("tx", row["rulings"][0])
        self.assertEqual(feed["evaluations"] + feed["unsettled"], [])
        self.assertEqual(host.receipt_feed(self.db, 4217)["inProgress"], [])

    def test_unsubmitted_claim_can_await_the_buyer_without_a_ruling_or_settlement(self):
        self.db.execute("PRAGMA application_id=42431")
        job = {k: self.job[k] for k in ("id", "agreement", "updated")}
        job.update(phase="tracked", judgments=[], submissionClosedAt=20)
        self.save("claim", job)
        feed = host.receipt_feed(self.db)
        row, = feed["inProgress"]
        self.assertEqual(row["submissionClosedAt"], 20)
        self.assertNotIn("verdict", row)
        self.assertNotIn("settlement", row)
        self.assertTrue(host.valid_lifecycle(row))
        self.assertFalse(host.valid_lifecycle({**row, "submissionClosedAt": "private text"}))

    def test_partial_milestones_remain_in_progress_until_all_are_final(self):
        job = copy.deepcopy(self.job)
        job["phase"] = "evaluating"
        job.pop("settlement")
        job.pop("decision")
        terms = {**job["agreement"]["milestones"][0], "id": "report"}
        job["agreement"]["milestones"].append(terms)
        job["judgments"].append({"milestone": "report", "tx": "0x" + "a" * 64, "signed": "secret-bytes"})
        self.save("partial", job)
        feed = host.receipt_feed(self.db)
        self.assertEqual(feed["unsettled"] + feed["evaluations"], [])
        first, second = feed["inProgress"][0]["rulings"]
        self.assertEqual(first["result"], "approve")
        self.assertIn("tx", second)
        self.assertNotIn("result", second)
        self.assertNotIn("secret-bytes", json.dumps(feed))
        job["judgments"][1]["result"] = job["judgments"][0]["result"]
        self.db.execute("UPDATE jobs SET record=?", (json.dumps(job),))
        feed = host.receipt_feed(self.db)
        self.assertEqual(feed["inProgress"], [])
        self.assertEqual(len(feed["unsettled"]), 1)
