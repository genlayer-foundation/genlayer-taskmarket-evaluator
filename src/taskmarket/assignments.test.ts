import {describe, expect, it, vi} from "vitest";
import {readFileSync, mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Assignments} from "./assignments.js";
import {taskDescription} from "./description.js";
import {fixtureAddress} from "./demo.js";
import {descriptionForPosting, postedTerms} from "./postedTerms.js";
import {claimMode, digest, newAgreementSchema, type Agreement} from "./model.js";
import {Journal} from "./store.js";
import type {MarketState} from "./tempo.js";
import type {taskDetail} from "./evidence.js";

const post = {mode:"claim",reward:1000000n,feeBps:0,description:"Return a dated public receipt."};
const termsFor = (a:Agreement,description=taskDescription(a)) =>
  postedTerms({mode:a.mode??"claim", reward:BigInt(a.rewardUnits), feeBps:a.evaluatorFeeBps,description});
describe("the terms on a public posting", () => {
  it.each(["fixed","research","bounty"])("recovers the complete %s agreement from formatted and JSON postings",name=>{
    const a = newAgreementSchema.parse(JSON.parse(readFileSync("examples/taskmarket/"+name+".json","utf8")));
    expect(termsFor(a)).toEqual(a);
    expect(termsFor(a,JSON.stringify(a))).toEqual(a);
    expect(()=>termsFor(a,taskDescription(a).replace(a.milestones[0].rubric,"Edited."))).toThrow();
  });
  it("preserves separate prices, web rubrics and the testnet fee disclosure",()=>{
    const a = newAgreementSchema.parse({version:"genlayer-taskmarket/v2", brief:"Public evidence\nTwo priced deliverables.",rubricVersion:"v2",rewardUnits:"1000000",evaluatorFeeBps:0,
      milestones:[{id:"record",awardUnits:"700000",rubric:"Verify the public record.",webDomains:["docs.genlayer.com"]},
        {id:"summary",awardUnits:"300000",rubric:"Summarize the result."}]});
    expect(termsFor(a)).toEqual(a);
    expect(()=>postedTerms({...post,mode:"bounty",description:taskDescription(a)})).toThrow();
  });
  it("round trips unusual original spacing without changing agreed terms",()=>{
    const a = newAgreementSchema.parse(JSON.parse(readFileSync("examples/taskmarket/fixed.json","utf8")));
    a.brief = "Short title\n\t  Full specifications with intentional spacing.";
    expect(termsFor(a,descriptionForPosting(a))).toEqual(a);
  });
  it("accepts priced lines in an ordinary claim and checks every price against escrow",()=>{
    const description = "Reconcile the order.\r\nMilestone: 0.75 OUSD | Show the correct total.\r\nMilestone: 0.25 OUSD | Explain discrepancies.";
    const a = postedTerms({...post,description});
    expect(a.milestones.map(m=>[m.id,m.awardUnits,m.rubric])).toEqual([
      ["milestone-1","750000","Show the correct total."],["milestone-2","250000","Explain discrepancies."]]);
    expect(()=>postedTerms({...post,description:description.replace("0.75","0.70")})).toThrow();
    expect(()=>postedTerms({...post,description:description.replace("0.25 OUSD","0.25 ETH")})).toThrow();
    expect(()=>postedTerms({...post,mode:"bounty",description})).toThrow();
  });
  it("uses the plain brief for the full award and accepts a public web declaration",()=>{
    const a=postedTerms({...post,description:post.description+"\nWeb evidence: docs.genlayer.com"});
    expect(a.milestones).toMatchObject([{awardUnits:"1000000",webDomains:["docs.genlayer.com"]}]);
    expect(a.brief).toContain(post.description);
    expect(()=>postedTerms({...post,description:"Read the source.\nWeb evidence: localhost"})).toThrow();
    expect(()=>postedTerms({...post,feeBps:100})).toThrow();
  });
});
describe("finalized assignment pickup",()=>{
  it("rechecks a new posting after five minutes and still requires verified public visibility",async()=>{
    const db=new Journal(":memory:");
    const wallet=fixtureAddress("1"),buyer=fixtureAddress("2"),id=digest("pending visibility");
    let now=0;
    const io={
      finalizedHeight:async()=>100n,now:()=>now,assignedTasks:async()=>[id],
      state:async()=>({task:{id,requester:buyer,mode:claimMode,status:7,reward:post.reward,feeBps:0,stakeAmount:0n,stakeRequired:false},
        config:{evaluator:wallet,evaluatorStake:0n,evaluatorFeeBps:0},verdict:{issued:false},transformingHook:false}) as MarketState,
      taskDetail:vi.fn(async()=>({requester:buyer,evaluator:wallet,taskVisibility:now?"public":"unlisted",hasAccessPassword:false,
        submissionVisibility:"public",mode:"claim",description:post.description,projectId:null,platformFeeBps:0}) as Awaited<ReturnType<typeof taskDetail>>)};
    try {
      await new Assignments(db,wallet,io).tick();
      expect(db.list()).toEqual([]);
      expect(db.db.prepare("SELECT * FROM assignment_public_issues").all()).toEqual([]);
      now=299999;
      const resumed=new Assignments(db,wallet,io);
      await resumed.tick();
      expect(io.taskDetail).toHaveBeenCalledTimes(1);
      expect(db.get(id)).toBeUndefined();
      now++;
      await resumed.tick();
      expect(io.taskDetail).toHaveBeenCalledTimes(2);
      expect(db.get(id)?.phase).toBe("tracked");
      expect(db.db.prepare("SELECT * FROM assignment_queue").all()).toEqual([]);
    } finally {db.close();}
  });
  it("recovers omitted logs behind a saved cursor without bypassing checks or resetting retries",async()=>{
    const db=new Journal(":memory:");
    const wallet=fixtureAddress("1"),buyer=fixtureAddress("2");
    const missed=digest("missed"),delayed=digest("delayed"),privateId=digest("private"),done=digest("done");
    let head=53900857n,now=0;
    const io={
      finalizedHeight:async()=>head,now:()=>now,
      assignedTasks:vi.fn(async (_wallet,from,to)=>from===to?[]:[missed,missed,privateId,done,...(now?[delayed]:[])]),
      state:vi.fn(async id=>({task:{id,requester:buyer,mode:claimMode,status:7,reward:post.reward,feeBps:0,stakeAmount:0n,stakeRequired:false},
        config:{evaluator:wallet,evaluatorStake:0n,evaluatorFeeBps:0},verdict:{issued:id===done},transformingHook:false}) as MarketState),
      taskDetail:vi.fn(async id=>({requester:buyer,evaluator:wallet,taskVisibility:id===privateId?"private":"public",
        submissionVisibility:"public",mode:"claim",description:post.description,projectId:null,platformFeeBps:0}) as Awaited<ReturnType<typeof taskDetail>>)};
    try {
      const scanner=new Assignments(db,wallet,io);
      db.db.prepare("INSERT INTO assignment_scans VALUES(?,?,?)").run(wallet,0,head+1n);
      const cursor=()=>db.db.prepare("SELECT first_block,next_block FROM assignment_scans WHERE wallet=?").get(wallet);
      const queue=()=>db.db.prepare("SELECT task,retry_at FROM assignment_queue WHERE wallet=?").all(wallet);
      await scanner.tick();
      expect(io.assignedTasks.mock.calls).toEqual([[wallet,53850858n,head]]);
      expect(db.list().map(j=>j.id)).toEqual([missed]);
      expect(cursor()).toEqual({first_block:0,next_block:Number(head+1n)});
      expect(queue()).toEqual([{task:privateId,retry_at:300000}]);
      now=10000; head++;
      await scanner.tick(); // A normal forward read returned no events.
      expect(io.assignedTasks.mock.calls.slice(1)).toEqual([[wallet,head,head]]);
      expect(db.get(delayed)).toBeUndefined();
      now=300000;
      io.assignedTasks.mockRejectedValueOnce(new Error("recheck unavailable"));
      await scanner.tick();
      expect(cursor()).toEqual({first_block:0,next_block:Number(head+1n)});
      now+=300000; head++;
      await scanner.tick();
      expect(db.list().map(j=>j.id).sort()).toEqual([missed,delayed].sort());
      expect(cursor()).toEqual({first_block:0,next_block:Number(head+1n)});
      expect(queue()).toEqual([{task:privateId,retry_at:3900000}]);
      expect(io.taskDetail.mock.calls.flat()).toEqual([missed,privateId,privateId,delayed]);
      expect(io.state.mock.calls.flat().filter(id=>id===missed)).toHaveLength(1);
    } finally {db.close();}
  });
  it("picks up a new buyer before delivery, retries one missing brief independently, backfills, and resumes without duplicates",async()=>{
    const dir=mkdtempSync(join(tmpdir(),"court-auto-"));
    const db=new Journal(join(dir,"journal"));
    const wallet=fixtureAddress("1"),buyer=fixtureAddress("2"),id=digest("ordinary"),pending=digest("later"),foreign=digest("foreign"),hidden=digest("hidden");
    let head=250000n, now=0;
    const chainState=(task:string)=>({task:{id:task,requester:buyer,mode:claimMode,status:0,reward:post.reward,feeBps:0,stakeAmount:0n,stakeRequired:task===id},
      config:{evaluator:task===foreign?buyer:wallet,evaluatorStake:0n,evaluatorFeeBps:0},verdict:{issued:false},transformingHook:false}) as MarketState;
    const io={finalizedHeight:async()=>head,now:()=>now,state:vi.fn(async task=>chainState(task)),
      assignedTasks:vi.fn(async (_wallet,from,to)=>from===150001n?[pending,id,foreign,hidden]:[]),
      taskDetail:vi.fn(async task=>{
        if(task===pending && now===0) throw Error("Indexer catching up");
        return {requester:buyer,evaluator:wallet,taskVisibility:task===hidden?"private":"public",submissionVisibility:"public",mode:"claim",
          description:post.description,projectId:null,platformFeeBps:0} as Awaited<ReturnType<typeof taskDetail>>;
      })};
    try {
      await new Assignments(db,wallet,io).tick();
      expect(io.assignedTasks.mock.calls).toEqual([[wallet,150001n,250000n],[wallet,50001n,150000n]]);
      expect(db.list().map(j=>j.id)).toEqual([id]);
      expect(db.get(id)).toMatchObject({postedDescriptionHash:digest(post.description),phase:"tracked",researchPolicy:"public-research/v4"});
      expect(io.taskDetail.mock.calls.flat()).not.toContain(foreign);
      head+=1n;now=31000;
      await new Assignments(db,wallet,io).tick();
      expect(db.list().map(j=>j.id).sort()).toEqual([id,pending].sort());
      expect(io.assignedTasks.mock.calls.slice(-3)).toEqual([[wallet,250001n,250001n],[wallet,0n,50000n],[wallet,200002n,250001n]]);
      head+=1n;io.assignedTasks.mockRejectedValueOnce(new Error("temporary read error"));
      await new Assignments(db,wallet,io).tick();
      await new Assignments(db,wallet,io).tick();
      expect(io.assignedTasks.mock.calls.slice(-3)).toEqual([[wallet,250002n,250002n],[wallet,250002n,250002n],[wallet,200003n,250002n]]);
      expect(db.list()).toHaveLength(2);
    } finally {db.close();rmSync(dir,{recursive:true,force:true});}
  });
});
