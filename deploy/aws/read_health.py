"""Display only the evaluator's host-generated operating counters and six alarm states."""
import datetime
import json
import os
import subprocess
import tempfile
from pathlib import Path

SERVICE = "taskmarket-evaluator-testnet"
ALARM_NAMES = [SERVICE + "-worker-health", SERVICE + "-review-deadline"] + [
    "taskmarket-evaluator-progress-" + network + "-" + suffix
    for network in ("tempo-mainnet","tempo-testnet") for suffix in ("scan-lag","case-publication")]


def main():
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp)/"health.json"
        subprocess.run(["aws","s3api","get-object","--bucket",SERVICE+"-245374728431-us-east-1","--key",
                        "delivery/health.json",str(path)],stdout=subprocess.DEVNULL,check=True)
        snapshot = json.loads(path.read_text())
    alarms = json.loads(subprocess.check_output(["aws","cloudwatch","describe-alarms","--alarm-names",*ALARM_NAMES,
                                      "--query","MetricAlarms[].[AlarmName,StateValue]","--output","json"]))
    if {a[0] for a in alarms} != set(ALARM_NAMES):
        raise RuntimeError("Incomplete evaluator alarm response")
    sample = datetime.datetime.fromisoformat(snapshot["sampledAt"])
    age = (datetime.datetime.now(datetime.timezone.utc)-sample).total_seconds()
    view = {"sampledAt":snapshot["sampledAt"],"fresh":0 <= age < 300,"healthy":snapshot["healthy"],
            "needsAttention":snapshot["needsAttention"],"networks":snapshot["networks"],"alarms":dict(alarms)}
    report = json.dumps(view,indent=2,sort_keys=True)
    print(report)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"],"a") as out:
            out.write("### Internet Court evaluator\n\n```json\n"+report+"\n```\n")
    if not view["fresh"]:
        raise RuntimeError("The host monitoring sample is stale")
    if not view["healthy"] or view["needsAttention"] or any(state != "OK" for state in view["alarms"].values()):
        raise RuntimeError("The evaluator needs attention. See network status and alarms above.")


if __name__ == "__main__":
    main()
