#!/usr/bin/env python3
"""SSO bootstrap for the pinned host programs. Requires the delivery stack to exist."""
import hashlib
import json
from pathlib import Path
import subprocess
import datetime

ACCOUNT = "245374728431"
REGION = "us-east-1"
STACK = "taskmarket-evaluator-testnet"
BUCKET = STACK + "-" + ACCOUNT + "-" + REGION
HOST = "i-0d6216e45f2b7eb66"
BASE = Path(__file__).resolve().parent


def aws(*args):
    return subprocess.check_output(["aws","--region",REGION,*args],text=True).strip()


def main():
    if aws("sts","get-caller-identity","--query","Account","--output","text") != ACCOUNT:
        raise RuntimeError("Select the Foundation Apps SSO profile")
    aws("cloudformation","describe-stacks","--stack-name","internet-court-taskmarket-delivery","--query","Stacks[0].StackId")
    started = datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0)
    cmds = ["set -eu","umask 077","stage=$(mktemp -d)","trap 'rm -rf -- \"$stage\"' EXIT"]
    files = (("install.sh","taskmarket-install"),("release.py","taskmarket-release"),("host.py","taskmarket-host"))
    for source,name in files:
        path = BASE/source
        sha = hashlib.sha256(path.read_bytes()).hexdigest()
        key = "release/pinned/"+sha+"/"+source
        aws("s3","cp",str(path),"s3://"+BUCKET+"/"+key,"--only-show-errors")
        cmds += [f'aws s3 cp s3://{BUCKET}/{key} "$stage/{name}" --only-show-errors',
                 f'echo "{sha}  $stage/{name}" | sha256sum -c -']
    for _,name in files:
        cmds += [f'install -m 0700 "$stage/{name}" /usr/local/sbin/{name}.new',
                 f'mv /usr/local/sbin/{name}.new /usr/local/sbin/{name}']
    cmds += ['install -d /etc/systemd/system/taskmarket-monitor.service.d',
             "printf '%s\\n' '[Service]' 'Environment=TASKMARKET_HEALTH_SNAPSHOT=1' > /etc/systemd/system/taskmarket-monitor.service.d/delivery.conf",
             "systemctl daemon-reload","systemctl start taskmarket-monitor.timer","systemctl start taskmarket-monitor.service || journalctl -u taskmarket-monitor.service -n 2 --no-pager"]
    command = aws("ssm","send-command","--instance-ids",HOST,"--document-name","AWS-RunShellScript","--parameters",
                  json.dumps({"commands":["\n".join(cmds)]}),"--query","Command.CommandId","--output","text")
    print("Bootstrap command", command, flush=True)
    aws("ssm","wait","command-executed","--instance-id",HOST,"--command-id",command)
    modified = aws("s3api","head-object","--bucket",BUCKET,"--key","delivery/health.json","--query","LastModified","--output","text")
    if datetime.datetime.fromisoformat(modified) < started:
        raise RuntimeError("Host has not written a fresh monitoring snapshot")


if __name__ == "__main__":
    main()
