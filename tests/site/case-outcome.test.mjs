import { describe, it, expect, vi } from "vitest";
import { caseOutcome, deliveryNote, displayCase, juryLabels, juryStage, missedSubmissionText } from "../../site/assets/jury.mjs";
import { renderSettlement } from "../../site/assets/settlement.mjs";

const milestone = verdict => ({ status:"Finalized", result:{verdict} });
const mixed = [milestone("approve"), milestone("reject")];

describe("case and explorer verdicts", () => {
  it("distinguishes a file hold from a jury result, generic review or settlement", () => {
    for (const status of ["Invalid UTF-8 submission","Submission exceeds 48 KiB","Unsupported submission format"]) {
      const claim={phase:"review",milestones:[{status}]};
      expect(juryStage("review",claim.milestones)).toBe("no_verdict");
      expect(deliveryNote(claim)).toContain("No jury");
      expect(deliveryNote({...claim,settlement:{}})).toBeUndefined();
      expect(deliveryNote({...claim,bounty:{}})).toBeUndefined();
      expect(juryStage("review",[{status,tx:"issued"}])).toBe("paused");
      expect(juryStage("review",[{status,originalJury:"prior"}])).toBe("paused");
    }
    expect(juryStage("review",[{status:"No submission evaluated"}])).toBe("paused");
  });
  it("explains an exhausted replacement on claims and bounties without suggesting a payment or another jury", () => {
    const closed={status:"Finalized",tx:"replacement",originalJury:"prior",rounds:[{result:2}]};
    const claim={phase:"review",milestones:[closed]};
    expect(juryStage("review",claim.milestones)).toBe("no_verdict");
    expect(deliveryNote(claim)).toContain("Both juries");
    expect(deliveryNote(claim)).not.toMatch(/paid|refund|rejected/i);
    const entries=[{status:"Ineligible entry",entryIssue:"Size"},...mixed,{...closed,rounds:[{result:5}]}];
    expect(juryStage("review",entries)).toBe("no_verdict");
    expect(deliveryNote({...claim,bounty:{},milestones:entries})).toContain("missing score");
    for (const change of [{tx:undefined},{tx:"prior"},{originalJury:undefined},{refreshPending:true},{juryStale:true},{rounds:[]},{result:{verdict:"reject"}}]) {
      expect(juryStage("review",[{...closed,...change}])).toBe("paused");
    }
    expect(juryStage("evaluating",[closed])).toBe("finalizing");
    expect(juryStage("window_closed",[closed])).toBe("window_closed");
    expect(juryStage("review",[closed,{status:"Committing"}])).toBe("paused");
    expect(deliveryNote({...claim,milestones:[closed,{status:"Committing"}]})).toBeUndefined();
    for (const override of [{settlement:{}},{marketAppeal:{}},{nativeDispute:{}},{bounty:{winner:"known"}},{evaluatorVerdict:"reject"}]) {
      expect(deliveryNote({...claim,...override})).toBeUndefined();
    }
  });
  it("distinguishes a pending verdict delivery from an incomplete ranking", () => {
    const pending = {phase:"verdict_processing",evaluatorVerdict:"approve",milestones:mixed};
    expect(caseOutcome(pending)).toBe("approve");
    expect(deliveryNote(pending)).toContain("Payment is unconfirmed");
    for (const change of [{settlement:{}},{marketAppeal:{}},{phase:"settled"},{phase:"unknown"},{phase:"toString"}])
      expect(deliveryNote({...pending,...change})).toBeUndefined();
    const entry = {tx:"replacement",originalJury:"previous",status:"Finalized",rounds:[{result:2}]};
    const held = {phase:"review",bounty:{},milestones:[entry,...mixed]};
    expect(deliveryNote(held)).toContain("missing score");
    expect(deliveryNote({...held,phase:"window_closed"})).toBeUndefined();
    for (const change of [{juryStale:true},{refreshPending:true},{result:{verdict:"reject"}},{originalJury:undefined}])
      expect(deliveryNote({...held,milestones:[{...entry,...change}]})).toBeUndefined();
  });
  it("shows a held bounty past its deadline without inferring any escrow outcome", () => {
    const deadline = Date.parse("2026-12-11T13:18:28Z");
    const record = {phase:"review", bounty:{deadline}, milestones:mixed};
    const after = new Date(deadline + 1000).toUTCString();
    const closed = displayCase(record, after);
    expect(juryStage(closed.phase, closed.milestones)).toBe("window_closed");
    expect(caseOutcome(closed)).toBeNull();
    expect(closed.settlement).toBeUndefined();
    expect(record.phase).toBe("review");
    for (const date of [null, "unknown", new Date(deadline).toUTCString(), new Date(deadline-1000).toUTCString()])
      expect(displayCase(record, date)).toBe(record);
    for (const change of [{phase:"ready"}, {phase:"evaluating"}, {evaluatorVerdict:"reject"},
      {bounty:{deadline,winner:"worker"}}, {marketAppeal:{}}, {nativeDispute:{}}, {settlement:{}},
      {bounty:undefined}, {bounty:{deadline:deadline/1000}}]) {
      const other = {...record, ...change};
      expect(displayCase(other, after)).toBe(other);
    }
  });
  it("distinguishes a finalized evidence limitation from a failed ruling", () => {
    for (const reasoning of ["Evidence unavailable. The page timed out.", "The agreed files cannot establish: A public credit."]) {
      expect(caseOutcome({milestones:[{status:"Finalized",result:{verdict:"error",reasoning}}]},"error")).toBe("evidence_limited");
    }
    const limited = {...milestone("error"), evidenceLimited:true};
    expect(caseOutcome({milestones:[limited]}, "error")).toBe("evidence_limited");
    expect(caseOutcome({milestones:[limited,milestone("error")]})).toBe("error");
    expect(caseOutcome({milestones:[{...limited,status:"Accepted"}]})).toBeNull();
  });
  it("distinguishes a missed submission from a jury timeout and a confirmed closure", () => {
    const empty = [{status:"No submission received"}];
    expect(juryStage("tracked",empty,20)).toBe("awaiting_buyer");
    expect(juryStage("tracked",empty)).toBe("enrolled");
    expect(juryStage("window_closed",empty,20)).toBe("window_closed");
    expect(juryStage("expired",empty,20)).toBe("expired");
    expect(missedSubmissionText(20)).toContain("Thu, 01 Jan 1970 00:00:20 GMT");
  });
  it("finishes bounty eligibility checks without displaying excluded entries as pending juries", () => {
    const excluded = {status:"Ineligible entry", entryIssue:"Entry contains an unsupported file type."};
    expect(juryStage("evaluating",[excluded])).toBe("finalizing");
    expect(juryStage("evaluating",[excluded,{...milestone("approve"),tx:"ruling"}])).toBe("finalizing");
    expect(caseOutcome({milestones:[excluded],bounty:{}})).toBeNull();
    expect(caseOutcome({milestones:[excluded],bounty:{verdict:"reject"}})).toBe("reject");
  });
  it("shows the recorded partial award for mixed claim milestones, including before settlement", () => {
    expect(juryLabels[caseOutcome({phase:"ready",milestones:mixed,evaluatorVerdict:"partial"})]).toBe("Partial award");
    expect(caseOutcome({milestones:mixed,evaluatorVerdict:"partial"},"finalized")).toBe("partial");
    expect(caseOutcome({milestones:mixed},"partial")).toBe("partial");
    expect(caseOutcome({milestones:mixed})).toBe("finalized");
  });
  it("retains legacy withholding and waits for the recorded winner in a bounty", () => {
    expect(caseOutcome({milestones:[milestone("needs_review")]})).toBe("needs_review");
    expect(caseOutcome({milestones:mixed,bounty:{}})).toBe(null);
    expect(caseOutcome({milestones:mixed,bounty:{verdict:"approve"}})).toBe("approve");
  });
  it("keeps the jury headline after a resolver changes the payout and presents the finished dispute in the past tense", () => {
    const hash = "0x"+"1".repeat(64), wallet = "0x"+"2".repeat(40);
    const record = {phase:"settled",milestones:mixed,evaluatorVerdict:"partial",
      marketAppeal:{evaluatedTx:hash,deadline:4102444800,resolver:wallet},
      nativeDispute:{status:"changed",appealTx:hash,resolutionTx:hash,verdict:"approve",
        appellant:wallet,resolver:wallet,appealedAt:100,resolverDeadline:200,lapseEligibleAt:201,resolutionAt:150}};
    expect(caseOutcome(record)).toBe("partial");
    function element() {
      return {textContent:"",children:[],append(...nodes){this.children.push(...nodes);}};
    }
    const allText = node => [node.textContent,...node.children.map(allText)].join(" ");
    vi.stubGlobal("document",{createElement:element});
    try {
      const root=element();
      renderSettlement(root,record,"https://example.org/tx/","test OUSD");
      const rendered=allText(root);
      expect(rendered).toContain("Resolver changed the award");
      expect(rendered).toContain("Final Taskmarket verdict · approve");
      expect(rendered).not.toMatch(/may appeal|can settle|window ends|Waiting for/);
    } finally { vi.unstubAllGlobals(); }
  });
});
