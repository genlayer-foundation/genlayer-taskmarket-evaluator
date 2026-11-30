import {parseAbi, parseEventLogs, type Address, type TransactionReceipt} from "viem";
import {address, chainId, diamond, Review, type Job, type Settlement, type TransferLeg} from "./model.js";

import {ousd} from "./model.js";
export const proofEvents = parseAbi([
  "event TaskCompleted(bytes32 indexed taskId,address indexed requester,address indexed worker,uint256 workerPayment,uint256 platformFee)",
  "event TaskCancelled(bytes32 indexed taskId,address indexed requester,uint256 refundAmount)",
  "event Transfer(address indexed from,address indexed to,uint256 value)",
  "event EscrowReleased(bytes32 indexed taskId,uint256 amount)",
  "event ProjectRefunded(uint256 indexed projectId,bytes32 indexed taskId,uint256 amount)",
]);
export type VerdictAward = {worker: Address; amount: bigint; rank: number};
export type SettlementPlan = {verdict:"approve"|"partial"|"reject"; awards:readonly VerdictAward[]; feeToEvaluator:boolean};
const refuse = () => {throw new Review("OUSD receipt does not account for the whole escrow, expected recipients and task");};

export function verifySettlement(job: Job, receipt: TransactionReceipt, plan?: SettlementPlan): Settlement {
  const {decision, evidence} = job;
  if (!decision || !evidence || evidence.chainId!==chainId || address.parse(evidence.diamond)!==diamond.toLowerCase() ||
      evidence.taskId!==job.id || receipt.status !== "success") throw new Review("Missing settlement evidence");
  const {verdict, awards, feeToEvaluator} = plan ?? {verdict:decision.verdict, feeToEvaluator:true,
    awards:decision.verdict === "reject" ? [] : [{worker:decision.worker, amount:BigInt(decision.awardUnits), rank:1}]};
  const logs = receipt.logs.filter(l => l.address.toLowerCase() === diamond.toLowerCase());
  const payouts = parseEventLogs({abi:proofEvents,eventName:"TaskCompleted",logs});
  const cancellations = parseEventLogs({abi:proofEvents,eventName:"TaskCancelled",logs});
  const credits = parseEventLogs({abi:proofEvents,eventName:"ProjectRefunded",logs});
  const released = parseEventLogs({abi:proofEvents,eventName:"Transfer",
    logs:receipt.logs.filter(l => l.address.toLowerCase() === ousd)}).filter(l => l.args.from.toLowerCase() === diamond.toLowerCase());
  const legs: TransferLeg[] = [];
  const refundAddress = job.project?.pool ?? evidence.requester;
  const reward = BigInt(job.agreement.rewardUnits);
  const fee = reward * BigInt(job.agreement.evaluatorFeeBps) / 10000n;
  const positiveAwards = awards.filter(a => a.amount > 0n);
  const release = parseEventLogs({abi:proofEvents,eventName:"EscrowReleased",logs});
  if (release.length && (release.length!==1 || release[0].args.taskId!==job.id || release[0].args.amount!==reward)) refuse();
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
  // Each expected transfer consumes one distinct log even if roles share a recipient or amount.
  for (const leg of legs) {
    const ix = released.findIndex(l => address.parse(l.args.to) === leg.recipient && l.args.value === BigInt(leg.units));
    if (ix < 0) refuse();
    released.splice(ix,1);
  }
  const poolCredits = job.project ? legs.filter(l => l.role === "project_refund" || l.role === "returned_evaluator_fee") : [];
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
