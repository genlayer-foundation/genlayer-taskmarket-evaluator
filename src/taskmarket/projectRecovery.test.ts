import {describe,expect,it,vi} from "vitest";
import {zeroAddress} from "viem";
import {simulation,fixtureAddress} from "./demo.js";
import {advance,type Ports} from "./engine.js";
import {chainId,digest,Review,type Job} from "./model.js";
import {postedTerms} from "./postedTerms.js";
import type {taskDetail,currentClaimSubmission} from "./evidence.js";

const originalHold="Expected a matching public task, evaluator and zero platform fee";
const id=digest("previously enrolled project"),description="Deliver a public report.";
function fixture(phase:Job["phase"]="review") {
  const job:Job={id,phase,message:phase==="review"?originalHold:undefined,postedDescriptionHash:digest(description),
    agreement:postedTerms({mode:"claim",description,reward:1000000n,feeBps:0}),judgments:[],updated:"2026-11-30T13:30:00Z"};
  const {p,s}=simulation(job,"approval");
  const {requester,worker}=s.task;
  const binding={id:"77",owner:requester,operator:zeroAddress,creator:requester,controllers:[requester],pool:fixtureAddress("4"),fundingTx:digest("funding")};
  s.project={...binding,booked:1000000n,reward:1000000n,recordRequester:requester,tracked:true};
  const t:Awaited<ReturnType<typeof taskDetail>>={id,chainId,mode:"claim",description,requester,claimedBy:worker,evaluator:p.wallet,
    projectId:77,escrowTxHash:binding.fundingTx,hasAccessPassword:false,taskVisibility:"public",submissionVisibility:"public",status:"review",
    evaluatorDeadline:null,appealDeadline:null,hooks:[],platformFeeBps:0};
  const submission={submitTxHash:digest("submitted")} as Awaited<ReturnType<typeof currentClaimSubmission>>;
  const state=vi.fn<Ports["state"]>(async()=>s),collect=vi.fn(p.collect),judge=vi.fn(p.judge),relay=vi.fn(p.relay);
  const io={...p,state,collect,judge,relay,taskDetail:vi.fn(async()=>t),recheckProject:vi.fn(async()=>binding),
    claimSubmission:vi.fn(async()=>submission),submissionBlock:vi.fn(p.submissionBlock),deadlineFromTransaction:vi.fn(p.deadlineFromTransaction)};
  const save=vi.fn();
  return {job,s,t,io,save,binding,step:()=>advance(job,io,save)};
}
describe("recovering legacy project enrollments",()=>{
  it.each(["tracked","review"] as const)("rebinds an untouched %s case, then resumes ordinary evidence and jury checks",async phase=>{
    const f=fixture(phase);
    await f.step();
    expect(f.io.state).toHaveBeenCalledWith(id,"finalized");
    expect(f.io.submissionBlock).toHaveBeenCalledWith(digest("submitted"),id,f.s.task.worker,f.s.task.deliverable);
    expect(f.io.deadlineFromTransaction).toHaveBeenCalledWith(digest("submitted"),f.s.config.evaluationWindow);
    expect(f.job).toMatchObject({phase:"tracked",project:f.binding,judgments:[]});
    expect(f.job.message).toBeUndefined();
    expect(f.save).toHaveBeenCalledTimes(1);
    expect(f.io.collect).not.toHaveBeenCalled();expect(f.io.judge).not.toHaveBeenCalled();expect(f.io.relay).not.toHaveBeenCalled();
    await f.step();
    expect(f.job.phase).toBe("evaluating");
    expect(f.io.collect).toHaveBeenCalledTimes(1);expect(f.io.judge).toHaveBeenCalledTimes(1);
  });
  it("repairs a still-open project before any delivery or review hold",async()=>{
    const f=fixture("tracked");f.s.task.status=0;f.s.task.expiryTime=100n;f.s.task.worker=zeroAddress;f.t.claimedBy=null;
    await f.step();
    expect(f.job.project).toEqual(f.binding);expect(f.io.claimSubmission).not.toHaveBeenCalled();expect(f.io.judge).not.toHaveBeenCalled();
  });
  const denials:Record<string,(f:ReturnType<typeof fixture>)=>void>={
    "unrelated review":f=>{f.job.message="Evidence format unsupported";},
    "signed jury work":f=>{f.job.judgments=[{milestone:"delivery",signed:digest("signed")}];},
    "manual enrollment":f=>{delete f.job.postedDescriptionHash;},
    "posted terms changed":f=>{f.t.description+=" New condition";},
    "agreement changed":f=>{f.job.agreement.rubricVersion="modified";},
    "reward changed":f=>{f.s.task.reward+=1n;},
    "signer changed":f=>{f.s.config.evaluator=fixtureAddress("5");},
    "index lists another worker":f=>{f.t.claimedBy=fixtureAddress("5");},
    "worker is the resolver":f=>{f.s.config.disputeResolver=f.s.task.worker;},
    "worker is a project principal":f=>{f.s.task.worker=f.s.task.requester;},
    "private submissions":f=>{f.t.submissionVisibility="private";},
    "password protection":f=>{f.t.hasAccessPassword=true;},
    "price or hook protection":f=>{f.s.transformingHook=true;},
    "fee added":f=>{f.s.task.feeBps=1;},
    "evaluator stake added":f=>{f.s.config.evaluatorStake=1n;},
    "onchain verdict issued":f=>{f.s.verdict.issued=true;},
    "expired review window":f=>{f.s.now=86400001;},
    "receipt not verified":f=>{f.io.submissionBlock.mockRejectedValue(new Review("Unverified receipt"));},
    "project funding not verified":f=>{f.io.recheckProject.mockRejectedValue(new Review("Unverified project funding"));},
    "finalized membership differs":f=>{f.io.state.mockImplementation(async(_id,tag)=>tag==="finalized"?{...f.s,project:undefined}:f.s);},
  };
  it.each(Object.entries(denials))("preserves the original hold when %s",async(_name,alter)=>{
    const f=fixture();alter(f);const before=JSON.stringify(f.job);
    await f.step();
    expect(JSON.stringify(f.job)).toBe(before);expect(f.save).not.toHaveBeenCalled();
    expect(f.io.collect).not.toHaveBeenCalled();expect(f.io.judge).not.toHaveBeenCalled();expect(f.io.relay).not.toHaveBeenCalled();
  });
  it("retries when the public project has not indexed yet",async()=>{
    const f=fixture("tracked");f.t.projectId=null;
    await f.step();expect(f.job.project).toBeUndefined();
    f.t.projectId=77;await f.step();expect(f.job.project).toEqual(f.binding);
  });
});
