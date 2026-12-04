import type {Job,TransferLeg,NativeDispute} from "./model.js";
import type {Hash} from "viem";

export type PublicSettlement = { tx:Hash; transfers:TransferLeg[] };
export function publicSettlement(job:Job):PublicSettlement|undefined {
  if (job.phase!=="settled") return;
  if (job.settlement?.transfers) return {tx:job.settlement.tx,transfers:job.settlement.transfers};
  const r=job.requesterResolution;
  if (r && job.evidence) {
    const transfers:TransferLeg[]=[
    {role:"buyer_refund",recipient:job.evidence.requester,units:r.refundUnits},
    {role:"worker_rejection_fee",recipient:job.evidence.worker,units:r.workerFeeUnits},
    ];
    if (r.workerStakeReturnUnits) transfers.push({role:"worker_stake_return",recipient:job.evidence.worker,units:r.workerStakeReturnUnits});
    return {tx:r.tx,transfers:transfers.filter(l=>BigInt(l.units)>0n)};
  }
}
export type PublicLifecycle = {projectFunding?:{projectId:string;tx:Hash};settlement?: PublicSettlement; nativeDispute?: NativeDispute;marketAppeal?:Job["marketAppeal"]};
