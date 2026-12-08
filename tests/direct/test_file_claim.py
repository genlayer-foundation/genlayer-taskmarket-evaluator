import json

from .conftest import model_reply
from .test_scorecard import META, RUBRIC, finding


PROGRAM = "contracts/taskmarket_file_claim.py"
BRIEF = ("List two programs.\nAcceptance criteria:\n1. Both programs are open today.\n"
         "2. Give the official URLs.\n3. Write the report in Chinese.")
FILE = "| 甲 | https://a.example/ |\n| 乙 | https://b.example/ |"
ASSESSABLE = "document"


def deploy_case(vm, deploy, first, brief=BRIEF, last=None, first_row=None):
    checks = {"A1": first, "A2": ASSESSABLE, "A3": ASSESSABLE}
    vm.mock_llm(r"(?s)^Classify the buyer(?:(?!submitted_file_passages|https://a\.example/).)*$", model_reply(checks))
    rows = [first_row or finding("A1"), finding("A2"), last or finding("A3")]
    vm.mock_llm("Judge the submitted work", model_reply(dict(requirements=rows,
        grade="incomplete" if last or first_row else "complete", reasoning="The submitted table establishes every condition.", confidence=95)))
    meta = {**META, "comparison_policy":"proposal-review/v4"}
    return deploy(PROGRAM, brief, json.dumps([{"text":FILE}]), RUBRIC, json.dumps(meta)).get_result()


def test_unsupported_perfect_proposal_cannot_certify_live_status(direct_vm, direct_deploy):
    result = deploy_case(direct_vm, direct_deploy, "outside")
    assert (result["success"], result["verdict"]) == (False, "error")
    assert "Both programs are open today." in result["reasoning"]
    direct_vm.clear_mocks()
    direct_vm.mock_llm(r'(?s)^Review one unresolved payment condition(?:(?!"availability"|"scorecard").)*$', model_reply({"fair":"FAIR."}))
    assert direct_vm.run_validator()
    direct_vm.clear_mocks()
    direct_vm.mock_llm("Review one unresolved payment condition", model_reply({"fair":"UNFAIR."}))
    assert not direct_vm.run_validator()
    original = {"verdict":"approve", "score":100, "confidence":95, "reasoning":"All conditions are satisfied.",
                "scorecard":{"grade":"complete","requirements":[finding("A1"), finding("A2"), finding("A3")]}}
    assert not direct_vm.run_validator(leader_result=original)
    original["availability"] = {"A1":"outside","A2":ASSESSABLE,"A3":ASSESSABLE}
    assert not direct_vm.run_validator(leader_result=original)


def test_required_missing_proof_is_a_scored_rejection(direct_vm, direct_deploy):
    brief = BRIEF.replace("Both programs are open today.", "Attach dated enrollment receipts for both programs.")
    result = deploy_case(direct_vm, direct_deploy, "proof", brief, first_row=finding("A1", "unproven", None, True))
    assert (result["success"], result["verdict"], result["score"]) == (True,"reject",46)
    direct_vm.clear_mocks()
    direct_vm.mock_llm("Review the leader", model_reply({"fair":True}))
    assert direct_vm.run_validator()


def test_a_documented_defect_can_decide_even_when_a_different_fact_is_unavailable(direct_vm, direct_deploy):
    result = deploy_case(direct_vm, direct_deploy, "outside",
                         last=finding("A3","contradicted"))
    assert (result["success"], result["verdict"], result["score"]) == (True,"reject",23)
    direct_vm.clear_mocks()
    direct_vm.mock_llm("Review the leader", model_reply({"fair":True}))
    assert direct_vm.run_validator()


def test_providing_references_without_a_live_status_requirement_can_pass(direct_vm, direct_deploy):
    result = deploy_case(direct_vm, direct_deploy, ASSESSABLE,
                         BRIEF.replace("Both programs are open today.", "List two distinct programs."))
    assert (result["success"], result["verdict"], result["score"]) == (True,"approve",100)
    direct_vm.clear_mocks()
    direct_vm.mock_llm("Review the leader", model_reply({"fair":True}))
    assert direct_vm.run_validator()
