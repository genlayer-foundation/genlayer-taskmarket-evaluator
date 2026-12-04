import {describe, expect, it} from "vitest";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Assignments} from "./assignments.js";
import {fixtureAddress} from "./demo.js";
import {type PostingSettings} from "./eligibility.js";
import {previewPosting} from "./eligibilityPreview.js";
import {claimMode, digest} from "./model.js";
import {Journal} from "./store.js";
import type {MarketState} from "./tempo.js";
import type {taskDetail} from "./evidence.js";

const settings:PostingSettings = {mode:"claim", publicEvidence:true, workerStake:false, evaluatorStake:false, hasFees:false, transformingHook:false, selfAssigned:false};
describe("buyer eligibility preview", () => {
  it.each([
    [{mode:"auction"}, "mode"], [{publicEvidence:false}, "visibility"], [{evaluatorStake:true}, "stake"], [{mode:"bounty",workerStake:true}, "stake"],
    [{hasFees:true}, "fees"], [{transformingHook:true}, "hook"], [{selfAssigned:true}, "requester"],
  ] as const)("explains rejected posting settings %o", (change,code)=>{
    expect(previewPosting({...settings,...change},"Check the public receipt.","1")).toEqual({eligible:false, code});
  });
  it.each([
    ["", "1", "brief"], ["Produce a receipt", "0.1234567", "reward"],
    ["Web evidence: localhost","1","web"], ["Milestone: 1 OUSD | Verify the payout.","2","total"],
    ["Milestone: 0 OUSD | Report.","1","milestones"],
    ['{"version":"genlayer-taskmarket/v1"}',"1","agreement"],
  ])("returns a fixed reason for unsupported terms", (brief, amount, code) => {
    expect(previewPosting(settings,brief,amount)).toEqual({eligible:false,code});
  });
  it("accepts a worker-funded stake on a claim",()=>{
    expect(previewPosting({...settings,workerStake:true},"Check the public receipt.","1").eligible).toBe(true);
  });
  it("previews exactly the awards used by the evaluator",()=>{
    const brief="Milestone: 0.75 OUSD | Verify payout.\nMilestone: 0.25 OUSD | Explain discrepancies.";
    expect(previewPosting(settings,brief,"1")).toMatchObject({eligible:true,milestones:[
      {awardUnits:"750000",rubric:"Verify payout."},{awardUnits:"250000",rubric:"Explain discrepancies."}]});
    expect(previewPosting({...settings,mode:"bounty"},brief,"1")).toEqual({eligible:false,code:"milestones"});
    expect(previewPosting({...settings,mode:"bounty"},"Find the receipt.","1")).toMatchObject({eligible:true,milestones:[{id:"prize"}]});
  });
});

describe("public assignment notices",()=>{
  it("rechecks this wallet’s previously held assignments once, without publishing any notice",()=>{
    const dir = mkdtempSync(join(tmpdir(),"ic-project-migration-"));
    const db = new Journal(join(dir,"journal"));
    const wallet=fixtureAddress("1"), other=fixtureAddress("2");
    const old = "Only direct tasks with public briefs and public submissions can be published";
    try {
      db.db.exec("CREATE TABLE assignment_queue (wallet TEXT, task TEXT, retry_at INTEGER, reason TEXT, PRIMARY KEY(wallet, task))");
      const insert = db.db.prepare("INSERT INTO assignment_queue VALUES(?,?,?,?)");
      insert.run(wallet,"a",1000,old);
      insert.run(wallet,"b",2000,"Awaiting an index record");
      insert.run(other,"c",3000,old);
      new Assignments(db,wallet);
      const times=()=>db.db.prepare("SELECT retry_at FROM assignment_queue ORDER BY task").all().map(row=>row.retry_at);
      expect(times()).toEqual([0,0,3000]);
      db.db.prepare("UPDATE assignment_queue SET retry_at=9000 WHERE task='a'").run();
      new Assignments(db,wallet);
      expect(times()).toEqual([9000,0,3000]);
      expect(db.db.prepare("SELECT task FROM assignment_public_issues").all()).toEqual([]);
    } finally {db.close();rmSync(dir,{recursive:true,force:true});}
  });
  it("exports only verified public reason codes, rechecks and removes notices on changed visibility, failed lookup or enrollment",async()=>{
    const dir = mkdtempSync(join(tmpdir(),"ic-eligibility-"));
    const db = new Journal(join(dir,"journal"));
    const evaluator=fixtureAddress("1"), buyer=fixtureAddress("2");
    const cases = ["fees","fixed","offline","password","private","submissions","unlisted","unknown-submissions","uncertain","mismatch","project","other-mode"] as const;
    const ids = Object.fromEntries(cases.map(k=>[k,digest(k)]));
    const labels = new Map(Object.entries(ids).map(([label,id])=>[id,label]));
    let now = 0;
    const io = {
      now:()=>now,finalizedHeight:async()=>1n,assignedTasks:async()=>Object.values(ids),
      state:async(id:ReturnType<typeof digest>)=>({task:{id,requester:buyer,mode:id===ids["other-mode"]?digest("TMP.mode.contest").slice(0,10):claimMode,
        status:0,reward:1000000n,feeBps:now && id===ids.fixed?0:12,stakeAmount:0n,stakeRequired:false},
        config:{evaluator,evaluatorStake:0n,evaluatorFeeBps:0},verdict:{issued:false},transformingHook:false}) as MarketState,
      taskDetail:async(id:string)=>{
        const label=labels.get(id as ReturnType<typeof digest>);
        if (now && label==="offline") throw Error("API detail known only to operators");
        return {requester:label==="mismatch"?evaluator:buyer,evaluator,
          taskVisibility:label==="private" || (now && label==="fees")?"private":label==="unlisted"?"unlisted":"public",
          submissionVisibility:label==="submissions"?"never":label==="unknown-submissions"?"unknown":"public",
          hasAccessPassword:label==="uncertain"?undefined:label==="password",
          mode:label==="other-mode"?"contest":"claim",description:"Confidential internal diagnostic marker",projectId:label==="project"?1:null,
          platformFeeBps:0} as Awaited<ReturnType<typeof taskDetail>>;
      },
    };
    try {
      const scanner=new Assignments(db,evaluator,io);
      const notices=()=>db.db.prepare("SELECT task,code FROM assignment_public_issues ORDER BY task").all();
      await scanner.tick();
      expect(notices()).toEqual(["fees","fixed","offline","other-mode","submissions"].map(k=>({task:ids[k],code:k==="other-mode"?"mode":k==="submissions"?"submissions":"fees"}))
        .sort((a,b)=>a.task.localeCompare(b.task)));
      expect(db.list()).toHaveLength(0);
      now=301000;
      await scanner.tick();
      expect(notices()).toEqual([{task:ids["other-mode"],code:"mode"},{task:ids.submissions,code:"submissions"}].sort((a,b)=>a.task.localeCompare(b.task)));
      expect(db.get(ids.fixed)?.phase).toBe("tracked");
    } finally {db.close();rmSync(dir,{recursive:true,force:true});}
  });
});
