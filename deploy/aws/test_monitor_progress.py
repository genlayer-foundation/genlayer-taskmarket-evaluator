import io
import json
import sqlite3
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import host


class MonitorProgressTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        (self.root / "state").mkdir()
        self.db = sqlite3.connect(self.root / "state/taskmarket.sqlite")
        self.addCleanup(self.db.close)
        self.db.executescript("""
            PRAGMA application_id = 42431;
            CREATE TABLE assignment_worker (id INTEGER PRIMARY KEY, wallet TEXT);
            CREATE TABLE assignment_scans (wallet TEXT PRIMARY KEY, first_block INTEGER, next_block INTEGER);
            CREATE TABLE pending_case_publications (task TEXT PRIMARY KEY, since_ms INTEGER);
            INSERT INTO assignment_worker VALUES(1, 'active');
            INSERT INTO assignment_scans VALUES('previous', 0, 90001);
            INSERT INTO assignment_scans VALUES('active', 0, 101);
        """)

    def samples(self, finalized, chain=42431):
        response = io.BytesIO(json.dumps(finalized).encode())
        with patch.object(host.urllib.request, "urlopen", return_value=response) as rpc:
            samples = host.progress_metrics(self.root, chain)
        return {s["MetricName"]: s for s in samples}, rpc

    def test_idle_active_wallet_tracks_finalized_head(self):
        samples, rpc = self.samples({"result": {"number": "0x64"}})
        self.assertEqual(samples["AssignmentScanLagBlocks"]["Value"], 0)
        self.assertEqual(samples["OldestPendingCasePublicationSeconds"]["Value"], 0)
        self.assertEqual(samples["AssignmentScanLagBlocks"]["Dimensions"][-1], {"Name": "Network", "Value": "tempo-testnet"})
        request = rpc.call_args.args[0]
        self.assertEqual(json.loads(request.data)["params"], ["finalized", False])
        self.assertEqual(request.full_url, "https://rpc.moderato.tempo.xyz")

    def test_mainnet_lag_and_oldest_pending_publication(self):
        self.db.execute("PRAGMA application_id = 4217")
        now = int(time.time() * 1000)
        self.db.executemany("INSERT INTO pending_case_publications VALUES(?, ?)",
                            [("new", now - 20_000), ("old", now - 400_000)])
        self.db.commit()
        samples, rpc = self.samples({"result": {"number": "0x200"}}, 4217)
        self.assertEqual(samples["AssignmentScanLagBlocks"]["Value"], 412)
        self.assertIn(samples["OldestPendingCasePublicationSeconds"]["Value"], (400, 401))
        self.assertEqual(samples["OldestPendingCasePublicationSeconds"]["Dimensions"][-1], {"Name": "Network", "Value": "tempo-mainnet"})
        self.assertEqual(rpc.call_args.args[0].full_url, "https://rpc.tempo.xyz")

    def test_unavailable_measurements_are_missing_and_independent(self):
        with patch("sys.stderr"):
            for bad in ({"error": {"code": -1}}, {"result": None}, {"result": {"number": "0x01"}}):
                samples, _ = self.samples(bad)
                self.assertEqual(set(samples), {"OldestPendingCasePublicationSeconds"})
            with patch.object(host.urllib.request, "urlopen", side_effect=TimeoutError()):
                self.assertEqual([m["MetricName"] for m in host.progress_metrics(self.root, 42431)],
                                 ["OldestPendingCasePublicationSeconds"])
            self.db.execute("DELETE FROM assignment_scans WHERE wallet='active'")
            self.db.commit()
            samples, rpc = self.samples({"result": {"number": "0x64"}})
            self.assertEqual(set(samples), {"OldestPendingCasePublicationSeconds"})
            rpc.assert_not_called()
            samples, _ = self.samples({}, 4217)
            self.assertEqual(samples, {})
            self.assertEqual(host.progress_metrics(self.root / "missing", 42431), [])

    def test_monitor_failure_still_reports_independent_network_progress(self):
        empty = {"result": {"number": "0x64"}}
        with patch.object(host, "ROOT", self.root), patch.dict(host.os.environ, {"MONITOR_MAINNET": "1"}), \
                patch.object(host, "backup", side_effect=RuntimeError("backup unavailable")), \
                patch.object(host.urllib.request, "urlopen", return_value=io.BytesIO(json.dumps(empty).encode())), \
                patch.object(host, "command") as command, patch("sys.stderr"):
            with self.assertRaisesRegex(RuntimeError, "backup unavailable"):
                host.monitor("bucket")
        samples = {s["MetricName"]: s["Value"] for s in json.loads(command.call_args.args[-1])}
        self.assertEqual(samples, {"Healthy": 0, "NeedsAttention": 0, "AssignmentScanLagBlocks": 0,
                                   "OldestPendingCasePublicationSeconds": 0})
