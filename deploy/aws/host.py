#!/usr/bin/env python3
"""Bootstrap the evaluator's two credentials and monitor its local SQLite database."""
import datetime
import hashlib
from contextlib import closing
from http.client import HTTPException
from http.server import BaseHTTPRequestHandler
import json
import os
import re
import socketserver
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import urllib.request

ROOT = Path("/srv/taskmarket-evaluator")
SERVICE = "taskmarket-evaluator-testnet"

def valid_jury_fields(item):
    def uint(value):
        return isinstance(value, str) and re.fullmatch(r"(0|[1-9][0-9]{0,77})", value)

    def count(value, cap):
        return type(value) is int and 0 <= value <= cap

    if not {"rounds", "history", "quote", "juryStale", "quoteStale"}.intersection(item):
        return True
    if item.get("bradburyPhase") != 3 or not re.fullmatch(r"0x[0-9a-fA-F]{64}", item.get("tx", "")):
        return False
    if any(field in item and item[field] is not True for field in ("juryStale", "quoteStale")):
        return False
    if "quote" in item:
        q = item["quote"]
        if not (uint(item.get("decision")) and type(item.get("deadline")) is int and
                isinstance(q, dict) and set(q) == {"bond", "funding"} and all(uint(x) for x in q.values())):
            return False
    rounds = item.get("rounds", [])
    history = item.get("history", [])
    if not (isinstance(rounds, list) and len(rounds) <= 256 and isinstance(history, list) and len(history) <= 512):
        return False
    for r in rounds:
        if not isinstance(r, dict) or set(r) != {"index", "committed", "revealed", "result", "jurors"}:
            return False
        jurors = r["jurors"]
        if not (isinstance(jurors, list) and count(r["index"], 255) and count(r["result"], 255) and
                count(r["committed"], len(jurors)) and count(r["revealed"], r["committed"])):
            return False
        for j in jurors:
            if not (isinstance(j, dict) and set(j) == {"address", "vote"} and count(j["vote"], 255) and
                    isinstance(j["address"], str) and re.fullmatch(r"0x[0-9a-fA-F]{40}", j["address"])):
                return False
    for d in history:
        if not (isinstance(d, dict) and {"decision","deadline","status"} <= set(d) <= {"decision","deadline","status","result"} and
                uint(d["decision"]) and count(d["deadline"], 2**53-1) and
                d["status"] in ("Accepted","Undetermined","Validators timeout","Leader timeout","Finalized")):
            return False
        if "result" in d:
            result = d["result"]
            if not (isinstance(result, dict) and set(result) == {"verdict","reasoning"} and
                    result["verdict"] in ("approve","reject","needs_review","error") and
                    isinstance(result["reasoning"], str) and len(result["reasoning"]) <= 6000):
                return False
    return True


BOUNTY_ENTRY_ISSUES = {"Entry exceeds the 48 KiB text limit.", "Entry contains an unsupported file type.",
                      "Entry contains a file that is not valid UTF-8.",
                      "The submitted SHA-256 and Keccak-256 checksums disagree for the same file."}

TRANSFER_ROLES = {"worker", "buyer_refund", "project_refund", "evaluator_fee", "returned_evaluator_fee", "worker_rejection_fee",
                  "worker_stake_return", "worker_stake_forfeit"}


def valid_lifecycle(row):
    if "submissionClosedAt" in row and not (row.get("phase") == "tracked" and
            type(row["submissionClosedAt"]) is int and 0 < row["submissionClosedAt"] < 10**11 and "bounty" not in row):
        return False
    def hex_value(value, length):
        return isinstance(value, str) and bool(re.fullmatch(r"0x[0-9a-f]{%d}" % length, value))

    if "evaluatorVerdict" in row and row["evaluatorVerdict"] not in ("approve", "partial", "reject"):
        return False
    if "projectFunding" in row:
        p = row["projectFunding"]
        if (not isinstance(p, dict) or set(p) != {"projectId", "tx"} or not isinstance(p["projectId"], str)
                or not re.fullmatch(r"[1-9][0-9]{0,77}", p["projectId"]) or not hex_value(p["tx"], 64)):
            return False
    if "settlement" in row:
        receipt = row["settlement"]
        if (not isinstance(receipt, dict) or set(receipt) != {"tx", "transfers"} or not hex_value(receipt["tx"], 64)
                or not isinstance(receipt["transfers"], list) or not receipt["transfers"]):
            return False
        for leg in receipt["transfers"]:
            if (not isinstance(leg, dict) or set(leg) != {"role", "recipient", "units"} or leg["role"] not in TRANSFER_ROLES
                    or not hex_value(leg["recipient"], 40) or not re.fullmatch(r"[1-9][0-9]{0,77}", leg["units"])):
                return False
    if "marketAppeal" in row:
        window = row["marketAppeal"]
        if (not isinstance(window, dict) or set(window) != {"evaluatedTx", "deadline", "resolver"}
                or not hex_value(window["evaluatedTx"], 64) or not hex_value(window["resolver"], 40)
                or type(window["deadline"]) is not int or not 0 < window["deadline"] < 10**11):
            return False
    if "nativeDispute" in row:
        d = row["nativeDispute"]
        base = {"status", "appealTx", "appellant", "resolver", "appealedAt", "resolverDeadline", "lapseEligibleAt"}
        end = {"resolutionTx", "resolutionAt", "verdict"}
        if not isinstance(d, dict) or d.get("status") not in {"open", "upheld", "changed", "lapsed", "settled_unclassified"}:
            return False
        if (set(d) != (base if d["status"] == "open" else base | end) or not hex_value(d["appealTx"], 64)
                or not all(hex_value(d[k], 40) for k in ("resolver", "appellant"))
                or not all(type(d[k]) is int and 0 < d[k] < 10**11 for k in ("appealedAt", "resolverDeadline", "lapseEligibleAt"))):
            return False
        if d["status"] != "open" and (not hex_value(d["resolutionTx"], 64) or type(d["resolutionAt"]) is not int
                                       or d["verdict"] not in {"approve", "partial", "reject"}):
            return False
    return True


def serve_cases(bucket, network, socket_path):
    if network not in ("tempo-testnet", "tempo-mainnet"):
        raise ValueError("Unknown settlement network")

    class Publisher(BaseHTTPRequestHandler):
        def do_PUT(self):
            if not re.fullmatch(r"/0x[0-9a-f]{64}", self.path):
                return self.send_error(400)
            try:
                size = int(self.headers.get("Content-Length", "0"))
                if not 0 < size <= 512_000:
                    return self.send_error(413)
                record = json.loads(self.rfile.read(size))
                if (set(record) - {"id", "network", "phase", "milestones", "submissionClosedAt", "bounty", "nativeDispute", "marketAppeal", "settlement", "projectFunding", "evaluatorVerdict"} or
                        not valid_lifecycle(record) or
                        not {"id", "network", "phase", "milestones"} <= set(record) or
                        record["network"] != network or record["id"] != self.path[1:]):
                    return self.send_error(400)
                if "bounty" in record:
                    b = record["bounty"]
                    if (not isinstance(b, dict) or set(b) - {"deadline", "verdict", "winner", "winningEntry"} or
                            ("deadline" in b and type(b["deadline"]) is not int) or
                            ("verdict" in b and b["verdict"] not in ("approve", "reject")) or
                            ("winningEntry" in b and not re.fullmatch(r"0x[0-9a-f]{64}", b["winningEntry"])) or
                            ("winner" in b and not re.fullmatch(r"0x[0-9a-f]{40}", b["winner"]))):
                        return self.send_error(400)
                for item in record["milestones"]:
                    if (set(item) - {"milestone", "status", "tx", "evmTx", "originalJury", "bradburyPhase", "decision", "deadline", "result", "webDomains", "entryTx", "entryIssue", "score", "refreshPending", "rounds", "history", "quote", "juryStale", "quoteStale"} or
                            not valid_jury_fields(item) or
                            ("originalJury" in item and not re.fullmatch(r"0x[0-9a-f]{64}", item["originalJury"])) or
                            ("refreshPending" in item and item["refreshPending"] is not True) or
                            ("entryIssue" in item and ("bounty" not in record or item.get("entryIssue") not in BOUNTY_ENTRY_ISSUES
                             or "entryTx" not in item or "tx" in item or "result" in item or item.get("status") != "Ineligible entry")) or
                            ("entryTx" in item and not re.fullmatch(r"0x[0-9a-f]{64}", item["entryTx"])) or
                            ("score" in item and (type(item["score"]) is not int or not 0 <= item["score"] <= 100)) or
                            ("bradburyPhase" in item and item["bradburyPhase"] not in (2, 3)) or
                            ("evmTx" in item and not re.fullmatch(r"0x[0-9a-fA-F]{64}", item["evmTx"])) or
                            ("webDomains" in item and not (isinstance(item["webDomains"], list) and
                             1 <= len(item["webDomains"]) <= 8 and all(isinstance(d, str) and len(d) <= 253 and
                             re.fullmatch(r"[a-z0-9.-]+", d) for d in item["webDomains"]))) or
                            ("result" in item and set(item["result"]) != {"verdict", "reasoning"})):
                        return self.send_error(400)
                subprocess.run(["aws", "s3", "cp", "-", "s3://" + bucket + "/cases/" + network + self.path + ".json",
                                "--content-type", "application/json", "--cache-control", "no-store",
                                "--only-show-errors"], input=json.dumps(record).encode(), check=True, timeout=9)
                self.send_response(204)
                self.end_headers()
            except (ValueError, TypeError, KeyError):
                self.send_error(400)
            except (OSError, subprocess.SubprocessError):
                self.send_error(503)

    class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
        daemon_threads = True

    # BaseHTTPRequestHandler's default access log expects an IP address.
    Publisher.log_message = lambda self, *args: None
    Path(socket_path).parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    Path(socket_path).unlink(missing_ok=True)
    with Server(socket_path, Publisher) as server:
        os.chmod(socket_path, 0o600)
        server.serve_forever()


def command(*args):
    return subprocess.check_output(args, text=True).strip()


def credentials(mainnet=False):
    root = ROOT / "mainnet" if mainnet else ROOT
    secret_name = "/mainnet-evaluator" if mainnet else "/evaluator"
    raw = command("aws", "secretsmanager", "get-secret-value", "--secret-id", SERVICE + secret_name,
                  "--query", "SecretString", "--output", "text")
    secret = json.loads(raw)
    for relative, value in (("keys/bradbury.key", secret["bradbury"]),
                            ("keys/evaluator/keystore.json", json.dumps(secret["taskmarket"]))):
        dest = root / relative
        dest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(mode="w", dir=dest.parent, delete=False) as handle:
            handle.write(value)
        os.replace(handle.name, dest)


def backup(database, bucket, root, filename_in_bucket):
    marker = root / "last-backup-sha256"
    with tempfile.TemporaryDirectory(dir=root) as directory:
        filename = Path(directory) / "journal.sqlite"
        target = sqlite3.connect(filename)
        try:
            database.backup(target)
            if target.execute("PRAGMA integrity_check").fetchone() != ("ok",):
                raise RuntimeError("SQLite backup failed its integrity check")
        finally:
            target.close()
        digest = hashlib.sha256(filename.read_bytes()).hexdigest()
        if marker.exists() and marker.read_text() == digest:
            return
        command("aws", "s3", "cp", str(filename), "s3://" + bucket + "/backups/" + filename_in_bucket,
                "--only-show-errors")
        marker.write_text(digest)


# The worker writes only assignment IDs and fixed codes after verifying public visibility.
# Revalidate the projection here so arbitrary queue errors can never reach the site.
PUBLIC_POSTING_CODES = {"submissions", "mode", "stake", "fees", "hook", "requester", "reward", "brief", "web", "milestones", "total", "agreement"}


def public_posting_issues(database, chain, network):
    if database.execute("PRAGMA application_id").fetchone()[0] != chain or not database.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='assignment_public_issues'").fetchone():
        return []
    now = int(datetime.datetime.now(datetime.timezone.utc).timestamp() * 1000)
    rows = database.execute("""
        SELECT task, code, checked_at FROM assignment_public_issues
        WHERE checked_at BETWEEN ? AND ?
          AND NOT EXISTS (SELECT 1 FROM jobs WHERE id=task)
        ORDER BY checked_at DESC, task
    """, (now - 10 * 60_000, now))
    return [{"id": task, "network": network, "venue": "taskmarket", "reasonCode": code,
             "updatedAt": datetime.datetime.fromtimestamp(stamp / 1000, datetime.timezone.utc).isoformat()}
            for task, code, stamp in rows
            if type(task) is str and re.fullmatch(r"0x[0-9a-f]{64}", task) and code in PUBLIC_POSTING_CODES
            and type(stamp) is int]


def receipt_feed(database, chain=42431):
    # The live worker only marks a job settled after matching its Tempo transfer.
    # Project individual public fields. Journal records can contain signed bytes.
    journal_chain = database.execute("PRAGMA application_id").fetchone()[0]
    network = "tempo-mainnet" if chain == 4217 else "tempo-testnet"
    rows = database.execute("""
        SELECT record FROM jobs
        WHERE json_extract(record, '$.scenario') IS NULL
          AND json_extract(record, '$.phase') NOT IN ('expired', 'cancelled')
          AND (json_extract(record, '$.evidence.chainId') = ?
               OR (json_extract(record, '$.evidence') IS NULL AND ? = ?
                   AND COALESCE(json_extract(record, '$.agreement.settlementNetwork'), ?) = ?))
        ORDER BY json_extract(record, '$.updated') DESC, id
    """, (chain, journal_chain, chain, network, network))
    evaluations, unsettled, in_progress, closed = [], [], [], []
    for (record,) in rows:
        job = json.loads(record)
        milestones = {m["id"]: m for m in job["agreement"]["milestones"]}
        judgments = job.get("judgments", [])
        # The signer persists a result only after verifying the finalized contract and its inputs.
        row = {
            "venue": "taskmarket", "network": network,
            "rulingNetwork": "bradbury-testnet", "id": job["id"],
            "brief": job["agreement"]["brief"],
            "rulings": [],
        }
        proof = {}
        project = job.get("project")
        if project:
            proof["projectFunding"] = {"projectId": project.get("id"), "tx": project.get("fundingTx")}
        if job.get("marketAppeal"):
            proof["marketAppeal"] = job["marketAppeal"]
        if job.get("nativeDispute"):
            proof["nativeDispute"] = job["nativeDispute"]
        receipt = job.get("settlement", {})
        if job["phase"] == "settled" and receipt.get("transfers"):
            proof["settlement"] = {"tx": receipt["tx"], "transfers": receipt["transfers"]}
        requester_resolution = job.get("requesterResolution")
        if job["phase"] == "settled" and requester_resolution and job.get("evidence"):
            proof["settlement"] = {"tx": requester_resolution["tx"], "transfers": [
                {"role": role, "recipient": job["evidence"][party], "units": requester_resolution[amount]}
                for role, party, amount in (("buyer_refund", "requester", "refundUnits"),
                                            ("worker_rejection_fee", "worker", "workerFeeUnits"),
                                            ("worker_stake_return", "worker", "workerStakeReturnUnits"))
                if int(requester_resolution.get(amount, 0)) > 0]}
        if valid_lifecycle(proof):
            row.update(proof)
        closed_at = job.get("submissionClosedAt")
        if (job["phase"] == "tracked" and not job.get("evidence") and not judgments
                and job["agreement"].get("mode") != "bounty" and type(closed_at) is int and 0 < closed_at < 10**11):
            row["submissionClosedAt"] = closed_at
        by_milestone = {j["milestone"]: j for j in judgments}
        if job["agreement"].get("mode") == "bounty":
            row["mode"] = "bounty"
            row["bountyDeadline"] = job.get("bountyDeadline")
            decision = job.get("decision", {})
            if decision.get("verdict") == "approve":
                row["winner"] = decision["worker"]
                row["winningEntry"] = decision["winningEntry"]
                if decision.get("rankingProof") == "perfect-tiebreak":
                    row["rankingProof"] = "perfect-tiebreak"
            if judgments:
                prize = next(iter(milestones.values()))
                milestones = {j["milestone"]: prize for j in judgments}
        for key, terms in milestones.items():
            j = by_milestone.get(key, {})
            ruling = {"milestone": key, "rubric": terms["rubric"], "priceUnits": terms["awardUnits"]}
            if j.get("entryTx"):
                ruling["entryTx"] = j["entryTx"]
                if row.get("mode") == "bounty" and not j.get("tx") and j.get("entryIssue") in BOUNTY_ENTRY_ISSUES:
                    ruling["entryIssue"] = j["entryIssue"]
                if j.get("result"):
                    result = j["result"]
                    if j.get("tx") and result.get("success") is True and result["verdict"] in ("approve", "reject"):
                        ruling["score"] = result["score"]
                elif row.get("rankingProof") == "perfect-tiebreak" and j.get("finalJuryIssue") and j.get("replaces") and j.get("tx"):
                    ruling["unscored"] = True
            if terms.get("webDomains"):
                ruling["webDomains"] = terms["webDomains"]
            if j.get("tx"):
                ruling["tx"] = j["tx"]
                ruling["bradburyPhase"] = j.get("bradburyPhase", 2)
                if j.get("evmTx"):
                    ruling["evmTx"] = j["evmTx"]
                if j.get("result"):
                    ruling.update(result=j["result"]["verdict"], reason=j["result"]["reasoning"])
            row["rulings"].append(ruling)
        if job["phase"] == "window_closed":
            closed.append(dict(row, phase=job["phase"], updatedAt=job["updated"], rewardUnits=job["agreement"]["rewardUnits"]))
        elif job["phase"] == "settled" and job.get("settledOutsideCourt") and row.get("settlement"):
            receipt = job["settlement"]
            # Bounty entries are separate submissions. Their individual failures
            # cannot supply a payment verdict for a prize settled by Taskmarket.
            outcomes = set() if row.get("mode") == "bounty" else {r.get("result") for r in row["rulings"]}
            verdict = "error" if "error" in outcomes else "needs_review" if "needs_review" in outcomes else "no_verdict"
            evaluations.append(dict(row, completedAt=job["completedAt"], verdict=verdict,
                                    settledBy="taskmarket", settlementKind=receipt["kind"],
                                    amountUnits=receipt["units"], settlementTx=receipt["tx"]))
        elif not row["rulings"] or not all("result" in ruling or "entryIssue" in ruling or ruling.get("unscored") for ruling in row["rulings"]):
            in_progress.append(dict(row, phase=job["phase"], updatedAt=job["updated"], rewardUnits=job["agreement"]["rewardUnits"]))
        elif job["phase"] == "settled" and job.get("requesterResolution"):
            receipt = job["requesterResolution"]
            evaluations.append(dict(row, completedAt=job.get("completedAt", job["updated"]), verdict="needs_review",
                                    settledBy="requester", settlementKind="refund", amountUnits=receipt["refundUnits"],
                                    workerFeeUnits=receipt["workerFeeUnits"], timeoutTx=receipt["timeoutTx"],
                                    settlementTx=receipt["tx"]))
        elif job["phase"] == "settled":
            receipt = job["settlement"]
            evaluations.append(dict(row, completedAt=job.get("completedAt", job["updated"]), verdict=job["decision"]["verdict"],
                                    settlementKind=receipt["kind"], amountUnits=receipt["units"], settlementTx=receipt["tx"]))
        else:
            verdict = (job.get("decision") or {}).get("verdict")
            if verdict is None:
                if all("entryIssue" in r for r in row["rulings"]):
                    in_progress.append(dict(row, phase=job["phase"], updatedAt=job["updated"], rewardUnits=job["agreement"]["rewardUnits"]))
                    continue
                outcomes = {j["result"]["verdict"] for j in judgments if j.get("result")}
                verdict = "error" if "error" in outcomes else "needs_review" if "needs_review" in outcomes else "finalized"
            unsettled.append(dict(row, updatedAt=job["updated"], verdict=verdict, rewardUnits=job["agreement"]["rewardUnits"]))
    return {"version": 1, "evaluations": evaluations, "unsettled": unsettled, "inProgress": in_progress, "closed": closed,
            "eligibility": public_posting_issues(database, chain, network)}


def publish_receipts(evaluations, bucket, unsettled=(), in_progress=(), closed=(), eligibility=()):
    evaluations.sort(key=lambda row: (row["completedAt"], row["network"], row["id"]), reverse=True)
    unsettled = sorted(unsettled, key=lambda row: (row["updatedAt"], row["network"], row["id"]), reverse=True)
    active = sorted(in_progress, key=lambda row: (row["updatedAt"], row["network"], row["id"]), reverse=True)
    payload = json.dumps({"version": 1, "evaluations": evaluations, "unsettled": unsettled, "inProgress": active,
                          "eligibility": sorted(eligibility, key=lambda r: (r["updatedAt"], r["network"], r["id"]), reverse=True), "closed": sorted(closed, key=lambda r: (r["updatedAt"], r["id"]), reverse=True)},
                         ensure_ascii=False, separators=(",", ":")).encode()
    digest = hashlib.sha256(payload).hexdigest()
    marker = ROOT / "last-published-receipts"
    stamp = bucket + "/" + digest
    if marker.exists() and marker.read_text() == stamp:
        return
    with tempfile.NamedTemporaryFile(dir=ROOT) as handle:
        handle.write(payload)
        handle.flush()
        command("aws", "s3", "cp", handle.name, "s3://" + bucket + "/completed.json",
                "--content-type", "application/json", "--cache-control", "public, max-age=60",
                "--only-show-errors")
    marker.write_text(stamp)


def approaching_deadline(job, chain):
    if job["phase"] in ("review", "disputed"):
        return True
    if job["phase"] not in ("tracked", "evaluating", "ready"):
        return False
    if job.get("agreement", {}).get("mode") == "bounty" and job.get("bountyDeadline"):
        remaining = job["bountyDeadline"] / 1000 - datetime.datetime.now(datetime.timezone.utc).timestamp()
        return remaining <= 7200
    api = "https://api.taskmarket.dev" if chain == 4217 else "https://testnet-api-market.daydreams.systems"
    url = api + "/api/tasks/" + job["id"] + "?chainId=" + str(chain)
    request = urllib.request.Request(url, headers={
        "User-Agent": "InternetCourt-Monitor/1.0 (+https://taskmarket.internetcourt.org)",
        "Accept": "application/json",
    })
    try:
        with urllib.request.urlopen(request, timeout=8) as response:
            task = json.load(response)
        if task["id"] != job["id"] or task["chainId"] != chain:
            raise ValueError("Taskmarket returned a different task or network")
        deadline = task["evaluatorDeadline"]
        if deadline is None:
            return False
        due = datetime.datetime.fromisoformat(deadline.replace("Z", "+00:00"))
        return (due - datetime.datetime.now(datetime.timezone.utc)).total_seconds() <= 7200
    except (OSError, HTTPException, KeyError, ValueError, TypeError, AttributeError) as error:
        # Flag an unknown deadline while continuing to publish cases and check worker health.
        print(f"Deadline check failed for {job['id']} on {chain}: {error}", file=sys.stderr)
        return True


def worker_has_lock(root):
    path = root / "state/taskmarket.sqlite.worker"
    if not path.is_file():
        return False
    db = sqlite3.connect(path.as_uri() + "?mode=rw", uri=True, timeout=0)
    try:
        db.execute("BEGIN EXCLUSIVE")
        db.rollback()
        return False
    except sqlite3.OperationalError as error:
        if "locked" in str(error):
            return True
        raise
    finally:
        db.close()


def assignment_scan_lag(database, chain):
    row = database.execute("""
        SELECT next_block FROM assignment_scans AS s
        JOIN assignment_worker AS w ON w.wallet = s.wallet WHERE w.id = 1
    """).fetchone()
    if not row:
        raise ValueError("The active wallet has no forward scan cursor")
    endpoint = "https://rpc.tempo.xyz" if chain == 4217 else "https://rpc.moderato.tempo.xyz"
    payload = {"jsonrpc": "2.0", "id": 1, "method": "eth_getBlockByNumber", "params": ["finalized", False]}
    request = urllib.request.Request(endpoint, data=json.dumps(payload).encode(),
                                     headers={"Content-Type": "application/json", "User-Agent": "InternetCourt-Monitor/1.0"})
    with urllib.request.urlopen(request, timeout=5) as response:
        number = json.load(response)["result"]["number"]
    if not isinstance(number, str) or not re.fullmatch(r"0x[0-9a-fA-F]+", number):
        raise ValueError("Invalid finalized block number")
    lag = int(number, 16) - (row[0] - 1)
    if lag < 0:
        raise ValueError("Finalized head is behind the saved cursor")
    return lag


def oldest_pending_publication(database):
    oldest, = database.execute("SELECT MIN(since_ms) FROM pending_case_publications").fetchone()
    if oldest is None:
        return 0
    now_ms = int(datetime.datetime.now(datetime.timezone.utc).timestamp() * 1000)
    return max(0, (now_ms - oldest) // 1000)


def progress_metrics(root, chain):
    network = "tempo-mainnet" if chain == 4217 else "tempo-testnet"
    dimensions = [{"Name": "Service", "Value": SERVICE}, {"Name": "Network", "Value": network}]
    metrics = []
    try:
        with closing(sqlite3.connect((root / "state/taskmarket.sqlite").as_uri() + "?mode=ro", uri=True)) as db:
            if db.execute("PRAGMA application_id").fetchone()[0] != chain:
                raise ValueError("Journal belongs to a different Tempo network")
            for name, unit, read in (
                    ("OldestPendingCasePublicationSeconds", "Seconds", lambda: oldest_pending_publication(db)),
                    ("AssignmentScanLagBlocks", "Count", lambda: assignment_scan_lag(db, chain))):
                try:
                    metrics.append({"MetricName": name, "Value": read(), "Unit": unit, "Dimensions": dimensions})
                except (sqlite3.Error, OSError, HTTPException, ValueError, TypeError, KeyError) as error:
                    # The alarm treats missing samples as breaching. Preserve independent measurements.
                    print(f"{network} {name} unavailable: {error}", file=sys.stderr)
    except (sqlite3.Error, ValueError) as error:
        print(f"{network} progress metrics unavailable: {error}", file=sys.stderr)
    return metrics


def monitor(bucket):
    healthy, attention = 0, 0
    samples = {}
    try:
        deployments = [(ROOT, 42431, "journal.sqlite", "", 4732)]
        if os.environ.get("MONITOR_MAINNET") == "1":
            deployments.append((ROOT / "mainnet", 4217, "mainnet.sqlite", "-mainnet", 4733))
        evaluations, unsettled, in_progress, closed = [], [], [], []
        eligibility = []
        services_healthy = True
        for root, chain, object_name, suffix, port in deployments:
            db = sqlite3.connect((root / "state/taskmarket.sqlite").as_uri() + "?mode=ro", uri=True)
            try:
                backup(db, bucket, root, object_name)
                if os.environ.get("TASKMARKET_HEALTH_SNAPSHOT") == "1":
                    cursor = db.execute("SELECT first_block,next_block FROM assignment_scans AS s JOIN assignment_worker AS w ON w.wallet=s.wallet WHERE w.id=1").fetchone()
                    overdue = db.execute("SELECT count(*) FROM assignment_queue WHERE retry_at<=?", (int(datetime.datetime.now().timestamp()*1000),)).fetchone()[0]
                    samples["tempo-mainnet" if suffix else "tempo-testnet"] = {
                        "firstBlock":cursor[0] if cursor else None,"nextBlock":cursor[1] if cursor else None,
                        "overdueRetries":overdue,"backupVerified":True}
                rows = db.execute("SELECT record FROM jobs WHERE json_extract(record, '$.phase') != 'settled'")
                if any(approaching_deadline(json.loads(row[0]), chain) for row in rows):
                    attention = 1
                feed = receipt_feed(db, chain)
                evaluations.extend(feed["evaluations"])
                unsettled.extend(feed["unsettled"])
                in_progress.extend(feed["inProgress"])
                closed.extend(feed["closed"])
                eligibility.extend(feed["eligibility"])
            finally:
                db.close()
            processes = command("docker", "inspect", "--format", "{{.State.Running}}",
                                "taskmarket-worker" + suffix, "taskmarket-ledger" + suffix).splitlines()
            if os.environ.get("TASKMARKET_HEALTH_SNAPSHOT") == "1":
                state = subprocess.run(["docker","exec","taskmarket-worker"+suffix,"sh","-c",
                    'if [ -z "$TASKMARKET_WORKER_STATUS" ]; then echo legacy; else cat "$TASKMARKET_WORKER_STATUS"; fi'],
                    text=True,capture_output=True,timeout=8)
                value = state.stdout.strip()
                startup = value if state.returncode == 0 and value in ("ready","legacy","waiting-for-taskmarket","starting") else "unavailable"
                samples["tempo-mainnet" if suffix else "tempo-testnet"]["worker"] = startup
                services_healthy &= startup in ("ready","legacy")
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/evaluations", timeout=5) as response:
                services_healthy &= processes == ["true", "true"] and response.status == 200 and worker_has_lock(root)
        publish_receipts(evaluations, os.environ["RECEIPTS_BUCKET"], unsettled, in_progress, closed, eligibility)
        healthy = int(services_healthy)
    finally:
        metrics = [{"MetricName": name, "Value": value, "Unit": "Count",
                    "Dimensions": [{"Name": "Service", "Value": SERVICE}]}
                   for name, value in (("Healthy", healthy), ("NeedsAttention", attention))]
        for root, chain, _, _, _ in deployments:
            metrics.extend(progress_metrics(root, chain))
        command("aws", "cloudwatch", "put-metric-data", "--namespace", "GenLayer/Taskmarket",
                "--metric-data", json.dumps(metrics))
        if os.environ.get("TASKMARKET_HEALTH_SNAPSHOT") == "1":
            snapshot = {"sampledAt":datetime.datetime.now(datetime.timezone.utc).isoformat(),
                        "healthy":bool(healthy),"needsAttention":bool(attention),"networks":samples}
            for metric in metrics:
                network = next((d["Value"] for d in metric["Dimensions"] if d["Name"] == "Network"), None)
                if network in samples:
                    samples[network][metric["MetricName"]] = metric["Value"]
            with tempfile.NamedTemporaryFile(mode="w") as f:
                json.dump(snapshot, f)
                f.flush()
                command("aws","s3","cp",f.name,"s3://"+bucket+"/delivery/health.json","--only-show-errors")
    if not healthy:
        raise RuntimeError("Evaluator did not pass its health check")


if __name__ == "__main__":
    os.umask(0o077)
    if sys.argv[1:] == ["credentials"]:
        credentials()
    elif sys.argv[1:] == ["credentials", "tempo-mainnet"]:
        credentials(True)
    elif len(sys.argv) == 3 and sys.argv[1] == "monitor":
        monitor(sys.argv[2])
    elif len(sys.argv) == 5 and sys.argv[1] == "publish-cases":
        serve_cases(*sys.argv[2:])
    else:
        raise SystemExit("Usage: host.py credentials | monitor BUCKET")
