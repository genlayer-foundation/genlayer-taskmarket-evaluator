export {observeDispute} from "./nativeDisputes.js";
import {readProject} from "./projects.js";
import { proofEvents, verifyMinedSettlement } from "./settlementProof.js";
export { verifySettlement } from "./settlementProof.js";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import {
  createPublicClient,
  http,
  parseAbi,
  parseAbiItem,
  parseEventLogs,
  TransactionReceiptNotFoundError,
  toFunctionSelector,
  zeroAddress,
  zeroHash,
  formatUnits,
  type Hash,
  type Address,
} from "viem";
import { z } from "zod";
import {
  address,
  bountyMode,
  claimFileStatus,
  claimMode,
  chainId,
  cliNetwork,
  mainnet,
  diamond,
  rpc,
  api,
  hash,
  Review,
  type Job,
  type Decision,
  type Settlement,
  type RequesterResolution,
} from "./model.js";

const client = createPublicClient({ transport: http(rpc) });
const token = "0x20c0000000000000000000006a37da5c996874be";
const abi = parseAbi([
  "function getTaskTerms(bytes32) view returns ((uint8 version,bool stakeRequired,uint16 stakeBps,uint8 penaltyTo,uint32 reviewWindowSecs,uint32 decisionWindowSecs,uint32 reopenExtensionSecs,uint8 releaseAllowed,uint16 releaseGraceBps,uint8 rejectOutcome,uint16 rejectFeeBps,uint8 maxRevisions,uint32 resolutionWindowSecs,uint32 acceptWindowSecs))",
  "function minAppealWindowSecs() view returns (uint32)",
  "function diamondVersion() view returns (uint256)",
  "function facetAddress(bytes4) view returns (address)",
  "function getTaskClock(bytes32) view returns ((uint64 deliveredAt,uint64 decisionStartAt,uint8 revisionsUsed,uint64 revisionDueAt))",
  "function taskActiveSubmissionCount(bytes32) view returns (uint256)",
  "function taskRejectedWorkers(bytes32,address) view returns (bool)",
  "function getTask(bytes32) view returns ((bytes32 id,address requester,address worker,uint8 status,bytes4 mode,uint256 reward,uint256 expiryTime,uint256 stakeAmount,uint16 feeBps,bytes32 deliverable,uint8 rating,address hookContract,bool stakeRequired,uint16 stakeBps))",
  "function getTaskEvaluatorConfig(bytes32) view returns ((address evaluator,uint256 evaluatorStake,uint16 evaluatorFeeBps,uint32 evaluationWindow,uint32 appealWindow,address disputeResolver))",
  "function getTaskHooksV2(bytes32) view returns ((address hook,uint32 capabilities,uint16 minDiamondVersion,bool transforming,bytes32 configHash,bytes32 codehash,uint32 callRoles)[])",
  "function getTaskVerdict(bytes32) view returns ((bool issued,uint8 verdictType,uint16 score,uint16 confidence,bytes32[] criteriaFlags,bytes32 evidenceHash,(address worker,uint256 amount,uint16 rank)[] awards))",
]);
const events = parseAbi([
  "event TaskSubmitted(bytes32 indexed taskId,address indexed worker,bytes32 deliverable)",
  "event TaskEvaluated(bytes32 indexed taskId,address indexed evaluator,uint8 verdictType,uint16 score)",
  "event TaskCompleted(bytes32 indexed taskId,address indexed requester,address indexed worker,uint256 workerPayment,uint256 platformFee)",
  "event TaskCancelled(bytes32 indexed taskId,address indexed requester,uint256 refundAmount)",
  "event Transfer(address indexed from,address indexed to,uint256 value)",
  "event EvaluatorTimedOut(bytes32 indexed taskId,address indexed evaluator,uint256 forfeitedStake)",
  "event DeliveryRejected(bytes32 indexed taskId,address indexed worker,uint256 rejectFee,uint256 stakeForfeited)",
  "event TaskExpired(bytes32 indexed taskId,address indexed requester,uint256 refundAmount)",
]);
const at = { abi, address: diamond } as const;
export class DiscoveryUnavailable extends Error {
  constructor() { super("Taskmarket network discovery is unavailable"); }
}
export async function readNetworkInfo(fetcher: typeof fetch = fetch) {
  return fetcher(new URL("/trpc/network.info", api), {
    signal: AbortSignal.timeout(15000),
  }).catch(() => undefined).then(async (res) => {
    if (!res || res.status === 429 || res.status >= 500) return null;
    if (!res.ok) throw new Error("Taskmarket network information rejected");
    return z
      .object({
        result: z.object({
          data: z.object({
            chains: z.array(
              z.object({
                chainId: z.number(),
                contractAddress: address,
                tokenAddress: address,
                paymentMethod: z.string(),
                tokenSymbol: z.string(),
              }),
            ),
          }),
        }),
      })
      .parse(await res.json())
      .result.data.chains.find((c) => c.chainId === chainId);
  });
}
// Both evaluate and finalizeVerdict must resolve to the reviewed deployment.
const evaluator32: Record<number, string> = {
  4217: "0xa9b325c4baa21ea9e3f07ba8f8cb794a99485e59",
  42431: "0x23d91993e55c66e566b47852adbda8088c1aaeea",
};
const evaluator34: Record<number, string> = {
  4217: "0x8b341ad9ee9c006bf85ad2a66046ff809783bff5",
  42431: "0x3763ae8e6f64ef7d0ed1e181c0ebbf911eaa0b4a",
};
// Revision 35 moves timeout handling into a separate facet. Discovery still
// requires EvaluatorAssigned and each verdict checks the evaluator of record.
const evaluator35: Record<number, string> = {
  4217: "0x78cb9c3a969edfa7b461b073786dad9c76381ead",
  42431: "0xf2415b849a379f42e20ce43d66f5fc2d67d22114",
};

function verifyRevision(revision: bigint) {
  if (revision === 35n) return evaluator35;
  if (revision === 34n) return evaluator34;
  if (revision === 32n || revision === 33n) return evaluator32;
  if (revision === 31n) return null;
  throw new Error("Unsupported Taskmarket contract revision " + revision);
}

export function verifyEvaluatorFacets(network: number, revision: bigint, facets: readonly Address[]) {
  const pins = verifyRevision(revision);
  if ((network !== 4217 && network !== 42431) || facets.length !== 2 || facets.includes(zeroAddress) ||
      (pins && facets.some(f => f.toLowerCase() !== pins[network])))
    throw new Error("Unexpected Taskmarket evaluator contracts on chain " + network);
}

async function evaluatorDeployment(blockTag: "latest" | "finalized") {
  const {number:blockNumber} = await client.getBlock({blockTag,includeTransactions:false});
  const [network, revision, ...facets] = await Promise.all([
    client.getChainId(),
    client.readContract({ ...at, blockNumber, functionName: "diamondVersion" }),
    ...[
      "evaluate(bytes32,uint8,uint16,uint16,bytes32,(address,uint256,uint16)[])",
      "finalizeVerdict(bytes32)",
    ].map((sig) =>
      client.readContract({ ...at, blockNumber, functionName: "facetAddress", args: [toFunctionSelector(sig)] }),
    ),
  ]);
  return {network,revision,facets};
}

function verifyDeployment({network,revision,facets}: Awaited<ReturnType<typeof evaluatorDeployment>>) {
  if (network !== chainId) throw new Error("Unexpected Tempo chain " + network);
  verifyEvaluatorFacets(network, revision, facets);
}

// Assignment logs can keep advancing even when state() rejects every task.
// Only a coherent onchain read can change the last verified readiness state.
export function watchEvaluatorDeployment(
  report: (state: "waiting-for-taskmarket" | "ready") => void,
  read = () => evaluatorDeployment("finalized"),
) {
  let ready = true; // Installed only after successful startup preflight.
  return async () => {
    const deployment = await read();
    let compatible = true;
    try { verifyDeployment(deployment); }
    catch { compatible = false; }
    if (compatible === ready) return;
    report(compatible ? "ready" : "waiting-for-taskmarket");
    ready = compatible;
  };
}

export async function preflight() {
  const [config, deployment] = await Promise.all([readNetworkInfo(),evaluatorDeployment("latest")]);
  verifyDeployment(deployment);
  const {network,revision,facets} = deployment;
  if (config === null) throw new DiscoveryUnavailable();
  if (
    config?.contractAddress !== diamond.toLowerCase() ||
    config.tokenAddress !== token ||
    config.tokenSymbol !== "OUSD" ||
    config.paymentMethod !== "mpp-tempo"
  )
    throw new Error("Incompatible Tempo deployment");
  return {
    network,
    revision: Number(revision),
    diamond,
    token,
    evaluateFacet: facets[0],
    finalizeFacet: facets[1],
  };
}
export async function finalizedHeight() {
  return (await client.getBlock({blockTag:"finalized", includeTransactions:false})).number;
}

export async function assignedTasks(wallet: Address, fromBlock: bigint, toBlock: bigint) {
  const logs = await client.getLogs({address:diamond,
    event:parseAbiItem("event EvaluatorAssigned(bytes32 indexed taskId,address indexed evaluator,uint256 stakeAmount)"),
    args:{evaluator:wallet}, fromBlock, toBlock, strict:true});
  return logs.map(log => log.args.taskId);
}

export function minimumAppealSeconds() {
  return client.readContract({ ...at, functionName: "minAppealWindowSecs" });
}
export async function state(id: Hash, blockTag: "latest" | "finalized" = "latest") {
  const block = await client.getBlock({blockTag});
  const ctx = { ...at, args: [id], blockNumber: block.number } as const;
  const [task, config, verdict, hooks, revision] = await Promise.all([
    client.readContract({ ...ctx, functionName: "getTask" }),
    client.readContract({ ...ctx, functionName: "getTaskEvaluatorConfig" }),
    client.readContract({ ...ctx, functionName: "getTaskVerdict" }),
    client.readContract({ ...ctx, functionName: "getTaskHooksV2" }),
    client.readContract({ ...at, blockNumber:block.number, functionName:"diamondVersion" }),
  ]);
  verifyRevision(revision);
  let contest: {count: bigint; deadline: number; block: bigint} | undefined;
  if (task.mode === bountyMode) {
    const [clock,count] = await Promise.all([
      client.readContract({...ctx,functionName:"getTaskClock"}),
      client.readContract({...ctx,functionName:"taskActiveSubmissionCount"}),
    ]);
    const start = clock.decisionStartAt > task.expiryTime ? clock.decisionStartAt : task.expiryTime;
    contest = {count, deadline:Number(start + BigInt(config.evaluationWindow)) * 1000, block:block.number};
  }
  const stake = task.mode === claimMode ? task.stakeAmount : 0n;
  const [project, terms] = await Promise.all([
    readProject(id,block.number,task.reward,stake),
    stake > 0n ? client.readContract({...ctx,functionName:"getTaskTerms"}) : undefined,
  ]);
  if (terms && terms.penaltyTo !== 0 && terms.penaltyTo !== 1) throw new Review("Unknown worker stake recipient");
  const workerStake:Job["workerStake"] = terms
    ? {units:String(stake), penaltyTo:terms.penaltyTo === 0 ? "requester" : "protocol"} : undefined;
  return {
    ...(workerStake && {workerStake}),
    ...(project && {project}),
    ...(contest && {contest}),
    task,
    config,
    verdict,
    transformingHook: hooks.some((h) => h.transforming),
    now: Number(block.timestamp) * 1000,
  };
}
export function rejectedWorker(id: Hash, worker: Address, blockNumber: bigint) {
  return client.readContract({...at, functionName:"taskRejectedWorkers", args:[id,worker], blockNumber});
}
export type MarketState = Awaited<ReturnType<typeof state>>;
export function matches(d: Decision, v: MarketState["verdict"]) {
  const wanted =
    d.verdict === "reject" ? [] : [{ worker: d.worker, amount: BigInt(d.awardUnits), rank: 1 }];
  return (
    v.issued &&
    v.evidenceHash === d.evidenceHash &&
    v.verdictType === ["approve", "reject", "partial"].indexOf(d.verdict) &&
    v.score === d.score &&
    v.confidence === d.confidence &&
    v.awards.length === wanted.length &&
    wanted.every(
      (a, i) =>
        v.awards[i].worker.toLowerCase() === a.worker &&
        v.awards[i].amount === a.amount &&
        v.awards[i].rank === a.rank,
    )
  );
}
async function receipt(tx: Hash) {
  const r = await client.getTransactionReceipt({ hash: tx });
  if (r.status !== "success") throw new Review("Tempo transaction reverted: " + tx);
  return r;
}
// A relative deadline in the brief can start before the worker claims or submits.
export async function verifiedPosting(id: Hash, requester: Address, mode: Hash, tx: Hash, io = client) {
  const receipt = await io.getTransactionReceipt({hash:tx});
  const creations = parseEventLogs({
    abi:parseAbi(["event TaskCreated(bytes32 indexed taskId,address indexed requester,uint256 reward,bytes4 indexed mode,uint256 expiryTime,bool stakeRequired,uint16 stakeBps)"]),
    logs:receipt.logs.filter(log => log.address.toLowerCase() === diamond.toLowerCase()),
  }).filter(log => log.args.taskId === id && address.parse(log.args.requester) === requester && log.args.mode === mode);
  if (receipt.status !== "success" || receipt.transactionHash !== tx || creations.length !== 1)
    return; // A funding or top-up transaction alone does not establish when the task was posted.
  const block = await io.getBlock({blockHash:receipt.blockHash});
  return {tx, at:new Date(Number(block.timestamp) * 1000).toISOString()};
}

export async function deadlineFromTransaction(tx: Hash, windowSeconds: number) {
  const r = await receipt(tx);
  const block = await client.getBlock({ blockHash: r.blockHash });
  return (Number(block.timestamp) + windowSeconds) * 1000;
}
export async function submissionBlock(tx: Hash, id: Hash, worker: Address, deliverable: Hash) {
  const r = await receipt(tx);
  const logs = parseEventLogs({
    abi: events,
    eventName: "TaskSubmitted",
    logs: r.logs.filter((l) => l.address.toLowerCase() === diamond.toLowerCase()),
  });
  if (
    !logs.some(
      (l) =>
        l.args.taskId === id &&
        l.args.worker.toLowerCase() === worker &&
        l.args.deliverable === deliverable,
    )
  )
    throw new Review("Submission receipt does not bind this task, worker and deliverable");
  return r.blockNumber;
}
// A buyer can reject directly after an evaluator timeout. Keep that decision separate from the jury.
export function verifyRequesterRejection(job: Job, timeout: Awaited<ReturnType<typeof receipt>>,
  rejection: Awaited<ReturnType<typeof receipt>>): RequesterResolution {
  const e = job.evidence;
  if (!e || e.chainId !== chainId || e.diamond.toLowerCase() !== diamond.toLowerCase() ||
      job.decision || job.scenario || job.phase !== "review" || job.judgments.length !== job.agreement.milestones.length ||
      !job.judgments.every(j => j.tx && j.contract && j.result?.success) ||
      !job.judgments.some(j => j.result?.verdict === "needs_review"))
    throw new Review("Expected a held job with finalized jury evidence and no payment decision");
  if (timeout.status !== "success" || rejection.status !== "success" ||
      timeout.blockNumber < BigInt(e.submitBlock) || timeout.blockNumber > rejection.blockNumber ||
      (timeout.blockNumber === rejection.blockNumber && timeout.transactionIndex >= rejection.transactionIndex))
    throw new Review("Expected a successful evaluator timeout followed by a requester rejection");
  const fromDiamond = (r: typeof timeout) => r.logs.filter(l => l.address.toLowerCase() === diamond.toLowerCase());
  const timedOut = parseEventLogs({ abi: events, eventName: "EvaluatorTimedOut", logs: fromDiamond(timeout) })
    .find(l => l.args.taskId === job.id && l.args.evaluator.toLowerCase() === e.evaluator && l.args.forfeitedStake === 0n);
  const logs = fromDiamond(rejection);
  const rejected = parseEventLogs({ abi: events, eventName: "DeliveryRejected", logs })
    .find(l => l.args.taskId === job.id && l.args.worker.toLowerCase() === e.worker && l.args.stakeForfeited === 0n);
  const refunded = parseEventLogs({ abi: events, eventName: "TaskExpired", logs })
    .find(l => l.args.taskId === job.id && l.args.requester.toLowerCase() === e.requester);
  if (!timedOut || !rejected || !refunded || rejected.args.rejectFee + refunded.args.refundAmount !== BigInt(job.agreement.rewardUnits))
    throw new Review("Tempo receipts do not identify this task, both parties and the full escrow");
  const transfers = parseEventLogs({ abi: events, eventName: "Transfer",
    logs: rejection.logs.filter(l => l.address.toLowerCase() === token) });
  const stake = BigInt(job.workerStake?.units ?? 0);
  const returned = parseEventLogs({abi:proofEvents,eventName:"StakeReturned",logs});
  const forfeited = parseEventLogs({abi:proofEvents,eventName:"StakeForfeited",logs});
  if (forfeited.length || returned.length !== Number(stake > 0n) || returned.some(({args}) =>
      args.taskId !== job.id || address.parse(args.worker) !== e.worker || args.stakeAmount !== stake))
    throw new Review("Worker stake return differs from the original claim");
  const outgoing = transfers.filter(l => address.parse(l.args.from) === diamond.toLowerCase());
  for (const [to, units] of [[e.requester,refunded.args.refundAmount],[e.worker,rejected.args.rejectFee],[e.worker,stake]] as const) {
    if (!units) continue;
    const index = outgoing.findIndex(l => address.parse(l.args.to) === to && l.args.value === units);
    if (index < 0) throw new Review("Missing OUSD transfer for the requester refund, rejection fee or stake");
    outgoing.splice(index,1);
  }
  if (outgoing.length) throw new Review("Unexpected outgoing OUSD transfer in requester rejection");
  return { timeoutTx: timeout.transactionHash, tx: rejection.transactionHash, block: String(rejection.blockNumber),
    ...(stake > 0n && {workerStakeReturnUnits:String(stake)}),
    refundUnits: String(refunded.args.refundAmount), workerFeeUnits: String(rejected.args.rejectFee) };
}

export async function requesterRejection(job: Job, timeoutTx: Hash, rejectionTx: Hash) {
  const [timeout, rejection, s] = await Promise.all([receipt(timeoutTx), receipt(rejectionTx), state(job.id)]);
  if (s.task.id !== job.id || s.task.status !== 5 || s.task.reward !== 0n || s.verdict.issued || s.config.evaluator !== zeroAddress)
    throw new Review("Taskmarket has not closed the task after removing its evaluator");
  return verifyRequesterRejection(job, timeout, rejection);
}

export function canCheckExternalPayment(job: Job) {
  // A local ranking may survive the cutoff even when Tempo never accepted the award.
  const closedBounty = job.phase === "window_closed" && job.agreement.mode === "bounty";
  if ((!closedBounty && (job.phase !== "review" || job.decision)) || job.evaluateTx || job.scenario ||
      job.finalizeTx || job.settlement || job.requesterResolution || job.marketAppeal || job.nativeDispute ||
      job.agreement.evaluatorFeeBps !== 0) return false;
  if (!job.evidence) return job.agreement.mode !== "bounty" && !job.bountyEntries && !job.judgments.length &&
    !job.project && !job.workerStake && !!claimFileStatus(job.message);
  const deadline = job.bountyDeadline;
  return job.agreement.mode !== "bounty" || (!!job.bountyEntries?.length && deadline !== undefined &&
    Number.isSafeInteger(deadline) && deadline > 0 && Date.now() > deadline);
}

// Taskmarket omits the expiry hash from the award list. Narrow the historical
// search to one bounded log query. A missing archive read never proves a refund.
export async function locateBountyExpiry(id:Hash, fromBlock:bigint, toBlock:bigint, io=client) {
  if (fromBlock > toBlock) return;
  while (toBlock-fromBlock >= 8192n) {
    const mid = (fromBlock+toBlock)/2n;
    const task = await io.readContract({...at,functionName:"getTask",args:[id],blockNumber:mid});
    if (task.id !== id || task.mode !== bountyMode) return;
    if (task.status === 5) toBlock = mid;
    else fromBlock = mid+1n;
  }
  const logs = await io.getLogs({address:diamond,event:events[7],args:{taskId:id},fromBlock,toBlock,strict:true});
  if (logs.length !== 1) return;
  const {transactionHash,blockNumber,blockHash} = logs[0];
  return {transactionHash,blockNumber,blockHash};
}

const paymentReads = {state,receipt,finalizedHeight,expiry:locateBountyExpiry,
  priorEvaluator:async (id:Hash, blockNumber:bigint) => {
    const ctx = {...at,args:[id],blockNumber} as const;
    const [config,verdict] = await Promise.all([
      client.readContract({...ctx,functionName:"getTaskEvaluatorConfig"}),
      client.readContract({...ctx,functionName:"getTaskVerdict"}),
    ]);
    return {evaluator:config.evaluator,issued:verdict.issued};
  },
  block:async (blockNumber:bigint) => {
    const {hash,timestamp} = await client.getBlock({blockNumber});
    return {hash,timestamp};
  }};

// A TaskExpired refund is distinct from a rejection. Require the exact full
// return to the original buyer, with no onchain verdict, stake or project pool.
async function externalExpiry(job:Job, io:typeof paymentReads) {
  const e=job.evidence!;
  if (job.agreement.mode !== "bounty" || job.project || job.workerStake || e.chainId !== chainId ||
      e.taskId !== job.id || e.diamond.toLowerCase() !== diamond.toLowerCase()) return;
  const s=await io.state(job.id,"finalized");
  if (s.task.id !== job.id || s.task.mode !== bountyMode || s.task.status !== 5 ||
      s.task.reward !== 0n || s.task.stakeAmount !== 0n || s.task.worker !== zeroAddress ||
      s.verdict.issued || s.config.evaluator !== zeroAddress || s.project ||
      address.parse(s.task.requester) !== e.requester) return;
  const from=BigInt(e.submitBlock), tip=await io.finalizedHeight();
  const log=await io.expiry(job.id,from,tip);
  if (!log || log.blockNumber < from || log.blockNumber > tip) return;
  const [r,block]=await Promise.all([io.receipt(log.transactionHash),io.block(log.blockNumber)]);
  const time=Number(block.timestamp)*1000;
  if (r.status !== "success" || r.transactionHash !== log.transactionHash || r.blockNumber !== log.blockNumber ||
      r.blockHash !== log.blockHash || r.blockHash !== block.hash || time <= job.bountyDeadline!) return;
  const logs=r.logs.filter(l=>l.address.toLowerCase()===diamond.toLowerCase());
  const expired=parseEventLogs({abi:events,eventName:"TaskExpired",logs});
  const released=parseEventLogs({abi:proofEvents,eventName:"EscrowReleased",logs});
  const outgoing=parseEventLogs({abi:proofEvents,eventName:"Transfer",logs:r.logs.filter(l=>l.address.toLowerCase()===token)})
    .filter(l=>l.args.from.toLowerCase()===diamond.toLowerCase());
  const units=job.agreement.rewardUnits, amount=BigInt(units);
  if (expired.length !== 1 || expired[0].args.taskId !== job.id || address.parse(expired[0].args.requester) !== e.requester ||
      expired[0].args.refundAmount !== amount || released.length !== 1 || released[0].args.taskId !== job.id ||
      released[0].args.amount !== amount || outgoing.length !== 1 || outgoing[0].args.value !== amount ||
      address.parse(outgoing[0].args.to) !== e.requester || parseEventLogs({abi:proofEvents,eventName:"TaskCompleted",logs}).length) return;
  const settlement:Settlement={tx:r.transactionHash,block:String(r.blockNumber),recipient:e.requester,kind:"refund",units,
    transfers:[{role:"buyer_refund",recipient:e.requester,units}]};
  return {settlement,completedAt:new Date(time).toISOString()};
}

type ClaimBinding = {
  evaluator: Address;
  submission: (id:Hash, worker:Address, deliverable:Hash) => Promise<{submitTxHash:Hash}>;
};

// File collection can stop before the journal has evidence. For an independent
// payment, bind the original delivery to Tempo without fetching the files again.
async function fileHoldBinding(job:Job, s:MarketState, paidBlock:bigint, source:ClaimBinding, io:typeof paymentReads) {
  const {task}=s;
  const evaluator=address.parse(source.evaluator), worker=address.parse(task.worker), requester=address.parse(task.requester);
  if (s.project || s.transformingHook || task.stakeRequired || task.stakeAmount !== 0n ||
      task.feeBps !== 0 || task.reward !== BigInt(job.agreement.rewardUnits) || task.deliverable === zeroHash ||
      new Set([evaluator,worker,requester,zeroAddress]).size !== 4) return;
  const {submitTxHash}=await source.submission(job.id,worker,task.deliverable);
  const sent=await io.receipt(submitTxHash);
  if (sent.status !== "success" || sent.transactionHash !== submitTxHash || sent.blockNumber >= paidBlock) return;
  const deliveries=parseEventLogs({abi:events,eventName:"TaskSubmitted",
    logs:sent.logs.filter(l=>l.address.toLowerCase()===diamond.toLowerCase())});
  if (!deliveries.some(({args})=>args.taskId===job.id && address.parse(args.worker)===worker &&
      args.deliverable===task.deliverable)) return;
  const [block,original,prior]=await Promise.all([
    io.block(sent.blockNumber),io.priorEvaluator(job.id,sent.blockNumber),io.priorEvaluator(job.id,paidBlock-1n),
  ]);
  if (block.hash!==sent.blockHash || address.parse(original.evaluator)!==evaluator || original.issued ||
      prior.evaluator!==zeroAddress || prior.issued) return;
  return {chainId,diamond,taskId:job.id,requester,worker,evaluator,submitBlock:String(sent.blockNumber)} as const;
}

// Use the index only as a receipt locator. The finalized task and the original
// submissions identify the recipient, independently of any jury score.
export async function externalSettlement(job: Job, lookup: (id: string) => Promise<Hash | "expired" | undefined>,
  io=paymentReads, claim?:ClaimBinding) {
  if (!canCheckExternalPayment(job) || (!job.evidence && !claim)) return;
  const tx = await lookup(job.id);
  if (!tx) return;
  if (tx === "expired") return job.evidence && externalExpiry(job,io);
  const [s, r, tip] = await Promise.all([io.state(job.id,"finalized"),io.receipt(tx),io.finalizedHeight()]);
  const bounty = job.agreement.mode === "bounty";
  if (s.task.id !== job.id || s.task.status !== 4 || s.task.mode !== (bounty ? bountyMode : claimMode) ||
      s.verdict.issued || s.config.evaluator !== zeroAddress || r.transactionHash !== tx || r.blockNumber > tip) return;
  const evidence = job.evidence ?? (claim && await fileHoldBinding(job,s,r.blockNumber,claim,io));
  if (!evidence || address.parse(s.task.requester) !== evidence.requester) return;
  const worker = address.parse(s.task.worker);
  // The first entry supplies common task evidence. It need not be the paid entry.
  const entry = bounty ? job.bountyEntries?.find(e => e.worker === worker &&
    e.taskId === job.id && e.requester === evidence.requester && e.evaluator === evidence.evaluator &&
    job.judgments.some(j => j.entryTx === e.submitTx)) : evidence;
  if (!entry || entry.worker !== worker || r.blockNumber < BigInt(entry.submitBlock)) return;
  const block = await io.block(r.blockNumber);
  const paidAt = Number(block.timestamp)*1000;
  // The post-payment Taskmarket clock may have reset. Preserve the enrolled cutoff.
  if (block.hash !== r.blockHash || (bounty && paidAt <= job.bountyDeadline!)) return;
  if (job.phase === "window_closed") {
    // A locally selected winner can differ from the paid entrant. Establish
    // that the evaluator was already removed before the payment block.
    if (r.blockNumber <= 0n || job.project || s.project || job.workerStake) return;
    const prior = await io.priorEvaluator(job.id,r.blockNumber-1n);
    if (prior.evaluator !== zeroAddress || prior.issued) return;
  }
  const settlement = await verifyMinedSettlement({...job,evidence},r,{verdict:"approve",feeToEvaluator:false,
    awards:[{worker,amount:BigInt(job.agreement.rewardUnits),rank:1}]});
  return {settlement, completedAt:new Date(paidAt).toISOString()};
}

export async function recoverVerdict(job: Job) {
  const fromBlock = BigInt(job.verdictCursor ?? job.evidence!.submitBlock);
  const tip = await client.getBlockNumber();
  if (fromBlock > tip) return;
  const toBlock = tip < fromBlock + 19999n ? tip : fromBlock + 19999n;
  const logs = await client.getLogs({
    address: diamond,
    event: events[1],
    args: { taskId: job.id, evaluator: job.evidence!.evaluator },
    fromBlock,
    toBlock,
  });
  if (logs.length) return logs[0].transactionHash;
  job.verdictCursor = String(toBlock + 1n);
}
export async function verifySent(tx: Hash) {
  try {
    await receipt(tx);
  } catch (err) {
    if (!(err instanceof TransactionReceiptNotFoundError)) throw err;
  }
}
export async function settlement(job: Job, io = client): Promise<Settlement | undefined> {
  const known = job.settlement?.tx ?? job.finalizeTx;
  const tip = (await io.getBlock({blockTag:"finalized"})).number;
  if (known) {
    const r = await io.getTransactionReceipt({hash:known}).catch(error => {
      if (!job.settlement && error instanceof TransactionReceiptNotFoundError) return undefined;
      throw error;
    });
    if (r) {
      if (r.transactionHash !== known) throw new Review("Tempo receipt has a different transaction hash");
      if (r.status === "success" || job.settlement) {
        if (r.blockNumber > tip) return;
        return verifyMinedSettlement(job, r);
      }
    }
    // finalizeTx records our attempt. Another finalizer can win even if ours reverts or disappears.
  }
  // Another actor can finalize. Search bounded windows from the verified submission and resume the cursor.
  const fromBlock = BigInt(job.cursor ?? job.evidence!.submitBlock);
  if (fromBlock > tip) return;
  const toBlock = tip < fromBlock + 19999n ? tip : fromBlock + 19999n;
  const event =
    job.decision!.verdict === "reject"
      ? parseAbiItem(
          "event TaskCancelled(bytes32 indexed taskId,address indexed requester,uint256 refundAmount)",
        )
      : parseAbiItem(
          "event TaskCompleted(bytes32 indexed taskId,address indexed requester,address indexed worker,uint256 workerPayment,uint256 platformFee)",
        );
  const search = (fromBlock:bigint, toBlock:bigint) => io.getLogs({
    address: diamond,
    event,
    args: { taskId: job.id },
    fromBlock,
    toBlock,
    strict: true,
  });
  // A bounty can start hundreds of thousands of blocks before another actor
  // finalizes it. Probe the latest finalized range once, without skipping any
  // history or moving the cursor if the receipt fails verification.
  const recent = job.cursor === undefined && tip - fromBlock >= 40_000n
    ? await search(tip - 19_999n,tip).catch(() => [])
    : [];
  const log = recent[0] ?? (await search(fromBlock,toBlock))[0];
  if (log) {
    const [start,end] = recent.length ? [tip - 19_999n,tip] : [fromBlock,toBlock];
    const r = await io.getTransactionReceipt({hash:log.transactionHash});
    if (r.transactionHash !== log.transactionHash || r.blockHash !== log.blockHash ||
        r.blockNumber !== log.blockNumber || r.blockNumber < start || r.blockNumber > end)
      throw new Review("Tempo receipt differs from the finalized settlement event");
    return verifyMinedSettlement(job, r);
  }
  job.cursor = String(toBlock + 1n);
}

// RFC 9562 name-based UUID for Taskmarket's idempotency header. A retry must recover the same request.
export function operationId(name: string) {
  const namespace = Buffer.from("6ba7b8119dad11d180b400c04fd430c8", "hex");
  const bytes = createHash("sha1")
    .update(namespace)
    .update("urn:genlayer:taskmarket:" + (mainnet ? "mainnet:" : "moderato:") + name)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 0x50;
  bytes[8] = (bytes[8] & 63) | 0x80;
  const id = bytes.toString("hex");
  return [id.slice(0, 8), id.slice(8, 12), id.slice(12, 16), id.slice(16, 20), id.slice(20)].join("-");
}
const run = promisify(execFile);
// Keep only known classifications. The CLI's raw message can include private request details.
export function cliFailureCode(stderr: string, evaluate: boolean): string {
  try {
    const e = JSON.parse(stderr);
    const reason = e.reason ?? e.taskmarket?.reason ?? e.code;
    if (evaluate && reason === "task_requirement_not_met") {
      const failures = e.requirements ?? e.taskmarket?.requirements;
      const failedTap = Array.isArray(failures) && failures.some(r =>
        r?.id === "tap:identity:verified" && r.kind === "verifier" && r.reason === "verification_failed");
      const payeeMessage = typeof e.error === "string" &&
        e.error.includes("This task pays only TAP Verified wallets, and a payee is not verified now");
      if (failedTap || payeeMessage) return "payee_tap_required";
    }
    if (typeof reason === "string" && /^[a-z0-9_]+$/i.test(reason)) return reason;
    if (Number.isInteger(e.status)) return "HTTP " + e.status;
  } catch { /* No structured CLI response. */ }
  return "unavailable";
}

export async function cli(
  args: string[],
  key?: string,
  home = process.env.TASKMARKET_HOME,
): Promise<unknown> {
  // The CLI exports its manifest, but its dist directory is private.
  const load = createRequire(import.meta.url);
  const manifest = load.resolve("@lucid-agents/taskmarket/package.json");
  const executable = resolve(dirname(manifest), load(manifest).bin.taskmarket);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TASKMARKET_HOME: home,
    TASKMARKET_API_URL: api,
    TASKMARKET_NETWORK: cliNetwork,
    TASKMARKET_IDEMPOTENCY_KEY: key ? operationId(key) : undefined,
  };
  delete env.GENLAYER_PRIVATE_KEY;
  try {
    const { stdout } = await run(process.execPath, [executable, "--network", cliNetwork, ...args], {
      env,
      timeout: 120000,
      maxBuffer: 1024 * 1024,
    });
    return z.object({ ok: z.literal(true), data: z.unknown() }).parse(JSON.parse(stdout)).data;
  } catch (err) {
    // Child-process errors may contain private URLs and credentials. Expose only the operation and structured error code.
    const code = err && typeof err === "object" && "stderr" in err
      ? cliFailureCode(String(err.stderr), args[0] === "task" && args[1] === "evaluate") : "unavailable";
    throw new Error("Taskmarket " + args.slice(0, 2).join(" ") + " failed (" + code + ")");
  }
}
export async function wallet(home?: string) {
  return z.object({ address }).parse(await cli(["address"], undefined, home)).address;
}
export async function relay(job: Job, action: "evaluate" | "finalize-verdict") {
  const d = job.decision!;
  const args = ["task", action, job.id];
  if (action === "evaluate") {
    args.push(
      "--verdict",
      d.verdict,
      "--score",
      String(d.score),
      "--confidence",
      String(d.confidence),
      "--evidence-hash",
      d.evidenceHash,
    );
    if (d.verdict !== "reject")
      args.push("--award", d.worker + ":" + formatUnits(BigInt(d.awardUnits), 6) + ":1");
  }
  const key = "gl-" + action + "-" + d.evidenceHash.slice(2);
  return z.object({ txHash: hash }).parse(await cli(args, key)).txHash;
}
