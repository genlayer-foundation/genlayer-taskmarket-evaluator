import {createPublicClient,http,parseAbi,parseEventLogs,zeroAddress,type Hash,type TransactionReceipt,type Address} from "viem";
import {z} from "zod";
import {api,chainId,rpc,diamond,address,hash,Review,type ProjectBinding} from "./model.js";
import {ousd} from "./model.js";

const client = createPublicClient({transport:http(rpc)});
const abi = parseAbi([
  "function projectOf(bytes32) view returns (uint256)",
  "function getProject(uint256) view returns ((address owner,uint64 endsAt,uint32 taskGraceSecs,bool closed,uint256 funded,uint256 available))",
  "function getGrant(uint256,address) view returns (((uint256 cap,uint8 requesterOfRecord,bool ownerOverride,bool revokeRemovesControl) terms,uint256 committed,bool exists,bool accepted,bool revoked))",
  "function taskCreatedBy(bytes32) view returns (address)", "function taskOperator(bytes32) view returns (address)",
  "function fundingPool() view returns (address)", "function escrowRecord(bytes32) view returns (uint256 booked,bool tracked)",
  "event ProjectTaskCreated(uint256 indexed projectId,bytes32 indexed taskId,address indexed createdBy,uint256 amount)",
  "event ProjectPoolDrawn(uint256 indexed projectId,bytes32 indexed taskId,uint256 amount)",
  "event Transfer(address indexed from,address indexed to,uint256 value)",
]);
export type ChainProject = Omit<ProjectBinding,"fundingTx"> & {booked:bigint; tracked:boolean; reward:bigint; workerStake?:bigint; recordRequester:Address};
type ProjectTask = {id: Hash; projectId?:unknown; escrowTxHash?:string; taskVisibility:string; submissionVisibility:string;
  hasAccessPassword?: boolean; requester:Address; evaluator:Address|null};
const no = (reason:string):never => {throw new Review("Project assignment: " + reason);};
export async function readProject(id:Hash, blockNumber:bigint, reward:bigint, workerStake=0n):Promise<ChainProject|undefined> {
  const ctx = {address:diamond,abi,blockNumber} as const;
  const projectId = await client.readContract({...ctx,functionName:"projectOf",args:[id]});
  if (!projectId) return;
  const [p,creator,operator,pool,[booked,tracked]] = await Promise.all([
    client.readContract({...ctx,functionName:"getProject",args:[projectId]}),
    client.readContract({...ctx,functionName:"taskCreatedBy",args:[id]}),
    client.readContract({...ctx,functionName:"taskOperator",args:[id]}),
    client.readContract({...ctx,functionName:"fundingPool"}),
    client.readContract({...ctx,functionName:"escrowRecord",args:[id]}),
  ]);
  const owner=address.parse(p.owner), delegated=address.parse(operator);
  let controllers:Address[]=[owner], recordRequester=owner;
  if (delegated!==zeroAddress) {
    const grant=await client.readContract({...ctx,functionName:"getGrant",args:[projectId,delegated]});
    if (!grant.exists || !grant.accepted || ![0,1].includes(grant.terms.requesterOfRecord))
      return no("the issuer's operator grant could not be verified");
    const removed=grant.revoked && grant.terms.revokeRemovesControl;
    controllers=removed ? [owner] : grant.terms.ownerOverride ? [owner,delegated] : [delegated];
    recordRequester=grant.terms.requesterOfRecord===0 ? owner : delegated;
  }
  return {id:String(projectId),owner,controllers,recordRequester,creator:address.parse(creator),operator:address.parse(operator),
    pool:address.parse(pool),booked,tracked,reward,workerStake};
}
export function verifyProjectFunding(id:Hash, project:ChainProject, receipt:TransactionReceipt) {
  const logs = receipt.logs.filter(l => l.address.toLowerCase() === diamond.toLowerCase());
  const created = parseEventLogs({abi,eventName:"ProjectTaskCreated",logs});
  const draws = parseEventLogs({abi,eventName:"ProjectPoolDrawn",logs});
  const transfers = parseEventLogs({abi,eventName:"Transfer",logs:receipt.logs.filter(l=>l.address.toLowerCase()===ousd)})
    .filter(l=>address.parse(l.args.from)===project.pool && address.parse(l.args.to)===diamond.toLowerCase());
  if (receipt.status!=="success" || !project.tracked || project.reward<=0n || project.booked!==project.reward+(project.workerStake??0n) ||
      created.length!==1 || draws.length!==1 || transfers.length!==1 || transfers[0].args.value!==project.reward ||
      ![created[0],draws[0]].every(l=>l.args.taskId===id && String(l.args.projectId)===project.id && l.args.amount===project.reward) ||
      address.parse(created[0].args.createdBy)!==project.creator)
    no("the creation receipt and booked escrow must identify one funded task and its pool");
}
const publicMembership = z.object({project:z.object({chainId:z.literal(chainId),projectId:z.number().int().positive(),owner:address}),
  createdBy:address,operator:address.nullable()});
const projectIO = {
  async membership(id:Hash) {
    const res=await fetch(new URL("/api/projects/by-task/"+id+"?chainId="+chainId,api),{redirect:"error",signal:AbortSignal.timeout(10000)});
    if (!res.ok) throw new Error("Waiting for the public project record");
    return publicMembership.parse(await res.json());
  },
  receipt:(tx:Hash)=>client.getTransactionReceipt({hash:tx}),
};
// Project membership and funding can be verified from public metadata without reading submissions.
export async function verifyPublicProjectScope(t:ProjectTask,p?:ChainProject, io=projectIO):Promise<ProjectBinding|undefined> {
  if (!p && t.projectId == null) return;
  if (!p || typeof t.projectId!=="number" || !Number.isSafeInteger(t.projectId) || String(t.projectId)!==p.id)
    return no("marketplace and chain membership differ");
  if (t.taskVisibility!=="public" || t.hasAccessPassword || !t.evaluator ||
      [p.creator,p.owner,p.pool].includes(zeroAddress) || [p.creator,p.owner,p.operator,p.pool].includes(t.evaluator) ||
      t.requester!==p.recordRequester || !p.controllers?.length || (p.operator===zeroAddress ? p.creator!==p.owner : p.creator!==p.operator))
    return no("public visibility or requester authority could not be verified");
  const fundingTx=hash.safeParse(t.escrowTxHash);
  if (!fundingTx.success) return no("missing project funding receipt");
  const [publicRow,receipt]=await Promise.all([io.membership(t.id),io.receipt(fundingTx.data)]);
  if (String(publicRow.project.projectId)!==p.id || publicRow.project.chainId!==chainId || publicRow.project.owner!==p.owner ||
      publicRow.createdBy!==p.creator || (publicRow.operator??zeroAddress)!==p.operator || receipt.transactionHash!==fundingTx.data)
    return no("public project record differs from the onchain project and authority");
  verifyProjectFunding(t.id,p,receipt);
  return {id:p.id,owner:p.owner,operator:p.operator,creator:p.creator,pool:p.pool,fundingTx:fundingTx.data,controllers:p.controllers};
}
export async function verifyPublicProject(t:ProjectTask,p?:ChainProject, io=projectIO):Promise<ProjectBinding|undefined> {
  if ((p || t.projectId != null) && t.submissionVisibility !== "public") return no("public submissions required");
  return verifyPublicProjectScope(t,p,io);
}

export function sameProject(binding:ProjectBinding|undefined, live:ChainProject|undefined) {
  return binding && live ? (["id","owner","operator","creator","pool"] as const).every(k=>binding[k]===live[k]) &&
    (binding.controllers ? JSON.stringify(binding.controllers)===JSON.stringify(live.controllers) : live.operator===zeroAddress) && live.tracked && live.booked===live.reward+(live.workerStake??0n) : !binding && !live;
}
