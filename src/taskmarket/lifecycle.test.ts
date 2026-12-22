import {readFileSync} from "node:fs";
import {describe,it,expect,vi} from "vitest";
import {encodeAbiParameters,encodeEventTopics,encodeFunctionData,parseAbi,TransactionReceiptNotFoundError,zeroAddress,type Hash,type Address,type TransactionReceipt} from "viem";
import {bountyMode,claimMode,chainId,diamond,ousd,digest,type Job} from "./model.js";
import {proofEvents,verifySettlement} from "./settlementProof.js";
import {verifyPublicProject,verifyProjectFunding, type ChainProject} from "./projects.js";
import {appealRecord,resolvedBy,observeDispute,settlementCall} from "./nativeDisputes.js";
import {advance,advanceJobs,type Ports} from "./engine.js";
import {externalSettlement,locateBountyExpiry,settlement,type MarketState} from "./tempo.js";

const buyer="0x8d1d58d5869b360156ce574239528226c80657bd",worker="0xfa3353b21e13e41f4e221ad6010ff782c7bcc390";
const evaluator="0x1380a30dc76b58580101e240b80c25134944b20f", pool="0xb66af014c739246cf3c58da0afcab1339cb10b30";
const id:Hash="0xfba0f27c40194a9e99b9a25fe8e6f265b65fc6f6e64bbac66ee9c7fab4d1eaf1";
const projectId:Hash="0x487a196dc904ebf917a19a599a75d26025fd476e0b63ca31c53706983bdf30e8";
const project:ChainProject={id:"77",controllers:[buyer],recordRequester:buyer,owner:buyer,creator:buyer,operator:zeroAddress,pool,booked:1000000n,reward:1000000n,tracked:true};
function fixture(name:string):TransactionReceipt {
  const raw=JSON.parse(readFileSync(new URL("./testdata/"+name+".json",import.meta.url),"utf8"));
  return {...raw,blockNumber:BigInt(raw.blockNumber),status:raw.status==="0x1"?"success":"reverted"};
}
function job():Job {
  return {id,agreement:{rewardUnits:"1000000",evaluatorFeeBps:0},evidence:{taskId:id,requester:buyer,worker,evaluator,chainId,diamond},
    decision:{verdict:"partial",worker,awardUnits:"700000",evidenceHash:digest("ruling")},judgments:[],phase:"appealing",
    evaluateTx:digest("evaluated"),updated:"2026-11-29T18:45:00.000Z"} as unknown as Job;
}
const events=parseAbi(["event ProjectRefunded(uint256 indexed projectId,bytes32 indexed taskId,uint256 amount)",
  "event Transfer(address indexed from,address indexed to,uint256 value)","event TaskAppealed(bytes32 indexed taskId,address indexed appellant)",
  "event TaskDisputed(bytes32 indexed taskId,address indexed disputeResolver)","function refundExpired(bytes32,uint256)"]);
function transfer(to:Address,amount:bigint) {
  return {address:ousd,topics:encodeEventTopics({abi:events,eventName:"Transfer",args:{from:diamond,to}}),
    data:encodeAbiParameters([{type:"uint256"}],[amount])} as unknown as TransactionReceipt["logs"][number];
}
describe("Taskmarket payments after evaluator removal",()=>{
  function example() {
    const j=job();
    delete j.decision; delete j.evaluateTx;
    j.phase="review"; j.agreement.mode="bounty"; j.bountyDeadline=100_000;
    const first={...j.evidence!,worker:pool,submitBlock:"10",submitTx:digest("first")} as const;
    const paid={...j.evidence!,submitBlock:"12",submitTx:digest("second")};
    j.evidence=first; j.bountyEntries=[first,paid];
    j.judgments=[{milestone:"First",entryTx:first.submitTx,tx:digest("a")},
      {milestone:"Second",entryTx:paid.submitTx,tx:digest("b"),finalJuryIssue:"No consensus"}];
    const done={address:diamond,topics:encodeEventTopics({abi:proofEvents,eventName:"TaskCompleted",args:{taskId:id,requester:buyer,worker}}),
      data:encodeAbiParameters([{type:"uint256"},{type:"uint256"}],[1000000n,0n])};
    const r={status:"success",transactionHash:digest("payout"),blockHash:digest("block"),blockNumber:20n,
      logs:[done,transfer(worker,1000000n)]} as unknown as TransactionReceipt;
    const s={task:{id,mode:bountyMode,status:4,worker,requester:buyer},config:{evaluator:zeroAddress},verdict:{issued:false}} as unknown as MarketState;
    const block={timestamp:101n,hash:r.blockHash};
    const before={evaluator:zeroAddress as Address,issued:false};
    const io={state:vi.fn(async()=>s),receipt:vi.fn(async()=>r),finalizedHeight:vi.fn(async()=>20n),block:vi.fn(async()=>block),
      priorEvaluator:vi.fn(async()=>before),
      expiry:vi.fn(async()=>undefined)};
    const lookup=vi.fn(async()=>r.transactionHash);
    return {j,r,s,io,block,lookup,before};
  }
  function expired() {
    const e=example();
    Object.assign(e.s.task,{status:5,worker:zeroAddress,reward:0n,stakeAmount:0n});
    const expiry=parseAbi(["event TaskExpired(bytes32 indexed taskId,address indexed requester,uint256 refundAmount)"]);
    const data=encodeAbiParameters([{type:"uint256"}],[1000000n]);
    e.r.logs=[
      {address:diamond,topics:encodeEventTopics({abi:expiry,eventName:"TaskExpired",args:{taskId:id,requester:buyer}}),data},
      {address:diamond,topics:encodeEventTopics({abi:proofEvents,eventName:"EscrowReleased",args:{taskId:id}}),data},
      transfer(buyer,1000000n),
    ] as unknown as TransactionReceipt["logs"];
    const located={transactionHash:e.r.transactionHash,blockNumber:e.r.blockNumber,blockHash:e.r.blockHash};
    const io={...e.io,expiry:vi.fn(async()=>located)};
    return {...e,io,located,lookup:vi.fn(async()=>"expired" as const)};
  }
  it("narrows the expiry search to one bounded query and refuses ambiguous events",async()=>{
    const height=53490563n;
    const match={blockNumber:height,transactionHash:digest("refund"),blockHash:digest("block")};
    const getLogs=vi.fn().mockResolvedValueOnce([match]).mockResolvedValueOnce([match,match]);
    const readContract=vi.fn(async({blockNumber}:{blockNumber:bigint})=>({id,mode:bountyMode,status:blockNumber>=height?5:3}));
    const io={readContract,getLogs} as unknown as Parameters<typeof locateBountyExpiry>[3];
    expect(await locateBountyExpiry(id,height-310000n,height+200000n,io)).toEqual(match);
    const range=getLogs.mock.calls[0][0];
    expect(range).toMatchObject({address:diamond,event:{name:"TaskExpired"},args:{taskId:id},strict:true});
    expect(range.fromBlock).toBeLessThanOrEqual(height);
    expect(range.toBlock).toBeGreaterThanOrEqual(height);
    expect(range.toBlock-range.fromBlock).toBeLessThan(8192n);
    expect(getLogs).toHaveBeenCalledTimes(1);
    expect(await locateBountyExpiry(id,height-1n,height,io)).toBeUndefined();
  });
  it("records a full expiry refund without claiming the jury rejected the bounty",async()=>{
    const {j,io,lookup,r}=expired();
    const original=structuredClone(j.judgments);
    const check=vi.fn((job:Job)=>externalSettlement(job,lookup,io));
    const relay=vi.fn(),judge=vi.fn(),save=vi.fn();
    const ports={externalSettlement:check,relay,judge} as unknown as Ports;
    await advanceJobs([j],ports,save);
    expect(j).toMatchObject({phase:"settled",settledOutsideCourt:true,completedAt:"1970-01-01T00:01:41.000Z",
      settlement:{tx:r.transactionHash,kind:"refund",units:"1000000",recipient:buyer,
        transfers:[{role:"buyer_refund",recipient:buyer,units:"1000000"}]}});
    expect(j.judgments).toEqual(original);expect(j.decision).toBeUndefined();
    await advanceJobs([j],ports,save);
    expect(save).toHaveBeenCalledTimes(1);expect(check).toHaveBeenCalledTimes(1);
    expect(relay).not.toHaveBeenCalled();expect(judge).not.toHaveBeenCalled();
  });
  it("reconciles an expiry after the window closed without erasing the jury selection or resending the award",async()=>{
    const {j,io,lookup,r}=expired();
    j.phase="window_closed";
    j.decision={verdict:"approve",worker,winningEntry:j.bountyEntries![1].submitTx,
      awardUnits:"1000000",score:1000,confidence:950,evidenceHash:digest("selection")};
    const original=structuredClone(j);
    const check=vi.fn((job:Job)=>externalSettlement(job,lookup,io));
    const relay=vi.fn(),judge=vi.fn(),save=vi.fn();
    const ports={externalSettlement:check,relay,judge} as unknown as Ports;
    await advanceJobs([j],ports,save);
    expect(j).toMatchObject({phase:"settled",settledOutsideCourt:true,decision:original.decision,
      judgments:original.judgments,bountyEntries:original.bountyEntries,
      settlement:{tx:r.transactionHash,kind:"refund",transfers:[{role:"buyer_refund",recipient:buyer,units:"1000000"}]}});
    expect(j.evaluateTx).toBeUndefined();
    await advanceJobs([j],ports,save);
    expect(check).toHaveBeenCalledOnce();expect(save).toHaveBeenCalledOnce();
    expect(relay).not.toHaveBeenCalled();expect(judge).not.toHaveBeenCalled();
  });
  it("keeps a closed ranking separate from Taskmarket paying a different entrant after removal",async()=>{
    const {j,io,lookup,r}=example();
    j.phase="window_closed";
    j.decision={verdict:"approve",worker:pool,winningEntry:j.bountyEntries![0].submitTx,
      awardUnits:"1000000",score:1000,confidence:950,evidenceHash:digest("selection"),rankingProof:"perfect-tiebreak"};
    const original=structuredClone(j);
    const check=vi.fn((job:Job)=>externalSettlement(job,lookup,io));
    const relay=vi.fn(),judge=vi.fn(),save=vi.fn();
    const ports={externalSettlement:check,relay,judge} as unknown as Ports;
    await advanceJobs([j],ports,save);
    expect(j).toMatchObject({phase:"settled",settledOutsideCourt:true,decision:original.decision,
      judgments:original.judgments,bountyEntries:original.bountyEntries,
      settlement:{tx:r.transactionHash,kind:"payment",transfers:[{role:"worker",recipient:worker,units:"1000000"}]}});
    expect(j.evaluateTx).toBeUndefined();
    expect(io.priorEvaluator).toHaveBeenCalledWith(id,19n);
    await advanceJobs([j],ports,save);
    expect(check).toHaveBeenCalledOnce();expect(save).toHaveBeenCalledOnce();
    expect(relay).not.toHaveBeenCalled();expect(judge).not.toHaveBeenCalled();
  });
  it("requires prior removal and a canonical payment to a recorded entrant after the cutoff",async()=>{
    for (const change of [
      ({before})=>{before.evaluator=evaluator;},({before})=>{before.issued=true;},
      ({s})=>{s.verdict.issued=true;},({s})=>{s.config.evaluator=evaluator;},({s})=>{s.task.worker=buyer;},
      ({j})=>{j.judgments.pop();},({j})=>{j.bountyEntries!.pop();},({j})=>{j.evaluateTx=digest("pending");},
      ({j})=>{j.marketAppeal={} as Job["marketAppeal"];},({j})=>{j.nativeDispute={} as Job["nativeDispute"];},
      ({r})=>{r.blockNumber=21n;},({block})=>{block.timestamp=100n;},({block})=>{block.hash=digest("fork");},
    ] as Array<(e:ReturnType<typeof example>)=>void>) {
      const e=example();change(e);e.j.phase="window_closed";
      expect(await externalSettlement(e.j,e.lookup,e.io)).toBeUndefined();
    }
    const e=example();e.j.phase="window_closed";e.r.logs[1]=transfer(pool,1000000n);
    await expect(externalSettlement(e.j,e.lookup,e.io)).rejects.toThrow(/OUSD receipt/);
  });
  it("only observes proven refunds in closed windows without an active appeal or pending verdict",async()=>{
    for (const change of [
      ({j})=>{delete j.agreement.mode;},({j})=>{j.bountyDeadline=Date.now()+60000;},
      ({j})=>{j.evaluateTx=digest("pending");},({j})=>{j.finalizeTx=digest("pending");},
      ({j})=>{j.marketAppeal={} as Job["marketAppeal"];},({j})=>{j.nativeDispute={} as Job["nativeDispute"];},
      ({s})=>{s.verdict.issued=true;},({s})=>{s.config.evaluator=evaluator;},
      ({r})=>{r.logs[2]=transfer(worker,1000000n);},({block})=>{block.timestamp=100n;}
    ] as Array<(e:ReturnType<typeof expired>)=>void>) {
      const e=expired();
      e.j.phase="window_closed";
      change(e);
      expect(await externalSettlement(e.j,e.lookup,e.io)).toBeUndefined();
    }
  });
  it("does not infer a refund from the index, an incomplete receipt, or unrelated transfers",async()=>{
    for (const change of [
      ({j})=>{delete j.agreement.mode;},({j})=>{j.project={} as Job["project"];},
      ({j})=>{j.decision=job().decision;},({s})=>{s.task.status=4;},
      ({s})=>{s.verdict.issued=true;},({s})=>{s.config.evaluator=evaluator;},
      ({s})=>{s.task.reward=1n;},({s})=>{s.task.requester=worker;},
      ({r})=>{r.status="reverted";},({r})=>{r.logs.shift();},({r})=>{r.logs.splice(1,1);},
      ({r})=>{r.logs[1].address=buyer;},({r})=>{r.logs[2].address=worker;},
      ({r})=>{r.logs[1].data=encodeAbiParameters([{type:"uint256"}],[1n]);},
      ({r})=>{r.logs[0].data=encodeAbiParameters([{type:"uint256"}],[1n]);},
      ({r})=>{r.logs[0].topics[1]=digest("other task");},({r})=>{r.logs.pop();},
      ({r})=>{r.logs[2]=transfer(worker,1000000n);},({r})=>{r.logs[2]=transfer(buyer,999999n);},
      ({r})=>{r.logs.push(transfer(worker,1n));},({r})=>{r.logs.push(r.logs[0]);},
      ({located})=>{located.blockNumber=21n;},({located})=>{located.blockHash=digest("fork");},
      ({block})=>{block.timestamp=100n;},({block})=>{block.hash=digest("other");},
    ] as Array<(e:ReturnType<typeof expired>)=>void>) {
      const e=expired();change(e);
      expect(await externalSettlement(e.j,e.lookup,e.io)).toBeUndefined();
    }
  });
  it("reports the recipient from a different entry without selecting a winner or signing anything",async()=>{
    const {j,io,lookup,r}=example();
    const original=structuredClone(j.judgments);
    const check=vi.fn((job:Job)=>externalSettlement(job,lookup,io));
    const relay=vi.fn(),judge=vi.fn(),save=vi.fn();
    const ports={externalSettlement:check,relay,judge} as unknown as Ports;
    await advanceJobs([j],ports,save);
    expect(j).toMatchObject({phase:"settled",settledOutsideCourt:true,completedAt:"1970-01-01T00:01:41.000Z",
      settlement:{tx:r.transactionHash,transfers:[{role:"worker",recipient:worker,units:"1000000"}]}});
    expect(j.decision).toBeUndefined();expect(j.judgments).toEqual(original);expect(j.evidence?.worker).toBe(pool);
    await advanceJobs([j],ports,save);
    expect(io.state).toHaveBeenCalledWith(id,"finalized");
    expect(save).toHaveBeenCalledTimes(1);expect(check).toHaveBeenCalledTimes(1);
    expect(relay).not.toHaveBeenCalled();expect(judge).not.toHaveBeenCalled();
  });
  it("requires a closed window, removed evaluator, no court verdict and a canonical full payment to a pinned worker",async()=>{
    for (const change of [
      ({j})=>{j.bountyDeadline=Date.now()+60000;}, ({j})=>{j.bountyEntries=undefined;},
      ({j})=>{j.evaluateTx=digest("pending");}, ({j})=>{j.decision=job().decision;},
      ({s})=>{s.config.evaluator=evaluator;}, ({s})=>{s.verdict.issued=true;},
      ({s})=>{s.task.worker=buyer;}, ({s})=>{s.task.mode=claimMode;},
      ({r})=>{r.blockNumber=21n;}, ({r})=>{r.blockNumber=11n;},
      ({block})=>{block.timestamp=100n;}, ({block})=>{block.hash=digest("other");},
    ] as Array<(e:ReturnType<typeof example>)=>void>) {
      const e=example();change(e);
      expect(await externalSettlement(e.j,e.lookup,e.io)).toBeUndefined();
    }
    const {j,lookup,io,r}=example();
    r.logs.pop();
    await expect(externalSettlement(j,lookup,io)).rejects.toThrow(/OUSD receipt/);
  });
  it("preserves external claim payments without treating the first entry as a claim worker",async()=>{
    const {j,lookup,io,s}=example();
    delete j.agreement.mode;delete j.bountyDeadline;s.task.mode=claimMode;
    const paid=j.bountyEntries![1];delete j.bountyEntries;
    expect(await externalSettlement(j,lookup,io)).toBeUndefined();
    j.evidence=paid;
    expect((await externalSettlement(j,lookup,io))?.settlement.recipient).toBe(worker);
  });
  function fileHold() {
    const e=example();
    const {j,s,r,io}=e;
    delete j.agreement.mode; delete j.bountyEntries; delete j.bountyDeadline; delete j.evidence;
    j.judgments=[]; j.message="Submission exceeds text budget";
    const deliverable=digest("oversize"),submitTxHash=digest("submitted");
    Object.assign(s.task,{mode:claimMode,reward:1000000n,deliverable,feeBps:0,stakeRequired:false,stakeAmount:0n});
    const submitted={...r,blockNumber:10n,transactionHash:submitTxHash,logs:[{
      address:diamond,topics:encodeEventTopics({abi:parseAbi(["event TaskSubmitted(bytes32 indexed taskId,address indexed worker,bytes32 deliverable)"]),
        eventName:"TaskSubmitted",args:{taskId:id,worker}}),
      data:encodeAbiParameters([{type:"bytes32"}],[deliverable])}]} as unknown as TransactionReceipt;
    const claim={evaluator,submission:vi.fn(async()=>({submitTxHash}))} as const;
    const history={evaluator:evaluator as Address,issued:false};
    const reads={...io,receipt:vi.fn(async(tx:Hash)=>tx===submitTxHash?submitted:r),
      priorEvaluator:vi.fn(async(_id:Hash,b:bigint)=>b===10n?history:e.before)};
    return {...e,claim,history,reads,submitted};
  }
  it("records a verified external payout after a file hold without creating evidence, a jury or a verdict",async()=>{
    const {j,claim,reads,lookup,r,s}=fileHold();
    const save=vi.fn(),relay=vi.fn(),judge=vi.fn(),collect=vi.fn();
    const check:NonNullable<Ports["externalSettlement"]>=(job,_lookup,_io,source)=>
      externalSettlement(job,lookup,reads,source);
    const ports={wallet:evaluator,claimSubmission:claim.submission,externalSettlement:check,relay,judge,collect} as unknown as Ports;
    await advanceJobs([j],ports,save);
    await advanceJobs([j],ports,save);
    expect(j).toMatchObject({phase:"settled",settledOutsideCourt:true,judgments:[],message:"Submission exceeds text budget",
      settlement:{tx:r.transactionHash,transfers:[{role:"worker",recipient:worker,units:"1000000"}]}});
    expect(j.evidence).toBeUndefined();
    expect(j.decision).toBeUndefined();
    expect(claim.submission).toHaveBeenCalledWith(id,worker,s.task.deliverable);
    expect(save).toHaveBeenCalledTimes(1);
    for (const fn of [judge,relay,collect]) expect(fn).not.toHaveBeenCalled();
  });
  it("requires the assigned evaluator, canonical delivery, removal, and an exact independent payment",async()=>{
    for (const change of [
      ({history})=>{history.evaluator=buyer;}, ({history})=>{history.issued=true;},
      ({before})=>{before.evaluator=evaluator;}, ({before})=>{before.issued=true;},
      ({submitted})=>{submitted.logs=[];}, ({submitted})=>{submitted.blockHash=digest("orphaned");},
      ({submitted})=>{submitted.status="reverted";}, ({submitted})=>{submitted.transactionHash=digest("other");},
      ({s})=>{s.task.deliverable=digest("other file");}, ({s})=>{s.task.worker=pool;},
      ({s})=>{s.task.reward=999n;}, ({s})=>{s.task.stakeRequired=true;},
      ({s})=>{s.verdict.issued=true;}, ({s})=>{s.config.evaluator=evaluator;},
      ({j})=>{j.message="Unrelated hold";}, ({j})=>{j.agreement.mode="bounty";},
      ({j})=>{j.judgments=[{milestone:"started"}];}, ({j})=>{j.phase="tracked";},
      ({r})=>{r.blockNumber=21n;}, ({r})=>{r.blockHash=digest("orphaned");},
    ] as Array<(e:ReturnType<typeof fileHold>)=>void>) {
      const e=fileHold(); change(e);
      expect(await externalSettlement(e.j,e.lookup,e.reads,e.claim)).toBeUndefined();
    }
    const e=fileHold();
    e.r.logs.pop();
    await expect(externalSettlement(e.j,e.lookup,e.reads,e.claim)).rejects.toThrow(/OUSD receipt/);
  });
  it("checks one overdue bounty per tick, leaving failed lookups unchanged and moving to the next case",async()=>{
    const jobs=["one","two"].map(key=>({...example().j,id:digest(key)}));
    const before=structuredClone(jobs),save=vi.fn();
    const check=vi.fn().mockRejectedValueOnce(new Error("index delayed")).mockResolvedValue(undefined);
    const ports={externalSettlement:check} as unknown as Ports;
    await advanceJobs(jobs,ports,save);
    expect(check).toHaveBeenCalledTimes(1);
    await advanceJobs(jobs,ports,save);
    await advanceJobs(jobs,ports,save);
    expect(check.mock.calls.map(([j])=>j.id)).toEqual(jobs.map(j=>j.id));
    expect(jobs).toEqual(before);expect(save).not.toHaveBeenCalled();
  });
});
describe("revision 31 settlement evidence",()=>{
  it("finds another finalizer's recent payment on a long-running task in one pass", async ()=>{
    const r=fixture("split-payout"), j=job(), tip=r.blockNumber+14197n;
    j.evidence!.submitBlock=String(r.blockNumber-494150n);
    const getLogs=vi.fn(async ({fromBlock,toBlock}:{fromBlock:bigint;toBlock:bigint})=>
      fromBlock<=r.blockNumber && r.blockNumber<=toBlock ?
        [{transactionHash:r.transactionHash,blockNumber:r.blockNumber,blockHash:r.blockHash}] : []);
    const io={getBlock:async()=>({number:tip}),getLogs,getTransactionReceipt:async()=>r} as unknown as Parameters<typeof settlement>[1];
    expect(await settlement(j,io)).toEqual(verifySettlement(j,r));
    expect(getLogs).toHaveBeenCalledTimes(1);
    expect(getLogs).toHaveBeenCalledWith(expect.objectContaining({fromBlock:tip-19999n,toBlock:tip,
      address:diamond,args:{taskId:id},strict:true}));
    expect(j.cursor).toBeUndefined();
  });
  it.each(["empty","unavailable"])("keeps the original bounded scan when the recent range is %s", async status=>{
    const r=fixture("split-payout"), j=job(), tip=r.blockNumber+100000n;
    j.evidence!.submitBlock=String(r.blockNumber-20000n);
    const getLogs=vi.fn().mockImplementationOnce(async ()=>{
      if (status==="unavailable") throw new Error("RPC timeout");
      return [];
    }).mockResolvedValueOnce([]).mockResolvedValue([{
      transactionHash:r.transactionHash,blockNumber:r.blockNumber,blockHash:r.blockHash,
    }]);
    const io={getBlock:async()=>({number:tip}),getLogs,getTransactionReceipt:async()=>r} as unknown as Parameters<typeof settlement>[1];
    expect(await settlement(j,io)).toBeUndefined();
    expect(j.cursor).toBe(String(r.blockNumber));
    expect(await settlement(JSON.parse(JSON.stringify(j)),io)).toEqual(verifySettlement(j,r));
    expect(getLogs.mock.calls.map(([q])=>[q.fromBlock,q.toBlock])).toEqual([
      [tip-19999n,tip],[r.blockNumber-20000n,r.blockNumber-1n],[r.blockNumber,r.blockNumber+19999n]]);
  });
  it("verifies all transfers before publishing a recent payment", async ()=>{
    const r=fixture("split-payout"), j=job();
    j.evidence!.submitBlock=String(r.blockNumber-494150n);
    const io={getBlock:async()=>({number:r.blockNumber}),
      getLogs:async()=>[{transactionHash:r.transactionHash,blockNumber:r.blockNumber,blockHash:r.blockHash}],
      getTransactionReceipt:async()=>({...r,logs:r.logs.filter(l=>l.address.toLowerCase()!==ousd)})
    } as unknown as Parameters<typeof settlement>[1];
    await expect(settlement(j,io)).rejects.toThrow("OUSD receipt");
    expect(j.cursor).toBeUndefined();
    const later={...io,getBlock:async()=>({number:r.blockNumber+20000n}),
      getTransactionReceipt:async()=>r} as unknown as Parameters<typeof settlement>[1];
    await expect(settlement(j,later)).rejects.toThrow("differs from the finalized settlement event");
    expect(j.cursor).toBeUndefined();
  });
  it.each(["dropped","reverted"])("recovers another finalizer's verified payout after our attempt %s", async failure=>{
    const r=fixture("split-payout"), j=job(), attempted=digest("our attempt");
    j.finalizeTx=attempted;
    j.evidence!.submitBlock=String(r.blockNumber-20000n);
    const getLogs=vi.fn().mockResolvedValueOnce([]).mockResolvedValue([{
      transactionHash:r.transactionHash,blockNumber:r.blockNumber,blockHash:r.blockHash,
    }]);
    const io={getBlock:vi.fn().mockResolvedValue({number:r.blockNumber}),getLogs,
      getTransactionReceipt:vi.fn(async ({hash}:{hash:Hash})=>{
        if (hash===r.transactionHash) return r;
        if (hash!==attempted) throw Error("Unexpected receipt request");
        if (failure==="dropped") throw new TransactionReceiptNotFoundError({hash});
        return {...r,transactionHash:attempted,status:"reverted"};
      })} as unknown as Parameters<typeof settlement>[1];
    expect(await settlement(j,io)).toBeUndefined();
    expect(j.cursor).toBe(String(r.blockNumber));
    const restarted:Job=JSON.parse(JSON.stringify(j));
    const verified=await settlement(restarted,io);
    expect(verified).toMatchObject({tx:r.transactionHash,transfers:[
      {role:"worker",units:"700000"},{role:"buyer_refund",units:"300000"}]});
    expect(restarted.finalizeTx).toBe(attempted);
    expect(restarted.decision).toEqual(j.decision);
    expect(io!.getBlock).toHaveBeenCalledWith({blockTag:"finalized"});
    expect(getLogs.mock.calls.map(([q])=>[q.fromBlock,q.toBlock])).toEqual([
      [r.blockNumber-20000n,r.blockNumber-1n],[r.blockNumber,r.blockNumber]]);
    expect(getLogs).toHaveBeenCalledWith(expect.objectContaining({address:diamond,args:{taskId:id},strict:true,
      event:expect.objectContaining({name:"TaskCompleted"})}));
  });
  it("refuses an unverified winning receipt and keeps an existing settlement bound to its transaction", async ()=>{
    const r=fixture("split-payout"),j=job();
    j.evidence!.submitBlock=String(r.blockNumber);
    j.finalizeTx=digest("dropped");
    const getLogs=vi.fn().mockResolvedValue([{transactionHash:r.transactionHash,blockNumber:r.blockNumber,blockHash:r.blockHash}]);
    const getTransactionReceipt=vi.fn(async ({hash}:{hash:Hash})=>{
      if (hash===j.finalizeTx) throw new TransactionReceiptNotFoundError({hash});
      return {...r,logs:r.logs.filter(l=>l.address.toLowerCase()!==ousd)};
    });
    const io={getBlock:async()=>({number:r.blockNumber}),getLogs,getTransactionReceipt} as unknown as Parameters<typeof settlement>[1];
    await expect(settlement(j,io)).rejects.toThrow("OUSD receipt");
    expect(j.cursor).toBeUndefined();
    j.settlement={...verifySettlement(j,r),tx:digest("archived settlement")};
    getTransactionReceipt.mockRejectedValue(new TransactionReceiptNotFoundError({hash:j.settlement.tx}));
    await expect(settlement(j,io)).rejects.toThrow();
    expect(getLogs).toHaveBeenCalledTimes(1);
    expect(getTransactionReceipt).toHaveBeenLastCalledWith({hash:j.settlement.tx});
  });
  it("proves both legs of the historical testnet partial and refuses missing, duplicated or misrouted refunds",()=>{
    const r=fixture("split-payout");
    expect(r.transactionHash).toBe("0xd63058f789d1865cd500d0f9db68952fd7eda8b30d754315de22974498af16a1");
    expect(verifySettlement(job(),r).transfers).toEqual([{role:"worker",recipient:worker,units:"700000"},{role:"buyer_refund",recipient:buyer,units:"300000"}]);
    for (const changes of [[],[transfer(worker,300000n)],[transfer(buyer,300001n)],[transfer(buyer,300000n),transfer(buyer,300000n)]]) {
      const logs=[...r.logs];logs.splice(2,1,...changes);
      expect(()=>verifySettlement(job(),{...r,logs})).toThrow();
    }
  });
  const units=(amount:bigint)=>encodeAbiParameters([{type:"uint256"}],[amount]);
  function stakeLog(name:"StakeReturned"|"StakeForfeited", amount=100000n, claimant:Address=worker, taskId:Hash=id) {
    return {address:diamond,topics:encodeEventTopics({abi:proofEvents,eventName:name,args:{taskId,worker:claimant}}),
      data:units(amount)} as unknown as TransactionReceipt["logs"][number];
  }
  function release(amount:bigint) {
    return {address:diamond,topics:encodeEventTopics({abi:proofEvents,eventName:"EscrowReleased",args:{taskId:id}}),
      data:units(amount)} as unknown as TransactionReceipt["logs"][number];
  }
  it("verifies the separate stake return on a partial award and excludes it from earnings",()=>{
    const r=fixture("split-payout"), j=job();
    j.workerStake={units:"100000",penaltyTo:"protocol"};
    const base=r.logs.filter(log=>log.topics[0]!==release(0n).topics[0]);
    const returned=stakeLog("StakeReturned"), paid=transfer(worker,100000n);
    const check=(...extra:typeof base)=>verifySettlement(j,{...r,logs:[...base,...extra]});
    expect(check(release(1100000n),returned,paid)).toMatchObject({units:"700000",transfers:[
      {role:"worker",units:"700000"},{role:"buyer_refund",units:"300000"},{role:"worker_stake_return",recipient:worker,units:"100000"}]});
    for (const bad of [[],[paid],[returned],[returned,returned,paid],[stakeLog("StakeForfeited"),paid],
      [stakeLog("StakeReturned",99999n),paid],[stakeLog("StakeReturned",100000n,buyer),paid],
      [stakeLog("StakeReturned",100000n,worker,projectId),paid],[returned,transfer(buyer,100000n)],
      [returned,paid,paid],[returned,paid,release(1000000n)]]) expect(()=>check(...bad)).toThrow();
  });
  it.each(["requester","protocol","project"] as const)("verifies a rejected worker's stake routed to the %s",route=>{
    const j=job(),r=fixture("split-payout");
    j.decision={...j.decision!,verdict:"reject",awardUnits:"0"};
    j.workerStake={units:"100000",penaltyTo:route==="protocol"?"protocol":"requester"};
    if (route==="project") j.project={...project,fundingTx:digest("fund")};
    const destination=route==="project"?pool:route==="protocol"?evaluator:buyer;
    const cancelled={address:diamond,topics:encodeEventTopics({abi:proofEvents,eventName:"TaskCancelled",args:{taskId:id,requester:buyer}}),
      data:units(1000000n)} as unknown as TransactionReceipt["logs"][number];
    const credit=(n:bigint)=>({address:diamond,topics:encodeEventTopics({abi:proofEvents,eventName:"ProjectRefunded",args:{taskId:id,projectId:77n}}),
      data:units(n)}) as unknown as TransactionReceipt["logs"][number];
    const logs=[release(1100000n),cancelled,transfer(j.project?.pool??buyer,1000000n),stakeLog("StakeForfeited"),transfer(destination,100000n)];
    if (j.project) logs.push(credit(1000000n),credit(100000n));
    const check=(proof:typeof logs,protocol?:Address)=>verifySettlement(j,{...r,logs:proof},undefined,protocol);
    expect(check(logs,evaluator)).toMatchObject({kind:"refund",units:"1000000",transfers:[
      {role:j.project?"project_refund":"buyer_refund"},{role:"worker_stake_forfeit",recipient:destination,units:"100000"}]});
    expect(()=>check(logs.slice(0,-1),evaluator)).toThrow();
    if (route==="protocol") expect(()=>check(logs,buyer)).toThrow();
  });
  it("matches project refunds to their token transfer and the correct pool credit, including a returned fee when a resolver changes the award",()=>{
    const r=fixture("split-payout"),j=job();
    j.project={...project,fundingTx:digest("funding")};j.agreement.evaluatorFeeBps=500;
    const credit=(units:bigint,projectId=77n)=>({address:diamond,topics:encodeEventTopics({abi:events,eventName:"ProjectRefunded",args:{taskId:id,projectId}}),
      data:encodeAbiParameters([{type:"uint256"}],[units])}) as unknown as TransactionReceipt["logs"][number];
    const logs=[...r.logs];logs.splice(2,1,transfer(pool,250000n),credit(250000n),transfer(pool,50000n),credit(50000n));
    const plan={verdict:"partial" as const,awards:[{worker:worker as Address,amount:700000n,rank:1}],feeToEvaluator:false};
    expect(verifySettlement(j,{...r,logs},plan).transfers?.map(l=>l.role)).toEqual(["worker","project_refund","returned_evaluator_fee"]);
    logs[3]=credit(250000n,78n);expect(()=>verifySettlement(j,{...r,logs},plan)).toThrow();
  });
  it("independently rechecks settled historical receipts and preserves their completion date",async()=>{
    const j=job(),r=fixture("split-payout"),full=verifySettlement(j,r),before=j.updated;
    j.phase="settled";j.settlement={...full,transfers:undefined};
    const read=vi.fn().mockResolvedValue(full),sign=vi.fn(),persist=vi.fn();
    const ports={settlement:read,relay:sign} as unknown as Ports;
    await advance(j,ports,persist);await advance(j,ports,persist);
    expect(j.settlement).toEqual(full);expect(j.completedAt).toBe(before);
    expect(read).toHaveBeenCalledTimes(1);expect(sign).not.toHaveBeenCalled();
  });
});
describe("verified public project membership",()=>{
  const funding=fixture("project-77-funding");
  const t={id:projectId,projectId:77,escrowTxHash:funding.transactionHash,taskVisibility:"public",submissionVisibility:"public",requester:buyer as Address,evaluator:evaluator as Address};
  const io:NonNullable<Parameters<typeof verifyPublicProject>[2]>={receipt:async()=>funding,membership:async()=>({project:{chainId,projectId:77,owner:project.owner},createdBy:project.creator,operator:null})};
  it("validates the live project 77 funding, creator, escrow and anonymous public membership",async()=>{
    expect(await verifyPublicProject(t,project,io)).toMatchObject({id:"77",pool,fundingTx:funding.transactionHash});
    await expect(verifyPublicProject(t,{...project,booked:1100000n,workerStake:100000n},io)).resolves.toMatchObject({id:"77"});
    for (const modified of [{...project,workerStake:100000n},{...project,booked:999999n},{...project,id:"78"},{...project,pool:worker as Address},{...project,creator:worker as Address}])
      await expect(verifyPublicProject(t,modified,io)).rejects.toThrow();
    await expect(verifyPublicProject({...t,taskVisibility:"private"},project,io)).rejects.toThrow();
    await expect(verifyPublicProject({...t,projectId:null},project,io)).rejects.toThrow();
    expect(()=>verifyProjectFunding(projectId,project,{...funding,logs:funding.logs.filter(l=>l.address!==ousd)})).toThrow();
  });
});
describe("native Taskmarket appeals",()=>{
  const resolver="0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const appealTx=digest("appeal");
  const appeal={status:"success",transactionHash:appealTx,logs:[
    {address:diamond,topics:encodeEventTopics({abi:events,eventName:"TaskAppealed",args:{taskId:id,appellant:worker}}),data:"0x"},
    {address:diamond,topics:encodeEventTopics({abi:events,eventName:"TaskDisputed",args:{taskId:id,disputeResolver:resolver}}),data:"0x"}]} as unknown as TransactionReceipt;
  it("checks both task events and identifies the first second the original award can settle by expiry",()=>{
    expect(appealRecord(id,appeal,20,30,53)).toMatchObject({resolver,appellant:worker,resolverDeadline:50,lapseEligibleAt:54,status:"open"});
    expect(appealRecord(id,appeal,20,0,1).resolverDeadline).toBe(20+72*3600);
    expect(()=>appealRecord(id,{...appeal,logs:appeal.logs.slice(1)},20,30,53)).toThrow();
    expect(resolvedBy(id,{to:worker,input:"0x"},true,54,54)).toBe("settled_unclassified");
    expect(resolvedBy(id,{to:worker,input:"0x"},false,54,54)).toBe("changed");
  });
  it("attributes the public pilot’s Tempo forwarder envelope to the diamond only when the forwarder was trusted",async()=>{
    const raw=JSON.parse(readFileSync(new URL("./testdata/split-payout.json",import.meta.url),"utf8"));
    const r=fixture("split-payout"),forwarder=vi.fn().mockResolvedValue(true);
    const inner=await settlementCall({calls:raw.calls},r,forwarder);
    expect(inner).toEqual({to:diamond,input:encodeFunctionData({abi:parseAbi(["function finalizeVerdict(bytes32)"]),functionName:"finalizeVerdict",args:[id]})});
    expect(forwarder).toHaveBeenCalledWith(raw.calls[0].to);
    expect(await settlementCall({calls:raw.calls},r,async()=>false)).toEqual({});
  });
  it("checks a full day of finalized appeal history in bounded consecutive pages after settlement",async()=>{
    // Mainnet K8MJDFBN's verdict and payment blocks span nine 20,000-block pages.
    const first=53983349n, last=54144544n;
    for (const status of [4,6]) {
      const j=job(), checks:Array<[bigint,bigint]>=[];
      const io={
        getBlock:async()=>({number:last}),
        getTransactionReceipt:async()=>({blockNumber:first}),
        getLogs:async({fromBlock,toBlock}:{fromBlock:bigint,toBlock:bigint})=>{
          checks.push([fromBlock,toBlock]);return [];
        },
      } as unknown as Parameters<typeof observeDispute>[2];
      for (let tick=1;tick<=3;tick++) {
        expect(await observeDispute(j,status,io)).toBe(tick<3);
        expect(checks).toHaveLength(tick*3);
      }
      let next=first;
      for (const [from,to] of checks) {
        expect(from).toBe(next);
        expect(to-from).toBeLessThan(20000n);
        next=to+1n;
      }
      expect(next).toBe(last+1n);
      expect(j.phase).toBe("appealing");
      expect(j.settlement).toBeUndefined();
    }
  });
  it("retries a failed appeal page and stops on a late appeal before considering payment",async()=>{
    const j=job(), starts:bigint[]=[];
    let retry=true;
    const io={
      getBlock:async()=>({number:100000n,timestamp:20n}),
      getTransactionReceipt:async({hash}:{hash:Hash})=>hash===appealTx?appeal:{blockNumber:1n},
      getLogs:async({fromBlock,event}:{fromBlock:bigint,event:{name:string}})=>{
        if (event.name!=="TaskAppealed") return [];
        starts.push(fromBlock);
        if (fromBlock===20001n && retry) {retry=false;throw new Error("RPC offline");}
        return fromBlock===40001n?[{transactionHash:appealTx,blockNumber:40001n,blockHash:digest("appealb")}]:[];
      },
      readContract:async({functionName}:{functionName:string})=>functionName==="getTaskTerms"?{resolutionWindowSecs:30}:{expiryTime:53n},
    } as unknown as Parameters<typeof observeDispute>[2];
    await expect(observeDispute(j,4,io)).rejects.toThrow("RPC offline");
    expect(j.disputeCursor).toBe("20001");
    expect(await observeDispute(j,4,io)).toBe(true);
    expect(starts).toEqual([1n,20001n,20001n,40001n]);
    expect(j.nativeDispute?.appealTx).toBe(appealTx);
    expect(j.phase).toBe("disputed");
    expect(j.settlement).toBeUndefined();
  });
  it("yields after one slow page or while a dispute is open",async()=>{
    for (const status of [4,9]) {
      const now=vi.spyOn(Date,"now").mockReturnValue(0);
      try {
        const j=job(),getLogs=vi.fn(async()=>{if(status===4)now.mockReturnValue(2000);return [];});
        const io={getBlock:async()=>({number:100000n}),getTransactionReceipt:async()=>({blockNumber:1n}),getLogs};
        expect(await observeDispute(j,status,io as unknown as Parameters<typeof observeDispute>[2])).toBe(true);
        expect(getLogs).toHaveBeenCalledTimes(1);
        expect(j.disputeCursor).toBe("20001");
      } finally { now.mockRestore(); }
    }
  });
  it("recovers an appeal and a lapsed dispute independently of polling interval and retains the original jury decision",async()=>{
    const j=job(),r=fixture("split-payout");
    const io={getTransactionReceipt:async({hash}:{hash:Hash})=>
      hash===appealTx?appeal:hash===r.transactionHash?r:{blockNumber:1n},
      getLogs:async({event}:{event:{name:string}})=>event.name==="TaskAppealed"?[{transactionHash:appealTx,blockNumber:10n,blockHash:digest("appealb")}]:
        event.name==="TaskCompleted"?[{transactionHash:r.transactionHash,blockNumber:30n,blockHash:digest("settledb")}]:[],
      readContract:async({functionName}:{functionName:string})=>functionName==="getTaskTerms"?{resolutionWindowSecs:30}:functionName==="getTask"?{expiryTime:53n}:
        {issued:true,evidenceHash:j.decision!.evidenceHash,verdictType:2,awards:[{worker,amount:700000n,rank:1}]},
      getTransaction:async()=>({to:diamond,input:encodeFunctionData({abi:events,functionName:"refundExpired",args:[id,0n]})}),
      getBlock:async({blockHash}:{blockHash:Hash})=>({number:50n,timestamp:blockHash===digest("appealb")?20n:54n})};
    await observeDispute(j,4,io as unknown as Parameters<typeof observeDispute>[2]);
    expect(j.nativeDispute).toMatchObject({status:"lapsed",resolutionAt:54,verdict:"partial",resolutionTx:r.transactionHash});
    expect(j.settlement?.transfers).toHaveLength(2);expect(j.decision?.awardUnits).toBe("700000");expect(j.phase).toBe("settled");
  });
});
