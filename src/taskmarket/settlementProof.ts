import {createPublicClient, http, parseAbi, parseEventLogs, type Address, type TransactionReceipt} from "viem";
import {address, chainId, diamond, ousd, rpc, Review, type Job, type Settlement, type TransferLeg} from "./model.js";

export const proofEvents = parseAbi([
  "event TaskCompleted(bytes32 indexed taskId,address indexed requester,address indexed worker,uint256 workerPayment,uint256 platformFee)",
  "event TaskCancelled(bytes32 indexed taskId,address indexed requester,uint256 refundAmount)",
  "event Transfer(address indexed from,address indexed to,uint256 value)",
  "event EscrowReleased(bytes32 indexed taskId,uint256 amount)",
  "event StakeReturned(bytes32 indexed taskId,address indexed worker,uint256 stakeAmount)",
  "event StakeForfeited(bytes32 indexed taskId,address indexed worker,uint256 stakeAmount)",
  "event ProjectRefunded(uint256 indexed projectId,bytes32 indexed taskId,uint256 amount)",
]);
export type VerdictAward = {worker: Address; amount: bigint; rank: number};
export type SettlementPlan = {verdict:"approve"|"partial"|"reject"; awards:readonly VerdictAward[]; feeToEvaluator:boolean};
const refuse = () => {throw new Review("OUSD receipt does not account for the whole escrow, expected recipients and task");};

const protocol = createPublicClient({transport:http(rpc)});
const fees = parseAbi(["function feeRecipient() view returns (address)"]);

// A receipt only needs the parties and task identity. A file that failed
// collection must never be represented as successfully collected evidence.
type ReceiptJob = Omit<Job,"evidence"> & {
  evidence?: Pick<NonNullable<Job["evidence"]>,"taskId"|"chainId"|"diamond"|"worker"|"requester"|"evaluator">;
};

export async function verifyMinedSettlement(job: ReceiptJob, receipt: TransactionReceipt, plan?: SettlementPlan) {
  // The protocol can change its fee recipient between submission and settlement.
  const protocolRecipient = job.workerStake?.penaltyTo === "protocol" &&
    !(plan ? plan.awards.some(a => a.amount > 0n) : BigInt(job.decision?.awardUnits ?? 0) > 0n)
    ? await protocol.readContract({address:diamond,abi:fees,functionName:"feeRecipient",blockNumber:receipt.blockNumber})
    : undefined;
  return verifySettlement(job,receipt,plan,protocolRecipient);
}

export function verifySettlement(job: ReceiptJob, receipt: TransactionReceipt, plan?: SettlementPlan, protocolRecipient?: Address): Settlement {
  const {decision, evidence} = job;
  if ((!decision && !plan) || !evidence || evidence.chainId!==chainId || address.parse(evidence.diamond)!==diamond.toLowerCase() ||
      evidence.taskId!==job.id || receipt.status !== "success") throw new Review("Missing settlement evidence");
  const {verdict, awards, feeToEvaluator} = plan ?? {verdict:decision!.verdict, feeToEvaluator:true,
    awards:decision!.verdict === "reject" ? [] : [{worker:decision!.worker, amount:BigInt(decision!.awardUnits), rank:1}]};
  const logs = receipt.logs.filter(l => l.address.toLowerCase() === diamond.toLowerCase());
  const payouts = parseEventLogs({abi:proofEvents,eventName:"TaskCompleted",logs});
  const cancellations = parseEventLogs({abi:proofEvents,eventName:"TaskCancelled",logs});
  const credits = parseEventLogs({abi:proofEvents,eventName:"ProjectRefunded",logs});
  const released = parseEventLogs({abi:proofEvents,eventName:"Transfer",
    logs:receipt.logs.filter(l => l.address.toLowerCase() === ousd)}).filter(l => l.args.from.toLowerCase() === diamond.toLowerCase());
  const legs: TransferLeg[] = [];
  const refundAddress = job.project?.pool ?? evidence.requester;
  const reward = BigInt(job.agreement.rewardUnits);
  const stake = BigInt(job.workerStake?.units ?? 0);
  const fee = reward * BigInt(job.agreement.evaluatorFeeBps) / 10000n;
  const positiveAwards = awards.filter(a => a.amount > 0n);
  const release = parseEventLogs({abi:proofEvents,eventName:"EscrowReleased",logs});
  if (release.length && (release.length!==1 || release[0].args.taskId!==job.id || release[0].args.amount!==reward+stake)) refuse();
  if (!positiveAwards.length && verdict!=="reject" && !release.length) refuse();
  const grossAwards = positiveAwards.reduce((sum,a) => sum+a.amount,0n);
  const remainder = reward-fee-grossAwards;
  if (remainder < 0n || positiveAwards.length !== payouts.length || cancellations.length !== Number(verdict === "reject")) refuse();
  const add = (role:TransferLeg["role"], recipient:Address, amount:bigint) => {
    if (amount > 0n) legs.push({role,recipient:address.parse(recipient),units:String(amount)});
  };
  for (const [i,a] of positiveAwards.entries()) {
    const event = payouts[i].args;
    if (event.taskId !== job.id || address.parse(event.requester) !== evidence.requester ||
        address.parse(event.worker) !== address.parse(a.worker) || event.workerPayment !== a.amount || event.platformFee !== 0n) refuse();
    add("worker", a.worker, a.amount);
  }
  if (verdict === "reject") {
    const c = cancellations[0].args;
    if (awards.length || c.taskId !== job.id || address.parse(c.requester) !== evidence.requester || c.refundAmount !== remainder) refuse();
  }
  add(job.project ? "project_refund" : "buyer_refund",refundAddress,remainder);
  add(feeToEvaluator ? "evaluator_fee" : "returned_evaluator_fee",feeToEvaluator ? evidence.evaluator : refundAddress,fee);
  const returns = parseEventLogs({abi:proofEvents,eventName:"StakeReturned",logs});
  const forfeits = parseEventLogs({abi:proofEvents,eventName:"StakeForfeited",logs});
  if (returns.length + forfeits.length !== Number(stake > 0n)) refuse();
  if (stake > 0n) {
    const awarded = positiveAwards.some(a => address.parse(a.worker) === evidence.worker);
    const event = (awarded ? returns : forfeits)[0]?.args;
    if (!event || event.taskId !== job.id || address.parse(event.worker) !== evidence.worker || event.stakeAmount !== stake) refuse();
    const recipient = awarded ? evidence.worker : job.workerStake!.penaltyTo === "protocol" ? protocolRecipient : refundAddress;
    if (!recipient) throw new Review("Missing verified worker stake destination");
    add(awarded ? "worker_stake_return" : "worker_stake_forfeit",recipient,stake);
  }
  // Each expected transfer consumes one distinct log even if roles share a recipient or amount.
  for (const leg of legs) {
    const ix = released.findIndex(l => address.parse(l.args.to) === leg.recipient && l.args.value === BigInt(leg.units));
    if (ix < 0) refuse();
    released.splice(ix,1);
  }
  const poolCredits = job.project ? legs.filter(l => l.role === "project_refund" || l.role === "returned_evaluator_fee" ||
    (l.role === "worker_stake_forfeit" && job.workerStake?.penaltyTo === "requester")) : [];
  for (const leg of poolCredits) {
    const ix = credits.findIndex(l => String(l.args.projectId) === job.project!.id && l.args.taskId === job.id && l.args.amount === BigInt(leg.units));
    if (ix < 0) refuse();
    credits.splice(ix,1);
  }
  if (credits.length || released.length || !legs.length) refuse();
  const primary = legs.find(l => l.role === "worker") ?? legs[0];
  return {tx:receipt.transactionHash,block:String(receipt.blockNumber),recipient:primary.recipient,units:primary.units,
    kind:primary.role === "worker" ? "payment" : "refund",transfers:legs};
}
