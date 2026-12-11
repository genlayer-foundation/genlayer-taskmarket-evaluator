import hashlib
import json

import pytest

from .conftest import model_reply

PROGRAM = "contracts/taskmarket_faucet_ranking.py"
SOURCE = "https://monitor.example.org/archive.json"
BRIEF = "Find five working faucets.\n\nAcceptance criteria:\n1. List all five faucets.\n\nFaucet evidence: observed-24h/v1 " + SOURCE
STAMP = "2026-12-01T10:00:00Z"
URLS = ["https://faucets.example.org/" + str(i) for i in range(5)]
ROWS = [{"url":u, "checkedAt":STAMP, "dispensing":True} for u in URLS]
FILES = [{"name":"faucets.json","text":json.dumps([{"url":u,"checkedAt":STAMP} for u in URLS])}]


def arguments(files, rows=ROWS):
    from datetime import datetime
    prefix = sorted([r["url"],int(datetime.fromisoformat(r["checkedAt"].replace("Z","+00:00")).timestamp()*1000),r["dispensing"]] for r in rows)
    digest = hashlib.sha256(json.dumps(prefix,separators=(",",":")).encode()).hexdigest()
    meta = {"comparison_policy":"faucet-ranking/v1","ranked_bounty":True,"decision_policy":"pass-fail",
            "rubric_version":"test","faucet_report":SOURCE,"submittedAtUTC":"2026-12-01T10:01:00Z",
            "faucet_archive":{"cutoffUTC":"2026-12-01T10:05:00Z","sha256":digest}}
    return BRIEF,json.dumps(files),"Score the deliverable.",json.dumps(meta)


def report(vm, rows, status=200):
    vm.mock_web(SOURCE, {"status":status, "body":json.dumps({"version":"faucet-status/v1","observations":rows})})


def test_each_judge_confirms_delivery_observations(direct_vm, direct_deploy):
    report(direct_vm,ROWS)
    direct_vm.mock_llm("Evaluate the submission",model_reply({"grade":"complete","confidence":95,"reason":"All five required faucets have matching observations."}))
    c=direct_deploy(PROGRAM,*arguments(FILES))
    assert c.get_result()["score"] == 100
    assert SOURCE in c.get_web_evidence()
    direct_vm.clear_mocks()
    report(direct_vm, ROWS + [{"url":URLS[0],"checkedAt":"2026-12-01T10:06:00Z","dispensing":False}])
    direct_vm.mock_llm("Review the leader",model_reply({"fair":True}))
    assert direct_vm.run_validator()


@pytest.mark.parametrize("files", [[], [{"name":"faucets.json","text":"[]"}],
    [{"name":"faucets.json","text":json.dumps([{"url":URLS[0],"checkedAt":"2026-12-01T10:02:00Z"}])}],
    [{"name":"faucets.json","text":json.dumps([{"url":URLS[0],"checkedAt":"2026-11-30T09:59:00Z"}])}]])
def test_missing_or_wrong_delivery_proof_is_a_scored_rejection(direct_vm,direct_deploy,files):
    c=direct_deploy(PROGRAM,*arguments(files))
    assert c.get_result()["success"] and c.get_result()["verdict"]=="reject" and c.get_result()["score"]==0
    assert direct_vm.run_validator()


def test_missing_observation_in_the_pinned_log_scores_zero(direct_vm, direct_deploy):
    rows = ROWS[1:]
    report(direct_vm, rows)
    contract = direct_deploy(PROGRAM, *arguments(FILES, rows))
    result = contract.get_result()
    assert result["verdict"] == "reject" and result["score"] == 0
    assert URLS[0] in result["reasoning"]
    assert direct_vm.run_validator()


def test_monitor_closed_before_delivery(direct_vm,direct_deploy):
    rows = ROWS + [{"url":URLS[0],"checkedAt":"2026-12-01T10:00:30Z","dispensing":False}]
    report(direct_vm,rows)
    c=direct_deploy(PROGRAM,*arguments(FILES,rows))
    assert "closure before delivery" in c.get_result()["reasoning"]
    assert c.get_result()["verdict"]=="reject"


@pytest.mark.parametrize("rows,status", [(ROWS,503),(ROWS[1:],200)])
def test_verifier_outage_or_changed_history_never_becomes_a_losing_score(direct_vm,direct_deploy,rows,status):
    report(direct_vm,rows,status)
    with pytest.raises(Exception,match="Faucet monitor unavailable"):
        direct_deploy(PROGRAM,*arguments(FILES))
