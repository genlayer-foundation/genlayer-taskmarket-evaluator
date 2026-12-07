#!/usr/bin/env python3
"""Host-owned, serialized application replacement. The SSM document accepts only two hex IDs."""
import fcntl
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

SERVICE = "taskmarket-evaluator-testnet"
REGISTRY = "245374728431.dkr.ecr.us-east-1.amazonaws.com/" + SERVICE
BUCKET = SERVICE + "-245374728431-us-east-1"
ROOT = Path("/srv/taskmarket-evaluator")
STATE = Path("/var/lib/taskmarket-delivery")
NETWORKS = (("tempo-testnet", "", 4732), ("tempo-mainnet", "-mainnet", 4733))
MAIN_REF = "https://api.github.com/repos/genlayer-foundation/genlayer-taskmarket-evaluator/git/ref/heads/main"


def command(*args, **kwargs):
    return subprocess.check_output(args, text=True, **kwargs).strip()


def pinned(image):
    if not re.fullmatch(re.escape(REGISTRY) + r"@sha256:[0-9a-f]{64}", image):
        raise ValueError("A pinned Foundation evaluator image is required")
    return image


def save(path, data):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as f:
        json.dump(data, f)
        f.flush()
        os.fsync(f.fileno())
    os.replace(f.name, path)
    fd = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def active_image(suffix):
    return pinned(command("docker", "inspect", "-f", "{{.Config.Image}}", "taskmarket-worker" + suffix))


def free_image_space(protected):
    minimum = 4 * 1024**3
    if shutil.disk_usage("/var/lib/docker").free >= minimum:
        return
    # Docker lists newest first. Protect those, every container and the release/rollback targets.
    images = command("docker", "image", "ls", REGISTRY, "--digests", "--no-trunc",
                     "--format", "{{.Repository}}@{{.Digest}}").splitlines()
    images = list(dict.fromkeys(i for i in images if re.fullmatch(re.escape(REGISTRY) + r"@sha256:[0-9a-f]{64}", i)))
    keep = set(protected).union(images[:3])
    containers = command("docker", "ps", "-aq").splitlines()
    if containers:
        keep.update(command("docker", "inspect", "--format", "{{.Config.Image}}", *containers).splitlines())
    for image in reversed(images):
        if image in keep:
            continue
        digest = image.split("@")[1]
        stored = command("aws", "ecr", "batch-get-image", "--region", "us-east-1", "--repository-name", SERVICE,
                         "--image-ids", "imageDigest=" + digest, "--query", "images[0].imageId.imageDigest", "--output", "text")
        if stored != digest:
            continue
        command("docker", "image", "rm", image)
        if shutil.disk_usage("/var/lib/docker").free >= minimum:
            return
    raise RuntimeError("Insufficient Docker space for the evaluator release after checking recoverable images")


def worker_state(suffix):
    return command("docker","exec","taskmarket-worker"+suffix,"sh","-c",
                   'if [ -n "$TASKMARKET_WORKER_STATUS" ]; then cat "$TASKMARKET_WORKER_STATUS"; else echo legacy; fi')


def healthy(suffix, port, image, allow_legacy=False):
    states = command("docker", "inspect", "-f", "{{.State.Running}} {{.Config.Image}}",
                     "taskmarket-worker" + suffix, "taskmarket-ledger" + suffix).splitlines()
    if states != ["true " + image] * 2:
        return False
    state = "legacy" if allow_legacy else worker_state(suffix)
    if state != "ready" and not (state == "legacy" and allow_legacy) and not (not suffix and state == "waiting-for-taskmarket"):
        return False
    root = ROOT / "mainnet" if suffix else ROOT
    path = root / "state/taskmarket.sqlite.worker"
    with urllib.request.urlopen(f"http://127.0.0.1:{port}/evaluations", timeout=4) as response:
        if response.status != 200:
            return False
    with sqlite3.connect(path.as_uri() + "?mode=rw", uri=True, timeout=0) as db:
        try:
            db.execute("BEGIN EXCLUSIVE")
        except sqlite3.OperationalError as error:
            if "locked" in str(error):
                return True
            raise
        return False


def install(target, image, allow_legacy=False):
    network, suffix, port = target
    env = dict(os.environ, AWS_REGION="us-east-1", BUCKET=BUCKET,
               RECEIPTS_BUCKET=SERVICE+"-receipts-245374728431-us-east-1", IMAGE=pinned(image),
               TASKMARKET_SETTLEMENT_NETWORK=network)
    command("bash", "/usr/local/sbin/taskmarket-install", "--containers-only", env=env)
    for _ in range(90):
        try:
            if healthy(suffix, port, image, allow_legacy):
                return
        except (OSError, sqlite3.Error, subprocess.CalledProcessError):
            pass
        time.sleep(2)
    raise RuntimeError(network + " did not become ready")


def restore(pending, previous):
    for target in NETWORKS:
        network, suffix, port = target
        old = pinned(previous[network])
        try:
            if healthy(suffix, port, old, allow_legacy=True):
                continue
        except (OSError, sqlite3.Error, subprocess.CalledProcessError):
            pass
        install(target, old, allow_legacy=True)
    pending.unlink()


def release(sha):
    pending = STATE / "pending.json"
    if pending.exists():
        restore(pending, json.loads(pending.read_text()))
    with urllib.request.urlopen(MAIN_REF, timeout=15) as result:
        if json.load(result)["object"]["sha"] != sha:
            return "superseded"
    digest = command("aws", "ecr", "batch-get-image", "--repository-name", SERVICE,
                     "--image-ids", "imageTag=git-"+sha, "--query", "images[0].imageId.imageDigest", "--output", "text")
    image = pinned(REGISTRY + "@" + digest)
    old = {network:active_image(suffix) for network,suffix,_ in NETWORKS}
    free_image_space({image, *old.values()})
    save(pending, old)
    try:
        for target in NETWORKS:
            if old[target[0]] != image or not healthy(target[1],target[2],image):
                install(target, image)
    except Exception:
        restore(pending, old)
        raise
    pending.unlink()
    return "deployed"


def main(sha, request):
    if not re.fullmatch("[0-9a-f]{40}", sha) or not re.fullmatch("[0-9a-f]{32}", request):
        raise ValueError("Invalid release identifiers")
    os.umask(0o077)
    STATE.mkdir(parents=True, exist_ok=True)
    with (STATE / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        status = "failed"
        states = {}
        try:
            status = release(sha)
            if status == "deployed":
                states = {n:worker_state(s) for n,s,_ in NETWORKS}
        finally:
            with tempfile.NamedTemporaryFile(mode="w") as f:
                json.dump({"commit":sha,"request":request,"status":status,"workers":states},f)
                f.flush()
                command("aws","s3","cp",f.name,"s3://"+BUCKET+"/delivery/receipts/"+request+".json","--only-show-errors")


if __name__ == "__main__":
    main(*sys.argv[1:])
