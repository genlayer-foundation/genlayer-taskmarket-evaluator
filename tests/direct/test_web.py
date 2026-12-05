import hashlib
import json
import pytest
from .conftest import model_reply

URL = "https://records.genlayer.com/receipt"
PAGE = "Payment ABC completed on 21 November for 27 units."


def deploy(deploy_contract, urls):
    return deploy_contract("contracts/acp_evaluator.py", "Check the cited receipt", URL,
                           "Verify the payment using the cited page.",
                           json.dumps({"web": {"domains": ["records.genlayer.com"], "urls": urls}}))


def mock_judge(vm, ref):
    vm.mock_web(URL, {"body": PAGE})
    vm.mock_llm("Payment ABC completed on 21 November", model_reply({
        "score": 90, "confidence": 88, "reasoning": "The dated receipt confirms payment.",
        "citations": [ref]}))


def test_judges_read_and_bind_the_same_page(direct_vm, direct_deploy):
    mock_judge(direct_vm, "S1.1")
    contract = deploy(direct_deploy, [URL])
    ruling = contract.get_result()
    assert ruling["verdict"] == "approve", ruling
    assert PAGE in ruling["reasoning"]
    assert contract.get_web_evidence() == {URL: hashlib.sha256(PAGE.encode()).hexdigest()}
    assert direct_vm.run_validator()
    proposal = {"score":90,"confidence":88,"verdict":"approve","reasoning":"Paid",
                "hashes":contract.get_web_evidence(),"citations":{"S1.1":[URL, "Invented text"]}}
    assert not direct_vm.run_validator(leader_result=proposal)
    proposal["citations"] = {"S1.1":[URL,PAGE]}
    assert direct_vm.run_validator(leader_result=proposal)
    assert not direct_vm.run_validator(leader_result={**proposal,"score":70})
    direct_vm.clear_mocks()
    direct_vm.mock_web(URL, {"body": PAGE + " Later updated."})
    direct_vm.mock_llm("Later updated", model_reply({"score": 90, "confidence": 88,
                       "reasoning": "Same verdict", "citations": ["S1.1"]}))
    assert not direct_vm.run_validator()


def test_unknown_ref_withholds_verdict(direct_vm, direct_deploy):
    mock_judge(direct_vm, "Paid a million")
    assert deploy(direct_deploy, [URL]).get_result()["verdict"] == "needs_review"


@pytest.mark.parametrize("urls", [[], [URL] * 4, ["https://different.org/"], [URL]])
def test_missing_or_unreadable_sources_withhold_verdict(direct_vm, direct_deploy, urls):
    if urls == [URL]:
        direct_vm.mock_web(URL, {"body": ""})
    result = deploy(direct_deploy, urls).get_result()
    assert result["verdict"] == "needs_review", result


@pytest.mark.parametrize("score, expected", [(48, "reject"), (69, "reject"), (70, "approve")])
def test_pass_fail_policy_has_no_middle_band(direct_vm, direct_deploy, score, expected):
    direct_vm.mock_llm("pass/fail milestone", model_reply({
        "score": score, "confidence": 97, "reasoning": "The jury compared the evidence with the terms."
    }))
    contract = direct_deploy("contracts/acp_evaluator.py", "Verify a payout", "Evidence", "Prove payment",
                             json.dumps({"decision_policy": "pass-fail"}))
    assert contract.get_result()["verdict"] == expected
    assert direct_vm.run_validator()


@pytest.mark.parametrize("scenario, expected, success", [
    ("missing", "reject", True), ("overflow", "reject", True), ("unreadable", "error", False),
    ("unverified-quote", "error", False), ("inconclusive", "reject", True)
])
def test_web_pass_fail_separates_missing_proof_from_evaluator_failure(direct_vm, direct_deploy, scenario, expected, success):
    urls = [] if scenario == "missing" else [URL] * 4 if scenario == "overflow" else [URL]
    if scenario == "unreadable":
        direct_vm.mock_web(URL, {"body": ""})
    elif scenario in ("inconclusive", "unverified-quote"):
        direct_vm.mock_web(URL, {"body": "Escrow funded."})
        direct_vm.mock_llm("Escrow funded", model_reply({
            "score": 48, "confidence": 97, "reasoning": "Escrow funding does not prove a payout.",
            "requirements": [{"condition":"Payment receipt", "status":"unproven"}],
            "citations": ["S1.1" if scenario == "inconclusive" else "S1.99"]
        }))
    contract = direct_deploy("contracts/acp_evaluator.py", "Check the payout", URL, "Prove payment",
        json.dumps({"decision_policy": "pass-fail", "web": {"domains": ["records.genlayer.com"], "urls": urls}}))
    result = contract.get_result()
    assert (result["verdict"], result["success"]) == (expected, success), result
    assert direct_vm.run_validator()

def test_credit_with_three_sources_and_independent_citations(direct_vm, direct_deploy):
    urls = [URL + suffix for suffix in ("/pr", "/status", "/index")]
    pages = ["PR #14 by AndreyJackKali, worker wallet 0x1234, merged.",
             "Mirror. See the same credit index.",
             "Unrelated entry. " * 650 + "AndreyJackKali proof credit final for PR #14."]
    for url, page in zip(urls, pages):
        direct_vm.mock_web(url, {"body": page})
    reply = {"requirements":[{"condition":"Merged and formally credited","status":"met"}], "score": 92, "confidence": 95, "reasoning": "Merged work and final credit are attributed to the same author."}
    # Require the late ledger passage to have reached the judge, even though the middle page is redundant.
    direct_vm.mock_llm("AndreyJackKali proof credit final", model_reply({**reply, "citations": ["S1.1","S3.41"]}))
    contract = direct_deploy("contracts/acp_evaluator.py", "Verify proof credit for AndreyJackKali",
        "PR #14, wallet 0x1234", "Prove final credit and merge. Payment proof is unnecessary.",
        json.dumps({"decision_policy":"pass-fail", "web":{"domains":["records.genlayer.com"], "urls":urls}}))
    result = contract.get_result()
    assert result["verdict"] == "approve", result
    assert "worker wallet 0x1234" in result["reasoning"]
    assert "AndreyJackKali proof credit final" in result["reasoning"]
    assert len(contract.get_web_evidence()) == 3
    assert direct_vm.run_validator()


def test_repairs_refs_without_changing_score_or_recapturing_page(direct_vm, direct_deploy):
    direct_vm.mock_web(URL, {"body":PAGE})
    direct_vm.mock_llm("You are evaluating", model_reply({"score":69, "confidence":90,
        "requirements":[{"condition":"Verified proof","status":"unproven"}],
        "reasoning":"Only partial proof.", "citations":["S1.99"]}))
    direct_vm.mock_llm("Select passage IDs for the fixed judgment", model_reply({
        "score":100, "reasoning":"New judgment", "citations":["S1.1"]}))
    contract = direct_deploy("contracts/acp_evaluator.py", "Check public proof", URL, "Require all conditions",
        json.dumps({"decision_policy":"pass-fail", "web":{"domains":["records.genlayer.com"],"urls":[URL]}}))
    result = contract.get_result()
    assert (result["verdict"], result["score"]) == ("reject",69), result
    assert PAGE in result["reasoning"] and "New judgment" not in result["reasoning"]
    assert direct_vm.run_validator()


def test_unavailable_context_does_not_count_as_worker_failure(direct_vm, direct_deploy):
    direct_vm.mock_web(URL, {"body":"Sign in to see this page."})
    direct_vm.mock_llm("You are evaluating", model_reply({"score":0,"confidence":50,
        "reasoning":"Content unavailable.","citations":["S1.1"],"missing_context":True}))
    contract = direct_deploy("contracts/acp_evaluator.py", "Verify payment", URL, "Require a receipt",
        json.dumps({"decision_policy":"pass-fail", "web":{"domains":["records.genlayer.com"],"urls":[URL]}}))
    assert contract.get_result()["verdict"] == "error"
    assert direct_vm.run_validator()

def test_a_missing_mandatory_condition_cannot_receive_a_passing_web_score(direct_vm, direct_deploy):
    direct_vm.mock_web(URL, {"body":PAGE})
    direct_vm.mock_llm("You are evaluating", model_reply({"score":91, "confidence":95,
        "reasoning":"Receipt verified. Account age is self-reported.", "citations":["S1.1"],
        "requirements":[{"condition":"dated receipt","status":"met"},{"condition":"verified account age","status":"unproven"}]}))
    contract = direct_deploy("contracts/acp_evaluator.py", "Prove account age and payment", URL, "Both required",
        json.dumps({"decision_policy":"pass-fail", "web":{"domains":["records.genlayer.com"],"urls":[URL]}}))
    result = contract.get_result()
    assert result["verdict"] == "reject" and result["score"] < 70
    assert "verified account age" in result["reasoning"]
    assert direct_vm.run_validator()


@pytest.mark.parametrize("event_at, expected_offset, score, verdict", [
    ("2026-12-05T05:09:36Z", "5h 14m 46s after posting", 95, "approve"),
    ("2026-12-06T00:09:36Z", "24h 14m 46s after posting", 35, "reject"),
    ("2026-12-04T22:54:50Z", "1h 0m 0s before posting", 35, "reject"),
])
def test_midnight_and_deadline_offsets(direct_vm, direct_deploy, event_at, expected_offset, score, verdict):
    direct_vm.mock_web(URL, {"body":"Merged at " + event_at})
    direct_vm.mock_llm(expected_offset, model_reply({"score":score,"confidence":96,"reasoning":expected_offset,
        "requirements":[{"condition":"merge within 24 hours","status":"met" if verdict == "approve" else "contradicted"}],
        "citations":["S1.1"]}))
    contract = direct_deploy("contracts/acp_evaluator.py", "Prove a merge within 24 hours after posting.", URL, "Check timing.",
        json.dumps({"decision_policy":"pass-fail", "worker":"0x1234", "taskPostedAtUTC":"2026-12-04T23:54:50.000Z",
                    "web":{"domains":["records.genlayer.com"],"urls":[URL]}}))
    assert contract.get_result()["verdict"] == verdict, contract.get_result()
    assert direct_vm.run_validator()


@pytest.mark.parametrize("policy,score,confidence,semantic_check,expected", [
    ("fixed-web-claim/v1",85,94,True,True),   # Leader 85, judge 99, same documented outcome.
    ("fixed-web-claim/v1",85,94,False,False), # Unsupported reasoning or an explicit grade violated.
    ("fixed-web-claim/v1",85,94,"true",False),
    ("fixed-web-claim/v1",69,94,True,False),  # Score contradicts the proposed approval.
    ("fixed-web-claim/v1",85,50,True,False),  # Confidence materially different.
    (None,85,94,True,False),                  # Ranked or older jobs still compare scores.
    (None,89,94,False,True),
])
def test_comparison_respects_fixed_and_ranked_economics(direct_vm, direct_deploy, policy, score, confidence, semantic_check, expected):
    direct_vm.mock_web(URL, {"body":PAGE})
    direct_vm.mock_llm("You are evaluating", model_reply({"score":99,"confidence":94,"reasoning":"Receipt establishes payment.",
        "requirements":[{"condition":"Dated receipt","status":"met"}], "citations":["S1.1"]}))
    direct_vm.mock_llm("Verify the proposed fixed-price ruling", model_reply({"equivalent":semantic_check}))
    meta = {"decision_policy":"pass-fail","web":{"domains":["records.genlayer.com"],"urls":[URL]}}
    if policy:
        meta["comparison_policy"] = policy
    c = direct_deploy("contracts/acp_evaluator.py","Check payment",URL,"Verify dated receipt.",json.dumps(meta))
    proposed = {"verdict":"approve","score":score,"confidence":confidence,"reasoning":"Payment confirmed on 21 November.",
                "citations":{"S1.1":[URL,PAGE]},"hashes":c.get_web_evidence()}
    assert direct_vm.run_validator(leader_result=proposed) == expected
    assert not direct_vm.run_validator(leader_result={**proposed, "verdict":"reject", "score":20})
    assert not direct_vm.run_validator(leader_result={**proposed, "citations":{"S1.1":[URL,"invented"]}})
