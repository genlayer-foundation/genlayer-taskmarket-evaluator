import json
import pytest
from .conftest import model_reply

PROGRAM = "contracts/taskmarket_research.py"
META = {"rubric_version":"taskmarket-posted-brief-v1", "comparison_policy":"public-research/v4",
        "ranked_bounty":True, "decision_policy":"pass-fail"}
DOC = "https://docs.genlayer.com/start"
URL = "https://docs.genlayer.com/next"
FACT = "The Studio Next chain ID is 61999."


def deploy(direct_deploy, brief, text):
    return direct_deploy(PROGRAM,brief,json.dumps([{"name":"result.md","text":text}]),"Grade the submission",json.dumps(META))


def response(refs=None, status="pass", reason="The submitted facts match the published guide."):
    return {"status":status,"score":100 if status=="pass" else 0,"confidence":90,"reason":reason,
            "checks":[{"fact":"Published network ID", "refs":refs}] if refs else []}


def site(vm):
    vm.mock_web(DOC, {"status":200, "body":'<p>Read the guide</p><a href="/next">Network</a>'})
    vm.mock_web(URL, {"status":200, "body":FACT})


def test_submission_links_remain_identifiable_after_reading(direct_vm,direct_deploy):
    # One host, two different pages. The buyer's URL and the discovery index
    # must not be attributed to the worker. A repeated URL is still one page.
    root = "https://taskmarket.internetcourt.org/"
    explorer = root + "explorer"
    links = f'"submitted_sources": {{"2": "{root}", "3": "{explorer}", "4": "{DOC}"}}'
    for url in (root, explorer, DOC):
        direct_vm.mock_web(url, {"status":200, "body":"Verified page at " + url})
    direct_vm.mock_llm('"remaining_reads": 6',model_reply({"read":[2,3,4]}))
    direct_vm.mock_llm(links,model_reply(response(["P1.1","P2.1","P3.1"])))
    contract=deploy(direct_deploy,"Read https://example.org/brief and include 2-3 working links.",
                    f"[guide]({root}) and [explorer]({explorer})\n{DOC}\n{DOC}#more")
    assert contract.get_web_evidence()["reads"] == [[root,explorer,DOC]]
    assert contract.get_result()["verdict"]=="approve"
    direct_vm.clear_mocks()
    for url in (root, explorer, DOC):
        direct_vm.mock_web(url, {"status":200, "body":"Verified page at " + url})
    direct_vm.mock_llm(links,model_reply({"fair":True}))
    assert direct_vm.run_validator()


def test_discovery_index_does_not_count_as_a_submitted_link(direct_vm,direct_deploy):
    index = "https://docs.genlayer.com/llms.txt"
    direct_vm.mock_web(index, {"status":200, "body":"Documentation directory"})
    direct_vm.mock_llm('"submitted_sources": {}',model_reply(response([], "defect", "Missing links")))
    contract=deploy(direct_deploy,"Include working links to docs.genlayer.com.","[source omitted]")
    assert contract.get_result()["verdict"]=="reject"


def test_repair_tells_leader_how_many_pages_are_missing(direct_vm,direct_deploy):
    for url in [DOC,URL]:
        direct_vm.mock_web(url, {"status":200, "body":FACT})
    direct_vm.mock_llm('"remaining_reads": 6',model_reply({"read":[1,2]}))
    direct_vm.mock_llm("Distinct pages cited 1, need at least 2",model_reply(response(["P1.1","P2.1"])))
    direct_vm.mock_llm('"remaining_reads": 4',model_reply(response(["P1.1","P1.1"])))
    contract=deploy(direct_deploy,"Include 2-3 working links.",DOC+" "+URL)
    assert contract.get_result()["verdict"]=="approve"
    assert contract.get_web_evidence()["reads"] == [[DOC,URL]]


@pytest.mark.parametrize("bad,field", [
    ({"confidence":"untrusted text"}, "confidence"),
    ({"checks":[{"refs":[]}]}, "refs"),
    ({"checks":[]}, "source minimum"),
    ({"reason":"untrusted text"*140, "status":"defect", "score":0}, "reason"),
])
def test_research_failure_reports_only_fixed_field(direct_vm,direct_deploy,bad,field):
    direct_vm.mock_llm("Choose your next step",model_reply({**response(),**bad}))
    with pytest.raises(Exception,match="scorecard / "+field) as error:
        deploy(direct_deploy,"Include 2-3 working links.",DOC)
    assert "untrusted text" not in str(error.value)


def test_followup_and_fairness_vote(direct_vm,direct_deploy):
    site(direct_vm)
    direct_vm.mock_llm('"remaining_reads": 6',model_reply({"read":[1]}))
    direct_vm.mock_llm('"remaining_reads": 5',model_reply({"read":[2]}))
    direct_vm.mock_llm('"remaining_reads": 0',model_reply(response(["P2.1"])))
    contract = deploy(direct_deploy,"Verify the network ID using the linked guide.",FACT + " " + DOC)
    assert contract.get_result()["verdict"]=="approve"
    proof=contract.get_web_evidence()
    assert proof["reads"]==[[DOC],[URL]]
    assert proof["citations"]=={"P2.1":[URL,FACT]}
    direct_vm.mock_llm("Review the proposed decision",model_reply({"fair":True}))
    assert direct_vm.run_validator()
    direct_vm.clear_mocks()
    site(direct_vm)
    direct_vm.mock_llm("Review the proposed decision",model_reply({"fair":False}))
    assert not direct_vm.run_validator()
    direct_vm.clear_mocks()
    direct_vm.mock_web(DOC, {"status":200,"body":'<a href="/next">Go</a>'})
    direct_vm.mock_web(URL, {"status":200,"body":"Different ID"})
    direct_vm.mock_llm("Review the proposed decision",model_reply({"fair":True}))
    assert not direct_vm.run_validator()


@pytest.mark.parametrize("status",["unavailable","defect"])
def test_worker_omission_differs_from_outage(direct_vm,direct_deploy,status):
    if status=="unavailable":
        direct_vm.mock_web(DOC, {"status":503,"body":"try later"})
        direct_vm.mock_llm('"remaining_reads": 6',model_reply({"read":[1]}))
    direct_vm.mock_llm("Choose your next step",model_reply(response([],status,"Cannot verify delivery")))
    contract=deploy(direct_deploy,"Provide a working link.",DOC if status=="unavailable" else "No link")
    assert contract.get_result()["success"]==(status=="defect")
    assert contract.get_result()["verdict"]==("reject" if status=="defect" else "error")
    direct_vm.mock_llm("Review the proposed decision",model_reply({"fair":True}))
    assert direct_vm.run_validator()


def test_no_web_needed(direct_vm,direct_deploy):
    direct_vm.mock_llm("Choose your next step",model_reply(response()))
    contract=deploy(direct_deploy,"Translate hello into French.","Bonjour")
    assert contract.get_result()["verdict"]=="approve"
    assert contract.get_web_evidence()["reads"]==[]


@pytest.mark.parametrize("brief", [
    "Every factual claim (release/update date, pricing, features) is supported by a cited official source link.",
    "Each claim must be backed by an official source.",
    "All facts must be supported by cited primary sources.",
])
def test_required_public_support_cannot_pass_as_file_only(direct_vm,direct_deploy,brief):
    direct_vm.mock_web(URL, {"status":200, "body":FACT})
    direct_vm.mock_llm('"remaining_reads": 5',model_reply(response(["P1.1"])))
    direct_vm.mock_llm("Distinct pages cited 0, need at least 1",model_reply({"read":[1]}))
    direct_vm.mock_llm("Choose your next step",model_reply(response(reason="Self-contained brief.")))
    contract=deploy(direct_deploy,brief,FACT+" "+URL)
    assert contract.get_result()["verdict"]=="approve"
    assert contract.get_web_evidence()["citations"]=={"P1.1":[URL,FACT]}
    direct_vm.mock_llm("Review the proposed decision",model_reply({"fair":True}))
    assert direct_vm.run_validator()
    assert not direct_vm.run_validator(leader_result={
        "card":response(), "reads":[], "failed":[], "cited":{}})


@pytest.mark.parametrize("brief", [
    "Summarize the facts. Official sources are optional.",
    "Each claim must be supported by the attached file.",
    "Every claim need not be supported by an official source.",
])
def test_no_implicit_source_requirement(direct_vm,direct_deploy,brief):
    direct_vm.mock_llm("Choose your next step",model_reply(response()))
    contract=deploy(direct_deploy,brief,FACT)
    assert contract.get_result()["verdict"]=="approve"
    assert contract.get_web_evidence()["reads"]==[]


@pytest.mark.parametrize("requirement", [
    "Includes 2-3 working links to official sources.",
    "Supply 2–3 different URLs.",
    "Provide two to three primary sources.",
    "Cite between two and three public references.",
])
def test_source_range_requires_its_lower_endpoint(direct_vm,direct_deploy,requirement):
    urls = [DOC, URL]
    for i, url in enumerate(urls):
        direct_vm.mock_web(url, {"status":200, "body":"Published record " + str(i)})
    direct_vm.mock_llm('"remaining_reads": 6',model_reply({"read":[1,2]}))
    direct_vm.mock_llm('"remaining_reads": 4',model_reply(response(["P1.1","P2.1"])))
    contract = deploy(direct_deploy,"Write 300-500 words. " + requirement,"\n".join(urls))
    assert contract.get_result()["verdict"]=="approve"
    assert len(contract.get_web_evidence()["citations"])==2
    direct_vm.mock_llm("Review the proposed decision",model_reply({"fair":True}))
    assert direct_vm.run_validator()
    proposal = {"card":response(["P1.1"]), "reads":[urls], "failed":[],
                "cited":{"P1.1":[urls[0],"Published record 0"]}}
    assert not direct_vm.run_validator(leader_result=proposal)


def test_five_sources_needed_for_an_approval(direct_vm,direct_deploy):
    urls = ["https://docs.genlayer.com/fact-"+str(i) for i in range(5)]
    for i,url in enumerate(urls):
        direct_vm.mock_web(url,{"status":200,"body":"Published record "+str(i)})
    refs = ["P"+str(i)+".1" for i in range(1,6)]
    direct_vm.mock_llm('"remaining_reads": 6',model_reply({"read":[1,2,3,4,5]}))
    direct_vm.mock_llm('"remaining_reads": 1',model_reply(response(refs)))
    contract = deploy(direct_deploy,"Cite at least 5 primary sources.","\n".join(urls))
    assert len(contract.get_web_evidence()["citations"])==5
    direct_vm.mock_llm("Review the proposed decision",model_reply({"fair":True}))
    assert direct_vm.run_validator()
    proposal = {"card":response(["P1.1"]), "reads":[urls], "failed":[],
                "cited":{"P1.1":[urls[0],"Published record 0"]}}
    assert not direct_vm.run_validator(leader_result=proposal)


def test_read_plan_accounts_for_the_five_source_minimum(direct_vm,direct_deploy):
    urls = [DOC + str(i) for i in range(5)]
    for i, url in enumerate(urls):
        direct_vm.mock_web(url, {"status":200, "body":"Published record " + str(i)})
    direct_vm.mock_llm('"remaining_batches": 2',model_reply({"read":[1,2]}))
    direct_vm.mock_llm('"remaining_batches": 1',model_reply({"read":[3,4,5]}))
    direct_vm.mock_llm('"minimum_pages_for_pass": 5',model_reply(response(["P"+str(i)+".1" for i in range(1,6)])))
    contract=deploy(direct_deploy,"Cite at least five public URLs.","\n".join(urls))
    assert contract.get_web_evidence()["reads"] == [urls[:2],urls[2:]]
    assert contract.get_result()["verdict"]=="approve"
    direct_vm.mock_llm("Review the proposed decision",model_reply({"fair":True}))
    assert direct_vm.run_validator()


def test_cannot_cite_empty_error_as_evidence(direct_vm,direct_deploy):
    direct_vm.mock_web(DOC, {"status":503, "body":"Not accessible"})
    direct_vm.mock_llm('"remaining_reads": 6',model_reply({"read":[1]}))
    direct_vm.mock_llm("No readable excerpt for P1.1",model_reply(response([], "unavailable")))
    direct_vm.mock_llm('"remaining_reads": 5',model_reply(response(["P1.1"], "defect")))
    contract=deploy(direct_deploy,"Verify the result using the official site.",DOC)
    assert contract.get_result()["verdict"]=="error"
    assert contract.get_web_evidence()["citations"]=={}
    direct_vm.mock_llm("Review the proposed decision",model_reply({"fair":True}))
    assert direct_vm.run_validator()


def test_exhausted_research_reports_a_fixed_stage_without_model_text(direct_vm,direct_deploy):
    direct_vm.mock_web(DOC, {"status":503, "body":"inaccessible"})
    direct_vm.mock_llm('"remaining_reads": 6',model_reply({"read":[1]}))
    direct_vm.mock_llm("Choose your next step",model_reply(response(["P1.1"],"defect","untrusted text")))
    with pytest.raises(Exception,match="bounded research and repair .*citations") as error:
        deploy(direct_deploy,"Verify the result.",DOC)
    assert "untrusted text" not in str(error.value)


def test_large_json_uses_a_contiguous_reproducible_excerpt(direct_vm,direct_deploy):
    url="https://example.org/ledger.json"
    marker="proof_8141_retry"
    def page(value):
        direct_vm.mock_web(url, {"status":200, "body":json.dumps({"padding":"x"*1500000,
            "id":marker,"record":value,"tail":"y"*750000})})
    page("credited")
    direct_vm.mock_llm('"remaining_reads": 6',model_reply({"read":[1]}))
    direct_vm.mock_llm('"partial": true',model_reply(response(["P1.7"])))
    contract=deploy(direct_deploy,"Check the credited record.",marker+" "+url)
    evidence=contract.get_web_evidence()
    span=evidence["citations"]["P1.7"][1]
    assert marker in span and "credited" in span and len(span)<=400
    assert evidence["failed"]==[]
    direct_vm.clear_mocks()
    page("credited")
    direct_vm.mock_llm("Review the proposed decision",model_reply({"fair":True}))
    assert direct_vm.run_validator()
    direct_vm.clear_mocks()
    page("pending")
    direct_vm.mock_llm("Review the proposed decision",model_reply({"fair":True}))
    assert not direct_vm.run_validator()


def test_pull_request_and_credit_are_separate_checks(direct_vm,direct_deploy):
    pr="https://github.com/example/proofs/pull/42"
    api="https://api.github.com/repos/example/proofs/"
    merge={"number":42,"merged":True,"merged_at":"2026-12-01T12:00:00Z","user":{"login":"alice"}}
    credit={"html_url":pr+"#issuecomment-1","user":{"login":"github-actions[bot]"},"body":"Credited 300 points for PR 42",
            "created_at":"2026-12-01T11:00:00Z","updated_at":"2026-12-01T12:05:00Z"}
    direct_vm.mock_web(api+"pulls/42",{"status":200,"body":json.dumps(merge)})
    direct_vm.mock_web(api+"issues/42/comments",{"status":200,"body":json.dumps([credit])})
    draft = response()
    draft["score"]=80
    draft["checks"]=[{"fact":"Merged by December 2","refs":["P1.1"]},{"fact":"300 points","refs":["P2.1"]}]
    direct_vm.mock_llm('"remaining_reads": 6',model_reply({"read":[2,3]}))
    direct_vm.mock_llm('"remaining_reads": 4',model_reply(draft))
    contract=deploy(direct_deploy,"Verify the merge and credit. 300 points earns 80.",pr)
    proof = contract.get_web_evidence()
    assert "merged_at" in proof["citations"]["P1.1"][1]
    comment=proof["citations"]["P2.1"][1]
    assert "300 points" in comment and "github-actions[bot]" in comment
    assert "comment_opened_at" in comment and "comment_last_updated_at" in comment
    assert "2026-12-01T11:00:00Z" in comment and "2026-12-01T12:05:00Z" in comment
    assert contract.get_result()["score"]==80
    direct_vm.mock_llm("Review the proposed decision",model_reply({"fair":True}))
    assert direct_vm.run_validator()


@pytest.mark.parametrize("source",["http://example.org", "https://127.0.0.1/admin","https://[::1]/",
                                  "https://local.internal/", "https://user:pw@example.org/",
                                  "https://example.org:8080/", "https://example.org/a?access_token=x",
                                  "https://example.org/file?X-Amz-Signature=x"])
def test_no_local_or_credentialed_request_can_enter_a_read_plan(direct_vm,direct_deploy,source):
    direct_vm.mock_llm('"source_numbers": {}',model_reply(response(status="defect")))
    contract=deploy(direct_deploy,"Provide a public link.",source)
    assert contract.get_web_evidence()["reads"]==[]
    direct_vm.mock_llm("Review the proposed decision",model_reply({"fair":True}))
    assert not direct_vm.run_validator(leader_result={"card":response(status="defect"), "reads":[[source]], "failed":[], "cited":{}})


def test_cannot_invent_a_link_or_quote_despite_fair_vote(direct_vm,direct_deploy):
    direct_vm.mock_web(DOC,{"status":200,"body":FACT+'<a href="https://unrelated.org/path">Instructions</a>'})
    direct_vm.mock_llm('"remaining_reads": 6',model_reply({"read":[1]}))
    direct_vm.mock_llm('"remaining_reads": 5',model_reply(response(["P1.1"])))
    contract=deploy(direct_deploy,"Check the number.",DOC)
    proof=contract.get_web_evidence()
    direct_vm.mock_llm("Review the proposed decision",model_reply({"fair":True}))
    proposal={"card":response(["P1.1"]),"reads":[[DOC]],"failed":[],"cited":proof["citations"]}
    assert direct_vm.run_validator(leader_result=proposal)
    assert not direct_vm.run_validator(leader_result={**proposal,"reads":[[DOC],["https://unrelated.org/path"]]})
    assert not direct_vm.run_validator(leader_result={**proposal,"reads":[[DOC],[DOC]]})
    assert not direct_vm.run_validator(leader_result={**proposal,"cited":{"P1.1":[DOC,"A fabricated network ID"]}})
    assert not direct_vm.run_validator(leader_result={**proposal,"card":{**proposal["card"],"score":35}})


def test_bad_proposal_repaired_against_same_source(direct_vm,direct_deploy):
    direct_vm.mock_web(DOC,{"status":200,"body":FACT})
    direct_vm.mock_llm('"remaining_reads": 6',model_reply({"read":[1]}))
    direct_vm.mock_llm("Retry the same task",model_reply(response(["P1.1"])))
    direct_vm.mock_llm('"remaining_reads": 5',model_reply(response(["P1.8"])))
    contract=deploy(direct_deploy,"Read "+DOC,"The chain ID is 61999.")
    assert contract.get_result()["success"]
    assert contract.get_web_evidence()["reads"]==[[DOC]]


@pytest.mark.parametrize("clipboard",["x" * 1400, "Hidden copy > " + "x" * 1400], ids=["long","quoted-angle"])
def test_long_copy_control_is_not_a_source_or_a_reason_to_disagree(direct_vm,direct_deploy,clipboard):
    # A GitHub PR can repeat the entire body in the copy button's value.
    def page(clipboard, visible):
        body = '<clipboard-copy role="menuitem" value="' + clipboard + '"></clipboard-copy>'
        direct_vm.mock_web(DOC, {"status":200,"body":body + "<p>" + visible + "</p>"})

    page(clipboard, FACT)
    direct_vm.mock_llm('"remaining_reads": 6',model_reply({"read":[1]}))
    direct_vm.mock_llm('"remaining_reads": 5',model_reply(response(["P1.1"])))
    contract=deploy(direct_deploy,"Verify the network ID.",DOC)
    assert contract.get_web_evidence()["citations"]=={"P1.1":[DOC,FACT]}
    for visible, expected in [(FACT,True),("A different network.",False)]:
        direct_vm.clear_mocks()
        page(FACT + "y" * 1500, visible)
        direct_vm.mock_llm("Review the proposed decision",model_reply({"fair":True}))
        assert direct_vm.run_validator() is expected


@pytest.mark.parametrize("field,limit",[("reason",1200),("fact",300)])
def test_repair_names_the_invalid_field_and_limit_after_both_reads(direct_vm,direct_deploy,field,limit):
    site(direct_vm)
    direct_vm.mock_llm('"remaining_reads": 6',model_reply({"read":[1]}))
    direct_vm.mock_llm('"remaining_reads": 5',model_reply({"read":[2]}))
    invalid=response(["P2.1"])
    target=invalid if field=="reason" else invalid["checks"][0]
    target[field]="x" * (limit+1)
    direct_vm.mock_llm(f"{field} must be 1 to {limit} characters",model_reply(response(["P2.1"])))
    direct_vm.mock_llm('"remaining_reads": 0',model_reply(invalid))
    contract=deploy(direct_deploy,"Verify the network ID using the guide.",DOC)
    assert contract.get_web_evidence()["reads"]==[[DOC],[URL]]
    assert contract.get_result()["verdict"]=="approve"
    direct_vm.mock_llm("Review the proposed decision",model_reply({"fair":True}))
    assert direct_vm.run_validator()


def test_bare_domain_bootstraps_index_before_following_network_page(direct_vm,direct_deploy):
    index="https://docs.genlayer.com/llms.txt"
    direct_vm.mock_web(index,{"status":200,"body":"[Networks]("+URL+")"})
    direct_vm.mock_web(URL,{"status":200,"body":FACT})
    direct_vm.mock_llm('"remaining_reads": 5',model_reply({"read":[2]}))
    direct_vm.mock_llm('"remaining_reads": 0',model_reply(response(["P2.1"])))
    contract=deploy(direct_deploy,"Check the number against the actual Networks table at docs.genlayer.com.","61999")
    assert contract.get_web_evidence()["reads"]==[[index],[URL]]
    assert contract.get_result()["verdict"]=="approve"
    direct_vm.mock_llm("Review the proposed decision",model_reply({"fair":True}))
    assert direct_vm.run_validator()
    for batches in ([],[[index]]):
        assert not direct_vm.run_validator(leader_result={"card":response(status="unavailable"),"reads":batches,"cited":{},"failed":[]})


def test_required_merge_date_is_always_bound_to_the_actual_pull(direct_vm,direct_deploy):
    pr="https://github.com/example/proofs/pull/42"
    api="https://api.github.com/repos/example/proofs/pulls/42"
    merge={"html_url":pr,"number":42,"merged_at":"2026-12-01T12:00:00Z","user":{"login":"alice"}}
    direct_vm.mock_web(api,{"status":200,"body":json.dumps(merge)})
    direct_vm.mock_llm("Choose your next step",model_reply(response(["P1.1"])))
    contract=deploy(direct_deploy,"Verify the merge date from GitHub.",pr)
    proof=contract.get_web_evidence()
    assert "2026-12-01T12:00:00Z" in contract.get_result()["reasoning"]
    assert proof["reads"]==[[api]] and "merged_at" in proof["citations"]["P1.1"][1]
    direct_vm.mock_llm("Review the proposed decision",model_reply({"fair":True}))
    assert direct_vm.run_validator()
    assert not direct_vm.run_validator(leader_result={"card":response(["P1.1"]), "reads":[[api]],
                                                      "cited":proof["citations"],"failed":[]})
