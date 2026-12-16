import {createPublicClient,http,parseAbi,parseEventLogs,decodeFunctionData,zeroAddress,type Hash,type TransactionReceipt} from "viem";
import {address,diamond,rpc,Review,type NativeDispute,type Job} from "./model.js";
import {verifyMinedSettlement,type SettlementPlan} from "./settlementProof.js";

const client = createPublicClient({transport:http(rpc)});
const abi = parseAbi([
  "event TaskAppealed(bytes32 indexed taskId,address indexed appellant)",
  "event TaskDisputed(bytes32 indexed taskId,address indexed disputeResolver)",
  "event TaskCompleted(bytes32 indexed taskId,address indexed requester,address indexed worker,uint256 workerPayment,uint256 platformFee)",
  "event TaskCancelled(bytes32 indexed taskId,address indexed requester,uint256 refundAmount)",
  "event EscrowReleased(bytes32 indexed taskId,uint256 amount)",
  "function resolveDispute(bytes32 taskId,uint8 verdictType,(address worker,uint256 amount,uint16 rank)[] awards)",
  "function refundExpired(bytes32 taskId,uint256 requesterAgentId)",
  "function getTask(bytes32) view returns ((bytes32 id,address requester,address worker,uint8 status,bytes4 mode,uint256 reward,uint256 expiryTime,uint256 stakeAmount,uint16 feeBps,bytes32 deliverable,uint8 rating,address hookContract,bool stakeRequired,uint16 stakeBps))",
  "function getTaskTerms(bytes32) view returns ((uint8 version,bool stakeRequired,uint16 stakeBps,uint8 penaltyTo,uint32 reviewWindowSecs,uint32 decisionWindowSecs,uint32 reopenExtensionSecs,uint8 releaseAllowed,uint16 releaseGraceBps,uint8 rejectOutcome,uint16 rejectFeeBps,uint8 maxRevisions,uint32 resolutionWindowSecs,uint32 acceptWindowSecs))",
  "function getTaskVerdict(bytes32) view returns ((bool issued,uint8 verdictType,uint16 score,uint16 confidence,bytes32[] criteriaFlags,bytes32 evidenceHash,(address worker,uint256 amount,uint16 rank)[] awards))",
]);
export function appealRecord(id:Hash,r:TransactionReceipt,timestamp:number,window:number,expiry:number):NativeDispute {
  const logs=r.logs.filter(l=>l.address.toLowerCase()===diamond.toLowerCase());
  const appealed=parseEventLogs({abi,eventName:"TaskAppealed",logs}).filter(l=>l.args.taskId===id);
  const disputed=parseEventLogs({abi,eventName:"TaskDisputed",logs}).filter(l=>l.args.taskId===id);
  if (r.status!=="success" || appealed.length!==1 || disputed.length!==1 || disputed[0].args.disputeResolver===zeroAddress)
    throw new Review("Taskmarket appeal receipt could not identify the appellant and resolver");
  // Revision 31 uses 72 hours when the task specifies the default. Lapse requires strict > for both clocks.
  const resolverDeadline=timestamp+(window || 72*3600);
  return {status:"open",appellant:address.parse(appealed[0].args.appellant),resolver:address.parse(disputed[0].args.disputeResolver),
    appealTx:r.transactionHash,appealedAt:timestamp,resolverDeadline,lapseEligibleAt:Math.max(resolverDeadline,expiry)+1};
}
const forwarderAbi=parseAbi([
  "function relay(address actor,uint256 payment,uint256 validBefore,bytes32 nonce,bytes data)",
  "function isTrustedForwarder(address actor) view returns (bool)",
  "event PaymentGatedCall(address indexed payer,address indexed target,bytes4 indexed selector,uint256 paymentAmount)",
]);
type Call = {to?: string|null; input?:Hash};
export async function settlementCall(tx:Call & {calls?:Call[]}, r:TransactionReceipt,
  trusted:(wallet:ReturnType<typeof address.parse>)=>Promise<boolean>):Promise<Call> {
  // Tempo transactions place the actual call in calls[]. Multiple inner calls cannot be attributed from a selector alone.
  const call=Array.isArray(tx.calls) ? (tx.calls.length===1 ? tx.calls[0] : {}) : tx;
  if (!call.to || !call.input || call.to.toLowerCase()===diamond.toLowerCase()) return call;
  let inner;
  try { inner=decodeFunctionData({abi:forwarderAbi,data:call.input}); } catch {return {};}
  if (inner.functionName!=="relay" || inner.args[1]!==0n) return {};
  const [actor,,,,data]=inner.args;
  const receipts=parseEventLogs({abi:forwarderAbi,eventName:"PaymentGatedCall",
    logs:r.logs.filter(l=>address.parse(l.address)===address.parse(call.to))});
  if (receipts.length!==1 || receipts[0].args.paymentAmount!==0n || address.parse(receipts[0].args.target)!==diamond.toLowerCase() ||
      address.parse(receipts[0].args.payer)!==address.parse(actor) || receipts[0].args.selector!==data.slice(0,10) ||
      !await trusted(address.parse(call.to))) return {};
  return {to:diamond,input:data};
}
export function resolvedBy(id:Hash,tx:Call,same:boolean,when:number,firstLapse:number):NativeDispute["status"] {
  // A forwarder or multisend need not expose the inner selector in its outer input.
  // A changed award or settlement before lapse still proves a resolver acted. Otherwise report only what was observed.
  if (tx.input && tx.to?.toLowerCase()===diamond.toLowerCase()) {
    try {
      const call=decodeFunctionData({abi,data:tx.input});
      if (call.args[0]===id && call.functionName==="refundExpired" && same && when>=firstLapse) return "lapsed";
      if (call.args[0]===id && call.functionName==="resolveDispute") return same?"upheld":"changed";
    } catch {}
  }
  return !same?"changed":when<firstLapse?"upheld":"settled_unclassified";
}
const types = ["approve","reject","partial"] as const;
export async function observeDispute(job:Job, status:number, io=client) {
  if (!job.evaluateTx || !job.decision || !job.evidence) return false;
  const tip = (await io.getBlock({blockTag:"finalized"})).number;
  let start=job.disputeCursor?BigInt(job.disputeCursor):(await io.getTransactionReceipt({hash:job.evaluateTx})).blockNumber;
  if (!job.nativeDispute) {
    if (start>tip) return status===9;
    // A one-day hold spans about nine log pages on Tempo. Once the market has
    // settled, catch up without waiting a whole worker tick between fast reads.
    // Stop at the first appeal and never advance past an unverified page.
    const readPage=async (fromBlock:bigint)=>{
      const end=tip<fromBlock+19999n?tip:fromBlock+19999n;
      const [appeal]=await io.getLogs({address:diamond,event:abi[0],args:{taskId:job.id},fromBlock,toBlock:end,strict:true});
      return {appeal,end};
    };
    const maxPages=status===4 || status===6 ? 3 : 1;
    const yieldAt=Date.now()+1000;
    let {appeal,end}=await readPage(start);
    for (let pages=1; !appeal && end<tip && pages<maxPages && Date.now()<yieldAt; pages++) {
      start=end+1n;
      job.disputeCursor=String(start);
      ({appeal,end}=await readPage(start));
    }
    if (!appeal) {
      if (end<tip) {job.disputeCursor=String(end+1n); return true;}
      // May observe a newer task state than the log provider; scan this range again on the next tick.
      return status===9;
    }
    const [r,block,terms,task]=await Promise.all([io.getTransactionReceipt({hash:appeal.transactionHash}),
      io.getBlock({blockHash:appeal.blockHash}),io.readContract({abi,address:diamond,functionName:"getTaskTerms",args:[job.id],blockNumber:appeal.blockNumber}),
      io.readContract({abi,address:diamond,functionName:"getTask",args:[job.id],blockNumber:appeal.blockNumber})]);
    job.nativeDispute=appealRecord(job.id,r,Number(block.timestamp),terms.resolutionWindowSecs,Number(task.expiryTime));
    start=appeal.blockNumber;
    job.disputeCursor=String(start);
  }
  job.phase="disputed";
  if (status===9 || start>tip) return true;
  const end=tip<start+19999n?tip:start+19999n;
  const filter={address:diamond,args:{taskId:job.id},fromBlock:start,toBlock:end,strict:true} as const;
  const [paid,cancelled,releases]=await Promise.all([io.getLogs({...filter,event:abi[2]}),io.getLogs({...filter,event:abi[3]}),io.getLogs({...filter,event:abi[4]})]);
  const terminal=paid[0] ?? cancelled[0] ?? releases.find(l=>l.args.amount===BigInt(job.agreement.rewardUnits)+BigInt(job.workerStake?.units??0));
  if (!terminal) {
    if (end<tip) job.disputeCursor=String(end+1n);
    return true;
  }
  const [r,tx,block,v]=await Promise.all([io.getTransactionReceipt({hash:terminal.transactionHash}),io.getTransaction({hash:terminal.transactionHash}),
    io.getBlock({blockHash:terminal.blockHash}),io.readContract({abi,address:diamond,functionName:"getTaskVerdict",args:[job.id],blockNumber:terminal.blockNumber})]);
  const verdict=types[v.verdictType];
  if (!v.issued || !verdict || v.evidenceHash!==job.decision.evidenceHash) throw new Review("Unverified dispute verdict or evidence commitment");
  const same=verdict===job.decision.verdict && (verdict==="reject" ? v.awards.length===0 :
    v.awards.length===1 && address.parse(v.awards[0].worker)===job.decision.worker && v.awards[0].rank===1 && String(v.awards[0].amount)===job.decision.awardUnits);
  const resolvedAt=Number(block.timestamp);
  const call=await settlementCall(tx,r,wallet=>io.readContract({abi:forwarderAbi,address:diamond,functionName:"isTrustedForwarder",
    args:[wallet],blockNumber:terminal.blockNumber}));
  const result=resolvedBy(job.id,call,same,resolvedAt,job.nativeDispute.lapseEligibleAt);
  const plan:SettlementPlan={verdict,awards:v.awards,feeToEvaluator:same};
  job.settlement=await verifyMinedSettlement(job,r,plan);
  job.nativeDispute={...job.nativeDispute,status:result,resolutionTx:r.transactionHash,resolutionAt:resolvedAt,verdict};
  job.phase="settled";
  return true;
}
