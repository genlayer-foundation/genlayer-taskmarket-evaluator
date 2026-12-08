import json

import pytest

from .conftest import model_reply


PROGRAM = "contracts/taskmarket_scorecard.py"
META = {"decision_policy": "pass-fail", "comparison_policy": "proposal-review/v2",
        "submittedAtUTC": "2026-12-05T05:15:00Z", "taskPostedAtUTC": "2026-12-05T01:00:00Z"}
RUBRIC = "Score the reference on a scale of zero to 100. At least 70 passes."
FILE = "Checked on 5 December 2026. Registration closes 2026-12-14.\n```json\n{}\n```"
URL = "https://records.genlayer.com/event"


def finding(condition="Deadline", status="met", ref="F1.1", external=False):
    return dict(condition=condition, status=status, refs=[ref] if ref else [], external=external)


def run(vm, deploy, rows, grade="complete", brief="Report the stated deadline.", metadata=None, match="Judge the submitted work", **extra):
    vm.mock_llm(match, model_reply(dict(requirements=rows, grade=grade, reasoning="Applied the posted requirements.",
                                       confidence=85, **extra)))
    return deploy(PROGRAM, brief, json.dumps([{"name":"report.md", "text":FILE}]), RUBRIC, json.dumps(metadata or META))


@pytest.mark.parametrize("grade,expected", [("complete",100), ("minor",90), ("material",80), ("minimum",70)])
def test_shared_grade_anchors_and_case_clock(direct_vm, direct_deploy, grade, expected):
    # One timestamp is the date of delivery and one closing date is nine days later.
    # The checked JSON syntax and signed date differences are actually in the leader input.
    result = run(direct_vm, direct_deploy, [finding(), finding("Valid JSON", ref="checks.json_blocks")], grade,
                 match=r'(?s)"checks.json_blocks": "\[true\]".*"checks.days_from_submission.5 December 2026": "0".*"checks.days_from_submission.2026-12-14": "9"').get_result()
    assert (result["verdict"], result["score"]) == ("approve", expected)
    assert "Registration closes 2026-12-14" in result["reasoning"]
    direct_vm.clear_mocks()
    direct_vm.mock_llm("Review the leader's proposed ruling", model_reply({"fair": True}))
    assert direct_vm.run_validator()
    # A plausible grade with an altered numeric score must still fail validation.
    assert not direct_vm.run_validator(leader_result={"score":expected-1, "confidence":85, "verdict":"approve",
        "reasoning":"Applied the posted requirements.", "scorecard":{"requirements":[finding()], "grade":grade}})


def test_missing_external_proof_caps_the_score_without_inventing_a_worker_rejection(direct_vm, direct_deploy):
    rows = [finding(), finding("Independently confirmed registration", "unproven", None, True)]
    result = run(direct_vm, direct_deploy, rows, "incomplete").get_result()
    assert (result["success"],result["verdict"],result["score"]) == (True,"reject",34)
    direct_vm.clear_mocks()
    direct_vm.mock_llm("Review the leader", model_reply({"fair":True}))
    assert direct_vm.run_validator()
    wrong = {"score":100,"confidence":80,"reasoning":"Claimed verified","verdict":"approve",
             "scorecard":{"grade":"complete","requirements":[finding(external=True)]}}
    assert not direct_vm.run_validator(leader_result=wrong)


def test_leader_calling_self_report_external_proof_produces_a_grounded_rejection(direct_vm, direct_deploy):
    result = run(direct_vm, direct_deploy, [finding(), finding("Independent payout","met","F1.1",True)]).get_result()
    assert (result["success"],result["verdict"],result["score"]) == (True,"reject",34)
    assert "Independent payout: unproven" in result["reasoning"]
    direct_vm.clear_mocks()
    direct_vm.mock_llm("Review the leader", model_reply({"fair": True}))
    assert direct_vm.run_validator()


def test_external_facts_use_actual_cited_evidence_and_buyers_fixed_score(direct_vm, direct_deploy):
    proof = "PR #208 was merged and 300 research points credited to contributor A."
    direct_vm.mock_web(URL, {"body":proof})
    rule = "Award exactly 95 points for a merged and credited contribution."
    meta = {**META, "web":{"domains":["records.genlayer.com"], "urls":[URL]}}
    result = run(direct_vm, direct_deploy, [finding("Merged and credited",ref="S1.1",external=True)],
                 "posted", rule, meta, rule=rule, points=95).get_result()
    assert (result["verdict"],result["score"]) == ("approve",95)
    assert proof in result["reasoning"]
    direct_vm.clear_mocks()
    direct_vm.mock_web(URL, {"body":"Header changed. "+proof})
    direct_vm.mock_llm("Review the leader", model_reply({"fair":True}))
    assert direct_vm.run_validator()
    direct_vm.clear_mocks()
    direct_vm.mock_web(URL, {"body":"PR #208 was opened. Credit pending."})
    direct_vm.mock_llm("Review the leader", model_reply({"fair":True}))
    assert not direct_vm.run_validator()


def test_fabricated_source_reference_cannot_authorize_payment(direct_vm, direct_deploy):
    result = run(direct_vm, direct_deploy, [finding(ref="F9.99")]).get_result()
    assert not result["success"]
    assert result["verdict"] == "error"


def test_submission_time_does_not_verify_an_external_payment(direct_vm, direct_deploy):
    rows = [finding("Dated payout", ref="C.submittedAtUTC", external=True)]
    result = run(direct_vm, direct_deploy, rows).get_result()
    assert (result["verdict"], result["score"]) == ("reject", 0)
    assert "Dated payout: unproven" in result["reasoning"]


def test_buyer_criteria_and_empty_model_reply(direct_vm, direct_deploy):
    brief = "Write a report.\n\nAcceptance criteria:\n1. Include the deadline.\n2. Link a verified payout.\n\nOut of scope: draft reports."
    # Live providers sometimes returned {} even on their JSON retry.
    direct_vm.mock_llm(r"reasoning\.$", model_reply({}))
    card = dict(requirements=[finding("A1"), finding("A2", "unproven", None, True), finding("D")],
                grade="incomplete", confidence=85, reasoning="The file lacks a payout link.")
    direct_vm.mock_llm("short plain-text lines", json.dumps("F|A1|met|file|F1.1\nF|A2|unproven|outside|-\n"
        "F|D|met|file|F1.1\nGRADE|incomplete\nCONFIDENCE|85\nWHY|The file lacks a payout link."))
    result = direct_deploy(PROGRAM, brief, FILE, RUBRIC, json.dumps(META)).get_result()
    assert (result["verdict"], result["score"]) == ("reject", 46)
    assert "Link a verified payout.: unproven" in result["reasoning"]
    direct_vm.clear_mocks()
    direct_vm.mock_llm(r'\{"fair":false\}\.$', model_reply({}))
    direct_vm.mock_llm("single word FAIR or UNFAIR", json.dumps("FAIR"))
    assert direct_vm.run_validator()
    forged = dict(card, requirements=[finding("A1"), finding("D")], grade="complete")
    assert not direct_vm.run_validator(leader_result=dict(score=100, verdict="approve", confidence=85,
        reasoning="Every listed criterion passed", scorecard=forged))


def test_coordination_gap_cannot_silently_change_a_complete_proposal_to_reject(direct_vm, direct_deploy):
    brief = "Earn the award when the report gives the deadline. Email progress updates for coordination."
    rows = [finding("Deadline delivered"), finding("Private progress emails", "unproven", None)]
    direct_vm.mock_llm("grade conflicts with a missing payment condition", json.dumps(
        "F|Deadline delivered|met|file|F1.1\nGRADE|complete\nCONFIDENCE|85\nWHY|The file gives the required deadline."))
    result = run(direct_vm, direct_deploy, rows, brief=brief, match=r"reasoning\.$").get_result()
    assert (result["success"], result["verdict"], result["score"]) == (True, "approve", 100)
    assert "Private progress emails: unproven" not in result["reasoning"]


def test_only_the_selected_milestone_is_scored(direct_vm, direct_deploy):
    brief = "Acceptance criteria:\n1. Deliver the report.\n2. Publish the release."
    result = run(direct_vm, direct_deploy, [finding("Report deadline")], brief=brief,
                 metadata={**META, "milestone_count":2}, match="Only score the selected milestone").get_result()
    assert (result["score"], result["verdict"]) == (100, "approve")
