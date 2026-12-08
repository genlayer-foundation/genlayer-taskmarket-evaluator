import { describe, it, expect, vi } from "vitest";
import { caseOutcome, juryLabels, juryStage, missedSubmissionText } from "../../site/assets/jury.mjs";
import { renderSettlement } from "../../site/assets/settlement.mjs";

const milestone = verdict => ({ status:"Finalized", result:{verdict} });
const mixed = [milestone("approve"), milestone("reject")];

describe("case and explorer verdicts", () => {
  it("distinguishes a finalized evidence limitation from a failed ruling", () => {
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
