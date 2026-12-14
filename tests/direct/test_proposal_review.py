import json

import pytest

from .conftest import model_reply

URL = "https://records.genlayer.com/receipt"
PASSAGE = "The institution transferred 27 units on 21 November."
METADATA = {"decision_policy": "pass-fail", "comparison_policy": "proposal-review/v1"}


def deploy(vm, deploy_contract, web=False):
    reply = {"score": 92, "confidence": 80, "reasoning": "The dated receipt supports full credit."}
    metadata = {**METADATA, "ranked_bounty": True}
    if web:
        vm.mock_web(URL, {"body": PASSAGE})
        metadata["web"] = {"domains": ["records.genlayer.com"], "urls": [URL]}
        reply.update(citations=["S1.1"], requirements=[{"condition": "Dated transfer", "status": "met"}])
    vm.mock_llm("You are evaluating", model_reply(reply))
    return deploy_contract("contracts/acp_evaluator.py", "Prove the dated transfer.", URL if web else PASSAGE,
                           "A documented successful payment earns 80–100 points.", json.dumps(metadata))


@pytest.mark.parametrize("web", [False, True])
def test_review_does_not_run_an_independent_grade(direct_vm, direct_deploy, web):
    contract = deploy(direct_vm, direct_deploy, web)
    assert contract.get_result()["verdict"] == "approve"
    direct_vm.clear_mocks()
    # Validators receive only a yes/no review mock. Calling the leader grader here fails.
    direct_vm.mock_llm("Review the leader's proposed ruling", model_reply({"fair": True}))
    proposal = {"score": 81, "confidence": 22, "reasoning": "The evidence records a dated payment.", "verdict": "approve"}
    if web:
        direct_vm.mock_web(URL, {"body": "Updated banner. " + PASSAGE})
        proposal.update(citations={"S1.1": [URL, PASSAGE]}, hashes=contract.get_web_evidence())
    assert direct_vm.run_validator(leader_result=proposal)
    for invalid in [{"score": True}, {"score": 69}, {"confidence": 101}, {"reasoning": ""}, {"verdict": "error"}]:
        assert not direct_vm.run_validator(leader_result={**proposal, **invalid})
    if web:
        assert not direct_vm.run_validator(leader_result={**proposal, "hashes": {URL: "incorrect"}})
        assert not direct_vm.run_validator(leader_result={**proposal, "citations": {"S1.1": [URL, "invented receipt"]}})
        direct_vm.clear_mocks()
        direct_vm.mock_web(URL, {"body": "The transaction is still pending."})
        direct_vm.mock_llm("Review the leader", model_reply({"fair": True}))
        assert not direct_vm.run_validator(leader_result=proposal)


@pytest.mark.parametrize("review", [False, "true", 1, None])
def test_unfair_or_malformed_review_votes_against_the_proposal(direct_vm, direct_deploy, review):
    deploy(direct_vm, direct_deploy)
    direct_vm.clear_mocks()
    direct_vm.mock_llm("Review the leader's proposed ruling", model_reply({"fair": review}))
    assert not direct_vm.run_validator()


@pytest.mark.parametrize("urls, expected", [([], "reject"), ([URL], "error")])
def test_verifiable_missing_link_and_retryable_source_outage(direct_vm, direct_deploy, urls, expected):
    direct_vm.mock_web(URL, {"body": ""})
    contract = direct_deploy("contracts/acp_evaluator.py", "Verify a receipt", URL, "A public receipt is required.",
                             json.dumps({**METADATA, "web": {"domains": ["records.genlayer.com"], "urls": urls}}))
    assert contract.get_result()["verdict"] == expected
    assert direct_vm.run_validator() == (expected == "reject")


@pytest.mark.parametrize("status,expected", [("met", "approve"), ("unproven", "reject"), (None, "error")])
def test_web_bounty_retry_requires_a_complete_assessment(direct_vm, direct_deploy, status, expected):
    direct_vm.mock_web(URL, {"body": PASSAGE})
    # A reply containing only the fields in the old retry reminder has no mandatory findings.
    incomplete = {"score": 92, "confidence": 80, "reasoning": "A transfer was recorded.", "citations": ["S1.1"]}
    direct_vm.mock_llm(r"apply the failure band\.\s*$|reasoning and passage IDs\.$", model_reply(incomplete))
    retry = dict(incomplete, missing_context=False)
    if status:
        retry["requirements"] = [{"condition": "Dated transfer", "status": status}]
    direct_vm.mock_llm(r"Retry format:.*score.*confidence.*reasoning.*missing_context.*citations.*requirements.*condition.*status",
                       model_reply(retry))
    meta = {**METADATA, "ranked_bounty": True, "web": {"domains": ["records.genlayer.com"], "urls": [URL]}}
    contract = direct_deploy("contracts/acp_evaluator.py", "Prove the dated transfer.", URL,
                             "A documented successful payment earns 80–100 points.", json.dumps(meta))
    result = contract.get_result()
    assert result["verdict"] == expected, result
    if status:
        assert result["score"] == (92 if status == "met" else 69)
        assert PASSAGE in result["reasoning"]
    else:
        assert "invalid assessment twice" in result["reasoning"]
        assert not direct_vm.run_validator()
