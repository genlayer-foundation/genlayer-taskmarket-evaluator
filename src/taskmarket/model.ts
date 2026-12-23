import { keccak256, stringToHex, type Address, type Hash, zeroAddress } from "viem";
import { z } from "zod";
import { webDomains, webSources } from "./webSources.js";
import type { StillImage } from "./stillImages.js";

export const ousd = "0x20c0000000000000000000006a37da5c996874be";
export const claimMode = keccak256(stringToHex("TMP.mode.claim")).slice(0, 10) as Hash;
export const bountyMode = keccak256(stringToHex("TMP.mode.bounty")).slice(0, 10) as Hash;
export const settlementNetwork = z.enum(["tempo-testnet", "tempo-mainnet"]).parse(
  process.env.TASKMARKET_SETTLEMENT_NETWORK ?? "tempo-testnet",
);
export const mainnet = settlementNetwork === "tempo-mainnet";
export const chainId = mainnet ? 4217 : 42431;
export const diamond = mainnet
  ? "0xF4f4a00011B080EbC1E599A765D8bCE7557B97e7"
  : "0xd9f2210Dcf1AabA46804e83876606E229323F29b";
export const api = mainnet ? "https://api.taskmarket.dev" : "https://testnet-api-market.daydreams.systems";
export const rpc = mainnet ? "https://rpc.tempo.xyz" : "https://rpc.moderato.tempo.xyz";
export const cliNetwork = mainnet ? "tempo" : "tempo-testnet";
export const operatorHome = mainnet ? "data/mainnet" : "data/pilot";
export const hash = z
  .string()
  .regex(/^0x[0-9a-f]{64}$/i)
  .transform((s) => s.toLowerCase() as Hash);
export const address = z
  .string()
  .regex(/^0x[0-9a-f]{40}$/i)
  .transform((s) => s.toLowerCase() as Address);
const units = z.string().regex(/^[1-9]\d{0,30}$/);
const rate = z.number().int().min(0).max(10000);
export const agreementSchema = z
  .object({
    version: z.enum(["genlayer-taskmarket/v1", "genlayer-taskmarket/v2"]),
    settlementNetwork: z.enum(["tempo-mainnet", "tempo-testnet"]).optional(),
    rulingNetwork: z.literal("bradbury-testnet").optional(),
    mode: z.literal("bounty").optional(),
    brief: z.string().trim().min(1).max(12000),
    rubricVersion: z.string().min(1).max(80),
    rewardUnits: units,
    evaluatorFeeBps: rate,
    needsReview: z.literal("withhold-verdict").optional(),
    milestones: z
      .array(
        z
          .object({
            id: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
            rubric: z.string().trim().min(1).max(4000),
            awardUnits: units,
            webDomains: webDomains.optional(),
          })
          .strict(),
      )
      .min(1)
      .max(8),
  })
  .strict()
  .superRefine((a, ctx) => {
    if ((a.version === "genlayer-taskmarket/v1") !== (a.needsReview === "withhold-verdict"))
      ctx.addIssue({ code: "custom", message: "Only legacy v1 terms include the withhold-verdict policy" });
    if (a.version === "genlayer-taskmarket/v2" && a.milestones.some(m =>
      m.webDomains && webSources(m.webDomains, [m.rubric]).urls.length > 3))
      ctx.addIssue({ code: "custom", message: "A web rubric cannot require more than three distinct pages" });
    if (a.settlementNetwork && a.settlementNetwork !== settlementNetwork)
      ctx.addIssue({ code: "custom", message: "Agreement belongs to another settlement network" });
    if (mainnet && (!a.settlementNetwork || !a.rulingNetwork || a.evaluatorFeeBps !== 0))
      ctx.addIssue({
        code: "custom",
        message: "Mainnet pilot terms must name Tempo mainnet, Bradbury testnet rulings and a zero evaluator fee",
      });
    if (a.mode === "bounty" && (a.version !== "genlayer-taskmarket/v2" || a.milestones.length !== 1))
      ctx.addIssue({ code: "custom", message: "A winner-take-all bounty requires one v2 prize rubric" });
    const reward = BigInt(a.rewardUnits);
    const available = reward - (reward * BigInt(a.evaluatorFeeBps)) / 10000n;
    if (a.milestones.reduce((n, m) => n + BigInt(m.awardUnits), 0n) !== available)
      ctx.addIssue({
        code: "custom",
        message: "Milestone prices must total escrow less the evaluator fee",
      });
    if (new Set(a.milestones.map((m) => m.id)).size !== a.milestones.length)
      ctx.addIssue({ code: "custom", message: "Milestone IDs must be unique" });
  });
export const newAgreementSchema = agreementSchema.refine(a => a.version === "genlayer-taskmarket/v2",
  "Use v2 pass/fail terms for a new job");
export type Agreement = z.infer<typeof agreementSchema>;
export const digest = (text: string) => keccak256(stringToHex(text));
export const commitment = (value: unknown) => digest(JSON.stringify(value));
const percentage = z
  .union([z.number(), z.bigint().min(0n).max(100n).transform(Number)])
  .pipe(z.number().int().min(0).max(100));
export const rulingSchema = z.object({
  verdict: z.enum(["approve", "reject", "needs_review", "error"]),
  score: percentage,
  confidence: percentage,
  success: z.boolean(),
  reasoning: z.string(),
  rubric_version: z.string(),
});
export type Ruling = z.infer<typeof rulingSchema>;
export type Evidence = {
  chainId: 4217 | 42431;
  diamond: Address;
  taskId: Hash;
  taskReference?: string;
  requester: Address;
  worker: Address;
  evaluator: Address;
  description: string;
  briefHash: Hash;
  posting?: {tx:Hash; at:string};
  publicFiles?: {name:string; bytes:number; mime:string}[];
  deliverable: Hash;
  submitTx: Hash;
  submitBlock: string;
  submissionId: string;
  manifest: string;
  files: { name: string; keccak256: Hash; text: string; image?: StillImage }[];
};
export const bountyEntryIssues = {
  size: "Entry exceeds the 48 KiB text limit.",
  media: "Entry contains an unsupported file type.",
  encoding: "Entry contains a file that is not valid UTF-8.",
  checksums: "The submitted SHA-256 and Keccak-256 checksums disagree for the same file.",
} as const;
export type BountyEntryIssue = typeof bountyEntryIssues[keyof typeof bountyEntryIssues];
export type Judgment = {
  entryIssue?: BountyEntryIssue;
  finalJuryIssue?: string;
  milestone: string;
  entryTx?: Hash;
  bradburyPhase?: 3;
  passageEvidence?: true;
  compareFixedClaim?: true;
  taskExpiresAtUTC?: string;
  submittedAtUTC?: string;
  replaces?: {tx:Hash; evmTx:Hash; rotations:number};
  inputUpload?: {address:Address; signed:Hash; signedAt:number};
  signed?: Hash;
  evmTx?: Hash;
  previousEvmTxs?: Hash[];
  signedAt?: number;
  tx?: Hash;
  contract?: Address;
  result?: Ruling;
};
export type Decision = {
  verdict: "approve" | "partial" | "reject";
  score: number;
  confidence: number;
  awardUnits: string;
  worker: Address;
  evidenceHash: Hash;
  winningEntry?: Hash;
  rankingProof?: "perfect-tiebreak";
};
export type ProjectBinding = {
  id: string; owner: Address; operator: Address; creator: Address; pool: Address; fundingTx: Hash;
  controllers?: Address[];
};
export type TransferLeg = {
  role: "worker" | "buyer_refund" | "project_refund" | "evaluator_fee" | "returned_evaluator_fee" | "worker_rejection_fee" | "worker_stake_return" | "worker_stake_forfeit";
  recipient: Address;
  units: string;
};
export type NativeDispute = {
  appellant: Address; resolver: Address; appealTx: Hash; appealedAt: number; resolverDeadline: number; lapseEligibleAt: number;
  status: "open" | "upheld" | "changed" | "lapsed" | "settled_unclassified";
  resolutionTx?: Hash; resolutionAt?: number; verdict?: "approve" | "partial" | "reject";
};
export type Settlement = {
  tx: Hash;
  block: string;
  recipient: Address;
  units: string;
  kind: "payment" | "refund";
  transfers?: TransferLeg[];
};
export type RequesterResolution = {
  timeoutTx: Hash;
  tx: Hash;
  block: string;
  refundUnits: string;
  workerFeeUnits: string;
  workerStakeReturnUnits?: string;
};
type ResearchPolicy = "public-research/v1" | "public-research/v2" | "public-research/v3" | "public-research/v4";
type ImagePolicy = "still-images/v1" | "still-images/v2";
export function isImagePolicy(policy: unknown): policy is ImagePolicy {
  return policy === "still-images/v1" || policy === "still-images/v2";
}
export type Job = {
  imagePolicy?: ImagePolicy;
  researchPolicy?: ResearchPolicy;
  faucetReportUrl?: string;
  faucetArchive?: {cutoffUTC: string; sha256: string};
  juryPolicy?: "proposal-review/v1" | "proposal-review/v2" | "proposal-review/v3" | "proposal-review/v4" | "document-ranking/v1" | "faucet-ranking/v1" | ResearchPolicy;
  fundedJuryRotations?: number;
  fundedBountyRotations?: number; // Original bounty journals.
  id: Hash;
  scenario?: string;
  agreement: Agreement;
  phase: "tracked" | "evaluating" | "ready" | "appealing" | "disputed" | "review" | "settled" | "expired" | "cancelled" | "window_closed";
  evidence?: Evidence;
  claimMediaRechecked?: true;
  claimSourceMediaRechecked?: true;
  bountyIntegrityRechecked?: true;
  workerStake?: {units:string; penaltyTo:"requester"|"protocol"};
  postedDescriptionHash?: Hash;
  project?: ProjectBinding;
  nativeDispute?: NativeDispute;
  marketAppeal?: { evaluatedTx:Hash; deadline:number; resolver:Address };
  disputeCursor?: string;
  completedAt?: string;
  receiptRetryAt?: number;
  collectingEntries?: true; // Observed a closed bounty with active submissions on Tempo.
  bountyEntries?: Evidence[];
  bountyDeadline?: number;
  submissionClosedAt?: number; // Unix seconds from the observed Tempo claim.
  judgments: Judgment[];
  decision?: Decision;
  evaluateTx?: Hash;
  finalizeTx?: Hash;
  settlement?: Settlement;
  settledOutsideCourt?: true;
  requesterResolution?: RequesterResolution;
  message?: string;
  updated: string;
  cursor?: string;
  verdictCursor?: string;
};
export class Review extends Error {}

// Only these collection errors may be published. Keep arbitrary journal text private.
export function claimFileStatus(message?: string) {
  switch (message) {
    case "Submission exceeds text budget": return "Submission exceeds 48 KiB";
    case "Unsupported submission media type": return "Unsupported submission format";
    case "Submission contains invalid UTF-8": return "Invalid UTF-8 submission";
  }
}
export const finalWithoutScore = new Set(["Finalized consensus did not accept the ruling", "Finalized deployment did not execute successfully"]);
export const incompleteRanking = "A bounty jury ended without a verified score. The court cannot rank every eligible entry.";
export function compareSubmissions(a: Evidence, b: Evidence) {
  const first = BigInt(a.submitBlock), second = BigInt(b.submitBlock);
  return first === second ? a.submitTx.localeCompare(b.submitTx) : first < second ? -1 : 1;
}
export function entryEvidence(job: Job, j: Judgment) {
  const e = j.entryTx ? job.bountyEntries?.find(entry => entry.submitTx === j.entryTx) : job.evidence;
  if (!e) throw new Review("Missing evidence for this jury ruling");
  return e;
}
export function decide(job: Job): Decision {
  if (job.agreement.mode !== "bounty") return decideMilestones(job);
  const entries = job.bountyEntries;
  if (!entries?.length || entries.length !== job.judgments.length ||
      new Set(entries.map(e => e.submitTx)).size !== entries.length)
    throw new Review("Incomplete bounty entry judgments");
  const prize = job.agreement.milestones[0];
  const decisions: Decision[] = [];
  const exclusions = [];
  const unscored = [];
  let best: Decision | undefined;
  let winningEntry: Hash | undefined;
  for (const [i,e] of entries.entries()) {
    const j = job.judgments[i];
    if (j.entryTx !== e.submitTx) throw new Review("Bounty ruling belongs to a different entry");
    if (j.finalJuryIssue) {
      // Only a terminal replacement can take this path. Its entry retains its full
      // possible score for the tie-break proof and is never marked as a rejection.
      if (!finalWithoutScore.has(j.finalJuryIssue) || !j.tx || !j.evmTx || !j.replaces ||
          j.replaces.tx === j.tx || j.bradburyPhase !== 3 || j.entryIssue || j.result || j.contract || j.signed || j.inputUpload)
        throw new Review(incompleteRanking);
      unscored.push({entryTx:e.submitTx, submitBlock:e.submitBlock, originalJury:j.replaces.tx, jury:j.tx, reason:j.finalJuryIssue});
      continue;
    }
    if (j.entryIssue) {
      if (!Object.values(bountyEntryIssues).includes(j.entryIssue) || e.files.length || j.tx || j.result || j.signed || j.evmTx || j.contract)
        throw new Review("Inconsistent bounty entry exclusion");
      exclusions.push({evidence:e, reason:j.entryIssue});
      continue;
    }
    const decision = decideMilestones({...job, evidence:e, judgments:[{...j, milestone:prize.id}]});
    decisions.push(decision);
    // Frozen entries are in tie-breaking order. Equal scores retain the earlier entry.
    if (!best || decision.score > best.score) {
      best = decision;
      winningEntry = e.submitTx;
    }
  }
  if (unscored.length) {
    const winner = entries.find(e => e.submitTx === winningEntry);
    if (!winner || best?.verdict !== "approve" || best.score !== 1000 ||
        entries.some((entry, index) => index > 0 && compareSubmissions(entries[index-1], entry) >= 0) ||
        entries.some((entry, index) => job.judgments[index].finalJuryIssue && compareSubmissions(entry, winner) <= 0))
      throw new Review(incompleteRanking);
    const evidenceHash = commitment({policy:"highest-passing-score/perfect-tiebreak-v1", agreement:job.agreement,
      decisions, exclusions, unscored, winningEntry, winningBlock:winner.submitBlock});
    return {...best, winningEntry, evidenceHash, rankingProof:"perfect-tiebreak"};
  }
  // Keep the commitment of previously enrolled, fully judged bounties byte-for-byte identical.
  const evidenceHash = exclusions.length
    ? commitment({policy:"highest-passing-score/entry-eligibility-v1", agreement:job.agreement, decisions, exclusions})
    : commitment({policy:"highest-passing-score/v1", decisions});
  if (!best) return {verdict:"reject", worker:zeroAddress, awardUnits:"0", score:0, confidence:1000, evidenceHash};
  return {...best, ...(best.verdict === "approve" && {winningEntry}), evidenceHash};
}
function decideMilestones(job: Job): Decision {
  const { agreement, judgments, evidence } = job;
  if (!evidence || evidence.worker === zeroAddress || judgments.length !== agreement.milestones.length)
    throw new Review("Incomplete evidence or judgments");
  let amount = 0n;
  let score = 0,
    confidence = 1000,
    approved = 0;
  for (const [i, m] of agreement.milestones.entries()) {
    const j = judgments[i];
    const parsed = rulingSchema.safeParse(j.result);
    if (j.milestone !== m.id || !j.tx || !j.contract || !parsed.success)
      throw new Review("Incomplete finalized ruling");
    const r = parsed.data;
    const band = r.score >= 70 ? "approve" :
      agreement.version === "genlayer-taskmarket/v1" && r.score >= 40 ? "needs_review" : "reject";
    if (
      !r.success ||
      r.verdict !== band ||
      r.verdict === "needs_review" ||
      r.rubric_version !== agreement.rubricVersion
    )
      throw new Review(r.verdict === "needs_review" && agreement.version === "genlayer-taskmarket/v1"
        ? "Legacy jury withheld the payment decision."
        : "No valid finalized pass/fail decision. The evaluator cannot submit a payment verdict.");
    if (r.verdict === "approve") {
      amount += BigInt(m.awardUnits);
      approved++;
    }
    score += r.score * 10;
    confidence = Math.min(confidence, r.confidence * 10);
  }
  const verdict = approved === 0 ? "reject" : approved === judgments.length ? "approve" : "partial";
  const award = {
    verdict,
    worker: evidence.worker,
    awardUnits: String(amount),
    score: Math.round(score / judgments.length),
    confidence,
  } as const;
  const evidenceHash = commitment({
    version: 1,
    bradburyChainId: 4221,
    evidence,
    agreement,
    rulings: judgments.map(({ milestone, tx, contract, result, bradburyPhase, replaces }) => ({
      milestone,
      ...(bradburyPhase && { bradburyPhase }),
      ...(replaces && {originalJury:replaces.tx}),
      tx,
      contract,
      result,
    })),
    award,
  });
  return { ...award, evidenceHash };
}
