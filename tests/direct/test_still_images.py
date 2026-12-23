import base64
import hashlib
import json
import re

import pytest

from .conftest import model_reply

PROGRAM = "contracts/taskmarket_still_images.py"
JPEG = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAAIAAgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAj/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABQj/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCewFIh3//Z"
IMAGE = {"name":"work.png", "text":"", "image":{"source":"png","width":8,"height":8,
         "previewWidth":8, "previewHeight":8, "jpeg":JPEG,
         "sha256":hashlib.sha256(base64.b64decode(JPEG)).hexdigest()}}
META = {"rubric_version":"taskmarket-posted-brief-v1","comparison_policy":"still-images/v2",
        "ranked_bounty":True,"decision_policy":"pass-fail","image_sources":"files"}


def deploy(factory, files, **updates):
    return factory(PROGRAM, "Use a blue background.",json.dumps(files),"Judge the color.",
                   json.dumps({**META,**updates}))


@pytest.mark.parametrize("status,score,verdict", [("pass",98,"approve"),("defect",35,"reject"),
                                                ("unavailable",0,"error")])
def test_review_image_and_caption(direct_vm, direct_deploy, status, score, verdict):
    files = [IMAGE, {"name":"caption.txt","text":"See https://example.org/caption for details."}]
    card = {"status":status,"score":score,"confidence":80,"reason":"The background is blue."}
    # A files-only case must never open the caption URL. Raw JPEG bytes
    # must stay out of the text prompt regardless of the model's vote.
    direct_vm.mock_llm("(?s)^.*" + re.escape(JPEG[:8]) + ".*$",model_reply({}))
    direct_vm.mock_llm("(?s)Assess the attached work.*attached_images.*work.png.*caption.txt",model_reply(card))
    contract = deploy(direct_deploy,files)
    assert contract.get_result()["verdict"] == verdict
    assert contract.get_result()["success"] is (verdict!="error")
    assert contract.get_web_evidence()["reads"] == []
    assert contract.get_web_evidence()["checks"] == []
    assert json.loads(contract.get_input()["submission"]) == files
    direct_vm.mock_llm("(?s)Review the proposed decision.*attached_images.*work.png",model_reply({"fair":True}))
    assert direct_vm.run_validator()
    direct_vm.clear_mocks()
    direct_vm.mock_llm("Review the proposed decision",model_reply({"fair":False}))
    assert not direct_vm.run_validator()


def test_factual_brief_with_image_still_needs_public_support(direct_vm, direct_deploy):
    brief="Every factual claim (release/update date, pricing, features) is supported by a cited official source link."
    source="https://example.org/plan"
    files=[IMAGE, {"name":"brief.txt","text":"The plan is free. "+source}]
    direct_vm.mock_web(source, {"status":200, "body":"The plan is free."})
    card={"status":"pass","score":100,"confidence":95,"reason":"Price matches the official site."}
    direct_vm.mock_llm('"remaining_reads": 5',model_reply({
        **card,"checks":[{"fact":"The plan is free.","refs":["P1.1"]}]}))
    direct_vm.mock_llm('"minimum_pages_for_pass": 1',model_reply({"read":[1]}))
    direct_vm.mock_llm("Choose your next step",model_reply(card))
    contract=direct_deploy(PROGRAM,brief,json.dumps(files),"Grade the submission",
                           json.dumps({**META,"image_sources":"automatic"}))
    assert contract.get_result()["verdict"]=="approve"
    assert contract.get_web_evidence()["reads"]==[[source]]
    direct_vm.mock_llm("Review the proposed decision",model_reply({"fair":True}))
    assert direct_vm.run_validator()


def test_visual_with_restricted_public_reference(direct_vm, direct_deploy):
    source = "https://example.org/brand"
    page = {"status":200, "body":'<p>The brand uses blue.</p><a href="/news">More</a>'}
    direct_vm.mock_web(source, page)
    direct_vm.mock_llm('(?s)attached_images.*"remaining_reads": 6',model_reply({"read":[1]}))
    direct_vm.mock_llm('(?s)attached_images.*"remaining_reads": 5.*"source_numbers": {}',
        model_reply({"status":"pass","score":100,"confidence":95,"reason":"The blue matches.",
                     "checks":[{"fact":"The brand uses blue.","refs":["P1.1"]}]}))
    contract = deploy(direct_deploy,[IMAGE, {"name":"brief.txt","text":"https://other.example.com/"}],
                      image_sources="listed",web={"urls":[source],"domains":["example.org"]})
    assert contract.get_result()["verdict"] == "approve"
    assert contract.get_web_evidence()["reads"] == [[source]]
    direct_vm.clear_mocks()
    direct_vm.mock_web(source, page)
    direct_vm.mock_llm("(?s)Review the proposed decision.*attached_images.*The brand uses blue",model_reply({"fair":True}))
    assert direct_vm.run_validator()


@pytest.mark.parametrize("files", [
    [], [IMAGE]*3, [{**IMAGE,"image":{**IMAGE["image"],"sha256":"0"*64}}],
    [{**IMAGE,"image":{**IMAGE["image"],"source":"gif"}}],
])
def test_no_text_fallback_for_missing_or_changed_pixels(direct_vm,direct_deploy,files):
    with direct_vm.expect_revert("Invalid image"):
        deploy(direct_deploy,files)
