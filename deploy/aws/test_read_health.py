import contextlib
import datetime
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import read_health


class HealthReportTest(unittest.TestCase):
    def report(self, *, attention=False, failing=None, age=0):
        now = datetime.datetime.now(datetime.timezone.utc)
        snapshot = {
            "sampledAt": (now - datetime.timedelta(seconds=age)).isoformat(),
            "healthy": True, "needsAttention": attention,
            "networks": {network: {"worker": "ready"} for network in ("tempo-testnet", "tempo-mainnet")},
        }
        alarms = [[name, "ALARM" if name == failing else "OK"] for name in read_health.ALARM_NAMES]

        def download(command, **kwargs):
            Path(command[-1]).write_text(json.dumps(snapshot))

        with tempfile.TemporaryDirectory() as tmp:
            summary = Path(tmp) / "summary"
            out = io.StringIO()
            with patch.dict(read_health.os.environ, GITHUB_STEP_SUMMARY=str(summary)), \
                    patch.object(read_health.subprocess, "run", side_effect=download), \
                    patch.object(read_health.subprocess, "check_output", return_value=json.dumps(alarms)), \
                    contextlib.redirect_stdout(out):
                if attention or failing or age >= 300:
                    with self.assertRaisesRegex(RuntimeError, "stale" if age >= 300 else "needs attention"):
                        read_health.main()
                else:
                    read_health.main()
            return json.loads(out.getvalue()), summary.read_text()

    def test_stack_name_does_not_limit_the_alarm_to_testnet(self):
        deadline = "taskmarket-evaluator-testnet-review-deadline"
        report, summary = self.report(attention=True, failing=deadline)
        self.assertTrue(report["healthy"])
        self.assertTrue(report["needsAttention"])
        self.assertEqual(report["alarms"][deadline], "ALARM")
        self.assertEqual(report["combinedAlarms"], {
            deadline: ["tempo-mainnet", "tempo-testnet"],
            "taskmarket-evaluator-testnet-worker-health": ["tempo-mainnet", "tempo-testnet"],
        })
        self.assertIn("both Tempo networks", summary)

    def test_progress_alarm_keeps_its_network(self):
        lag = "taskmarket-evaluator-progress-tempo-testnet-scan-lag"
        report, _ = self.report(failing=lag)
        self.assertEqual(len(report["alarms"]), 6)
        self.assertEqual(report["alarms"][lag], "ALARM")
        self.assertNotIn(lag, report["combinedAlarms"])

    def test_freshness_still_gates_a_clear_report(self):
        self.assertTrue(self.report()[0]["fresh"])
        self.assertFalse(self.report(age=301)[0]["fresh"])
