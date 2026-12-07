"""Tests for evaluation results — requires LLM mocks."""

import json
import base64
import zlib

from .conftest import model_reply


def _mock_eval(vm, verdict="approve", score=85, confidence=90):
    vm.mock_llm(
        r".*evaluating a provider submission.*",
        model_reply({
            "verdict": verdict,
            "score": score,
            "confidence": confidence,
            "reasoning": f"Mock evaluation: {verdict}"
        }),
    )


def test_approve_verdict(direct_vm, direct_deploy):
    _mock_eval(direct_vm, verdict="approve", score=87, confidence=92)

    contract = direct_deploy(
        "contracts/acp_evaluator.py",
        "spec", "good submission", "rubric", "{}",
    )

    result = contract.get_result()
    assert result["verdict"] == "approve"
    assert result["score"] == 87
    assert result["confidence"] == 92
    assert result["success"] is True


def test_large_submission_round_trips_before_judging(direct_vm, direct_deploy):
    submission = json.dumps([{"name":"audit.md","text":"Evidence café.\n" * 1500}], ensure_ascii=False)
    envelope = "deflate-v1:" + base64.b64encode(zlib.compress(submission.encode())).decode()
    _mock_eval(direct_vm)
    contract = direct_deploy("contracts/acp_evaluator.py", "spec", envelope, "rubric", "{}")
    assert contract.get_input()["submission"] == submission
    assert contract.get_result()["verdict"] == "approve"


def test_reject_verdict(direct_vm, direct_deploy):
    _mock_eval(direct_vm, verdict="reject", score=20, confidence=95)

    contract = direct_deploy(
        "contracts/acp_evaluator.py",
        "spec", "bad submission", "rubric", "{}",
    )

    result = contract.get_result()
    assert result["verdict"] == "reject"
    assert result["score"] == 20
    assert result["success"] is True


def test_needs_review_verdict(direct_vm, direct_deploy):
    _mock_eval(direct_vm, verdict="needs_review", score=55, confidence=60)

    contract = direct_deploy(
        "contracts/acp_evaluator.py",
        "spec", "mediocre submission", "rubric", "{}",
    )

    result = contract.get_result()
    assert result["verdict"] == "needs_review"
    assert result["score"] == 55


def test_metadata_passthrough(direct_vm, direct_deploy):
    _mock_eval(direct_vm)

    metadata = {"rubric_version": "v2", "score_tolerance": 5}
    contract = direct_deploy(
        "contracts/acp_evaluator.py",
        "spec", "sub", "rubric", json.dumps(metadata),
    )

    inp = contract.get_input()
    assert inp["metadata_json"] == json.dumps(metadata)
    assert contract.get_result()["rubric_version"] == "v2"


# NOTE: deploy isolation is tested in integration tests (tests/integration/)
# Direct mode only allows one contract deploy per test due to GenLayer SDK restriction.


def test_out_of_range_result_withholds_verdict(direct_vm, direct_deploy):
    _mock_eval(direct_vm, score=101)
    contract = direct_deploy("contracts/acp_evaluator.py", "spec", "work", "rubric", "{}")
    result = contract.get_result()
    assert result["success"] is False
    assert result["verdict"] == "error"


def test_staged_inputs_validate_all_bytes_and_reject_corruption(monkeypatch, direct_vm):
    import hashlib
    from pathlib import Path
    import pytest
    from gltest.direct.loader import load_contract_class

    # Load through the same SDK as direct deployments, then isolate the EVM read.
    contract = load_contract_class(Path("contracts/acp_evaluator.py"), direct_vm)
    unpack = contract.__init__.__globals__["staged_inputs"]
    args = ["brief", "café" * 10000, "rubric", "{}"]
    raw = json.dumps(args, ensure_ascii=False).encode()
    compressed = zlib.compress(raw)
    chunks = {"first": compressed[:17], "second": compressed[17:]}
    monkeypatch.setitem(unpack.__globals__, "read_input_chunk", chunks.__getitem__)
    descriptor = {"sha256": hashlib.sha256(raw).hexdigest(), "parts": ["first", "second"]}
    assert unpack("bradbury-inputs/v1:" + json.dumps(descriptor)) == args
    descriptor["sha256"] = "0" * 64
    with pytest.raises(ValueError, match="commitment mismatch"):
        unpack("bradbury-inputs/v1:" + json.dumps(descriptor))
    chunks["second"] += b"trailing bytes"
    with pytest.raises(ValueError, match="input size"):
        unpack("bradbury-inputs/v1:" + json.dumps(descriptor))
