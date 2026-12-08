import json

import pytest

from .conftest import model_reply


PROGRAM = "contracts/taskmarket_document_ranking.py"
RULE = "Award exactly 45 points when the invoice is identified but unpaid."
BRIEF = "Deliver a payment report.\n\nAcceptance criteria:\n1. Give the invoice ID.\n2. Show that it was paid.\n\n" + RULE
META = {"rubric_version":"test", "comparison_policy":"document-ranking/v1", "ranked_bounty":True, "decision_policy":"pass-fail"}
TEXT = "Invoice INV-23. Status: awaiting payment. No settlement receipt was issued."


@pytest.mark.parametrize("grade,extra,score,verdict", [
    ("complete",{},100,"approve"), ("minor",{},90,"approve"), ("material",{},80,"approve"), ("minimum",{},70,"approve"),
    ("ineligible",{"criterion":2,"quote":"Status: awaiting payment."},0,"reject"),
    ("access_limited",{"criterion":2},0,"error"), ("posted",{"rule":RULE,"points":45},45,"reject"),
])
def test_review_checks_grade_and_evidence(direct_vm, direct_deploy, grade, extra, score, verdict):
    draft = dict(grade=grade, reason="Checked the invoice against the posted terms.", confidence=91, **extra)
    direct_vm.mock_llm("Evaluate the submission", model_reply(draft))
    brief = BRIEF if grade == "posted" else BRIEF.removesuffix(RULE)
    result = direct_deploy(PROGRAM, brief, json.dumps([{"name":"invoice.txt","text":TEXT}]),
                           "A score of 70 passes.", json.dumps(META)).get_result()
    assert (result["score"], result["verdict"], result["confidence"]) == (score, verdict, 91)
    assert result["success"] == (verdict != "error")
    if grade == "ineligible":
        assert "Show that it was paid." in result["reasoning"] and extra["quote"] in result["reasoning"]
    direct_vm.clear_mocks()
    direct_vm.mock_llm("Review the leader's proposal", model_reply({"fair":True}))
    assert direct_vm.run_validator()
    canonical = dict(draft, score=score, verdict=verdict)
    assert not direct_vm.run_validator(leader_result={**canonical, "score":(score+1)%101})
    if grade == "ineligible":
        assert not direct_vm.run_validator(leader_result={**canonical, "quote":"invented receipt"})
        assert not direct_vm.run_validator(leader_result={**canonical, "criterion":3})
    direct_vm.clear_mocks()
    direct_vm.mock_llm("Review the leader", model_reply({"fair":False}))
    assert not direct_vm.run_validator()


def test_invalid_json_retries_in_plain_text_and_keeps_the_exact_quote(direct_vm, direct_deploy):
    direct_vm.mock_llm(r"generic 0\.\.100 scale\.\n\{", model_reply({}))
    direct_vm.mock_llm("short plain-text lines", json.dumps(
        "GRADE|ineligible\nCONFIDENCE|95\nREASON|The invoice remains unpaid.\nCRITERION|2\nQUOTE|Status: awaiting payment."))
    result = direct_deploy(PROGRAM, BRIEF.removesuffix(RULE), json.dumps([{"name":"invoice.txt","text":TEXT}]),
                           "A score of 70 passes.", json.dumps(META)).get_result()
    assert result["success"] and result["score"] == 0 and result["verdict"] == "reject"
    assert "Status: awaiting payment." in result["reasoning"]
