import {postedTerms} from "./postedTerms.js";
import {sameProject,verifyPublicProject} from "./projects.js";
import { zeroHash, zeroAddress, type Address } from "viem";
import { claimMode, bountyMode, address, commitment, digest, decide, entryEvidence, finalWithoutScore, incompleteRanking, Review, type Job, type Judgment } from "./model.js";
import type { MarketState } from "./tempo.js";
import * as tempo from "./tempo.js";
import * as evidence from "./evidence.js";

export type Ports = {
  wallet: Address;
  state: typeof tempo.state;
  deadlineFromTransaction: typeof tempo.deadlineFromTransaction;
  collect: typeof evidence.collectEvidence;
  collectBounty?: typeof evidence.collectBounty;
  rejectedWorker?: typeof tempo.rejectedWorker;
  submissionBlock: typeof tempo.submissionBlock;
  judge: (job: Job, j: Judgment, save: () => void, deadlineMs?: number) => Promise<void>;
  casePublished?: (job: Job) => boolean;
  envelopeFinalized?: (judgment: Judgment) => Promise<boolean>;
  relay: typeof tempo.relay;
  settlement: typeof tempo.settlement;
  externalSettlement?: typeof tempo.externalSettlement;
  recoverVerdict: typeof tempo.recoverVerdict;
  verifySent: typeof tempo.verifySent;
  observeDispute?: typeof tempo.observeDispute;
  recheckProject?: typeof verifyPublicProject;
  taskDetail?: typeof evidence.taskDetail;
  claimSubmission?: typeof evidence.currentClaimSubmission;
};
const unsupportedTerms = "Onchain task, evaluator, fee, stake, hooks or reward differs from pilot terms";
const nextPaymentCheck = new Map<string, number>();
const nextBountyObservation = new Map<string, number>();

function nextJudgment(job: Job, unfinished: Judgment[], allowFresh: boolean) {
  const reserved = unfinished.find(pendingEnvelope);
  if (reserved) return reserved;
  if (!job.bountyEntries) return unfinished.find(j => allowFresh || j.tx || j.evmTx);
  const fresh = allowFresh && unfinished.find(j => !j.tx);
  if (fresh) return fresh;
  // Rotate reads so one slow consensus round never stalls other entries or their replacements.
  const active = unfinished.filter(j => j.tx || j.evmTx);
  if (!active.length) {
    nextBountyObservation.delete(job.id);
    return;
  }
  const cursor = (nextBountyObservation.get(job.id) ?? 0) % active.length;
  nextBountyObservation.set(job.id, cursor + 1);
  return active[cursor];
}
function assertTerms(job: Job, s: MarketState, wallet: Address) {
  if (
    !sameProject(job.project,s.project) ||
    (s.project && [s.config.evaluator,s.config.disputeResolver,s.task.worker].some(a =>
      a !== zeroAddress && [s.project!.creator,s.project!.owner,s.project!.operator,s.project!.pool].includes(address.parse(a)))) ||
    s.task.id !== job.id ||
    s.task.mode !== (job.agreement.mode === "bounty" ? bountyMode : claimMode) ||
    s.task.reward !== BigInt(job.agreement.rewardUnits) ||
    s.config.evaluatorFeeBps !== job.agreement.evaluatorFeeBps ||
    s.config.evaluator.toLowerCase() !== wallet ||
    s.task.requester.toLowerCase() === wallet ||
    s.task.feeBps !== 0 ||
    (s.task.mode !== claimMode && (s.task.stakeRequired || s.task.stakeAmount !== 0n)) ||
    s.config.evaluatorStake !== 0n ||
    s.transformingHook
  )
    throw new Review(unsupportedTerms);
}
const missingProjectHold = "Expected a matching public task, evaluator and zero platform fee";
function legacyProjectCandidate(job:Job) {
  return !!job.postedDescriptionHash && !job.project && !job.scenario && !job.evidence && !job.bountyEntries &&
    !job.judgments.length && !job.decision && !job.evaluateTx && !job.finalizeTx && !job.settlement &&
    !job.requesterResolution && !job.marketAppeal && !job.nativeDispute &&
    (job.phase === "tracked" || (job.phase === "review" && job.message === missingProjectHold));
}
function recoverablePhase(job:Job,s:MarketState,wallet:Address) {
  if (!s.project || s.verdict.issued || s.task.id!==job.id || address.parse(s.config.evaluator)!==wallet) return false;
  if (job.agreement.mode==="bounty") return [0,3].includes(s.task.status) && !!s.contest && s.now<=s.contest.deadline;
  return s.task.status===7 || ([0,1].includes(s.task.status) && s.now<=Number(s.task.expiryTime)*1000);
}
async function recoverProjectBinding(job:Job, p:Ports, observedAt:number) {
  // The old discovery worker committed the description and terms but had no onchain project lookup.
  // Use a finalized snapshot, then run the normal eligibility checks again before attaching any identity.
  const s = await p.state(job.id,"finalized");
  if (!recoverablePhase(job,s,p.wallet)) return;
  const mode=job.agreement.mode ?? "claim";
  const t = await (p.taskDetail ?? evidence.taskDetail)(job.id);
  if (t.id!==job.id || t.mode!==mode || t.requester!==address.parse(s.task.requester) || t.evaluator!==p.wallet ||
      !s.project || String(t.projectId)!==s.project.id) return; // Wait for the public index to catch up.
  if (t.taskVisibility!=="public" || t.submissionVisibility!=="public" || t.hasAccessPassword!==false || t.platformFeeBps!==0 ||
      digest(t.description)!==job.postedDescriptionHash) throw new Review("Project posting differs from the original public enrollment");
  const terms = postedTerms({mode:t.mode, description:t.description, reward:s.task.reward, feeBps:s.config.evaluatorFeeBps});
  if (commitment(terms)!==commitment(job.agreement)) throw new Review("Project terms differ from the original enrollment");
  const project = await (p.recheckProject ?? verifyPublicProject)(t,s.project);
  if (!project) return;
  assertTerms({...job,project},s,p.wallet);
  if (mode==="claim" && [1,7].includes(s.task.status)) {
    const worker = address.parse(s.task.worker);
    if (worker===zeroAddress || worker===p.wallet || worker===address.parse(s.config.disputeResolver) || t.claimedBy!==worker) return;
    if (s.task.status===7) {
      if (s.task.deliverable===zeroHash) return;
      const sub = await (p.claimSubmission ?? evidence.currentClaimSubmission)(job.id,worker,s.task.deliverable);
      await p.submissionBlock(sub.submitTxHash,job.id,worker,s.task.deliverable);
      if (Math.max(s.now,observedAt)>await p.deadlineFromTransaction(sub.submitTxHash,s.config.evaluationWindow)) return;
    }
  }
  return project;
}
const pendingEnvelope = (j: Judgment) => !!j.inputUpload || (!!j.signed && !j.tx);

function paymentCheckDue(job:Job) {
  return tempo.canCheckExternalPayment(job) && !job.judgments.some(pendingEnvelope) &&
    (nextPaymentCheck.get(job.id) ?? 0) <= Date.now();
}

async function reconcilePayment(job:Job, p:Ports, persist:()=>void) {
  if (!p.externalSettlement || !paymentCheckDue(job)) return false;
  nextPaymentCheck.set(job.id, Date.now()+300_000);
  const binding = job.evidence ? undefined : {
    evaluator:p.wallet, submission:p.claimSubmission ?? evidence.currentClaimSubmission,
  };
  const payment = await p.externalSettlement(job,evidence.indexedSettlement,undefined,binding).catch(()=>undefined);
  if (!payment) return false;
  Object.assign(job,payment,{settledOutsideCourt:true,phase:"settled"});
  nextPaymentCheck.delete(job.id);
  persist();
  return true;
}

export async function advanceJobs(jobs: Job[], p: Ports, save: (job: Job) => void) {
  // The worker lock serializes ticks. Rebuild the reservation from the journal after each restart.
  const pending = new Set(jobs.filter(job => job.judgments.some(pendingEnvelope)));
  const ordered = [...pending, ...jobs.filter(job => !pending.has(job))];
  for (const job of ordered) {
    await advance(job, p, () => save(job), pending.size === 0);
    if (job.phase !== "evaluating" && p.envelopeFinalized) {
      // A deadline or review hold can stop replay. Release the nonce only after the
      // original envelope is mined on the finalized chain. Retain its transaction hash.
      for (const j of job.judgments.filter(pendingEnvelope)) {
        if (j.inputUpload) {
          // Finish only the reserved immutable data write, even if the market closed mid-upload.
          // Preserve the hold reason and keep other juries from colliding with its nonce.
          await p.judge(job,j,()=>save(job),0).catch(()=>undefined);
        } else if (await p.envelopeFinalized(j).catch(() => false)) {
          delete j.signed;
          save(job);
        }
      }
    }
    if (job.judgments.some(pendingEnvelope)) pending.add(job);
    else pending.delete(job);
  }
  // Check at most one historical bounty after live work. Prioritize the oldest
  // due lookup so one unconfirmed receipt cannot starve the others.
  const due = jobs.filter(j => j.agreement.mode === "bounty" && paymentCheckDue(j))
    .sort((a,b) => (nextPaymentCheck.get(a.id) ?? 0) - (nextPaymentCheck.get(b.id) ?? 0));
  if (due.length) await reconcilePayment(due[0],p,()=>save(due[0]));
}

export async function advance(job: Job, p: Ports, persist: () => void, allowFreshRuling = true) {
  if (job.phase === "settled") {
    if (!job.settlement || job.settlement.transfers || !job.evidence || !job.decision || job.scenario ||
        (job.receiptRetryAt ?? 0) > Date.now()) return;
    // Legacy rows kept only the first transfer. Read their original transaction without re-signing.
    job.completedAt ??= job.updated;
    try {
      const verified = await p.settlement(job);
      if (!verified?.transfers) throw new Error("Incomplete historical receipt");
      job.settlement = verified;
      delete job.receiptRetryAt;
    } catch { job.receiptRetryAt = Date.now()+3600000; }
    persist();
    return;
  }
  if (["expired", "cancelled", "window_closed"].includes(job.phase)) return;
  if (job.agreement.mode !== "bounty" && await reconcilePayment(job,p,persist)) return;
  const beforeEvaluation = !job.evidence && !job.judgments.length && !job.decision && !job.evaluateTx && !job.finalizeTx;
  const recheckIntegrity = job.message === evidence.artifactMismatch && !job.bountyIntegrityRechecked &&
    !job.marketAppeal && !job.nativeDispute && !job.requesterResolution && !job.settlement && !job.scenario;
  const retryBountyEligibility = job.phase === "review" && beforeEvaluation && !job.bountyEntries && job.agreement.mode === "bounty" &&
    (recheckIntegrity || ["Submission exceeds text budget", "Unsupported submission media type"].includes(job.message ?? ""));
  const retryClaimMedia = job.phase === "review" && beforeEvaluation && !job.bountyEntries && job.agreement.mode !== "bounty" &&
    job.message === "Unsupported submission media type" && !job.claimSourceMediaRechecked;
  const unscored = (j:Judgment) => j.bradburyPhase===3 && !!j.tx && !!j.evmTx && !j.result && !j.contract && !j.replaces;
  const unresolvedReview = job.phase==="review" && !!job.evidence && !job.scenario && !job.decision && !job.evaluateTx &&
    !job.finalizeTx && !job.settlement && !job.requesterResolution && !job.nativeDispute && !job.marketAppeal;
  const retryUnscored = unresolvedReview &&
    (finalWithoutScore.has(job.message ?? "") || job.message===incompleteRanking) &&
    job.judgments.some(j=>unscored(j) && (!job.bountyEntries || finalWithoutScore.has(j.finalJuryIssue ?? "")));
  const firstMissing = job.judgments.findIndex(j => !!j.finalJuryIssue);
  const reconsiderRanking = unresolvedReview && job.message === incompleteRanking && job.agreement.mode === "bounty" &&
    firstMissing > 0 && job.judgments.slice(0, firstMissing).some(j => j.result?.success && j.result.score === 100) &&
    job.judgments.every(j => j.entryIssue || j.result || (j.finalJuryIssue && j.replaces));
  const held = job.phase === "review" && !retryBountyEligibility && !retryClaimMedia && !retryUnscored && !reconsiderRanking;
  const checkHeldVerdict=!!(held && job.decision && job.evidence && job.evaluateTx);
  if (held && !beforeEvaluation && !checkHeldVerdict) return;
  const save = () => {
    delete job.message;
    persist();
  };
  try {
    if (retryBountyEligibility || retryClaimMedia) {
      // Only reopen a collection hold before any evidence or jury is committed.
      if (retryBountyEligibility && recheckIntegrity) job.bountyIntegrityRechecked = true;
      if (retryClaimMedia) {job.claimMediaRechecked = true; job.claimSourceMediaRechecked = true;}
      job.phase = "tracked";
      save();
    }
    const s = await p.state(job.id);
    if (s.task.id === zeroHash) return;
    if (reconsiderRanking && s.verdict.issued) return;
    // Closing an unsubmitted task releases escrow. Its remaining reward can legitimately be zero.
    if ((job.phase === "tracked" || held) && beforeEvaluation && s.task.id === job.id &&
        s.task.mode === (job.agreement.mode === "bounty" ? bountyMode : claimMode) && s.config.evaluator.toLowerCase() === p.wallet &&
        !s.verdict.issued && s.task.deliverable === zeroHash && [5, 6].includes(s.task.status)) {
      delete job.submissionClosedAt;
      job.phase = s.task.status === 5 ? "expired" : "cancelled";
      save();
      return;
    }
    if (s.project && legacyProjectCandidate(job)) {
      if (!recoverablePhase(job,s,p.wallet)) return;
      const project=await recoverProjectBinding(job,p,s.now);
      if (project) {
        assertTerms({...job,project},s,p.wallet);
        job.project=project;
        job.phase="tracked";
        save();
      }
      return; // A fresh worker tick checks current terms before collecting evidence or starting a jury.
    }
    // A worker could voluntarily post a stake after an older worker had already enrolled the claim.
    if (held && beforeEvaluation && !job.bountyEntries && job.message === unsupportedTerms &&
        s.task.mode === claimMode && (s.task.stakeRequired || s.task.stakeAmount > 0n) && [0,1,7].includes(s.task.status)) {
      assertTerms(job,s,p.wallet);
      job.phase = "tracked";
      save();
      return;
    }
    if (held && !(checkHeldVerdict && s.verdict.issued && [4,6,9].includes(s.task.status))) return;
    if (p.observeDispute && job.decision && s.verdict.issued && [4,6,9].includes(s.task.status)) {
      if (!job.evaluateTx) job.evaluateTx = await p.recoverVerdict(job);
      if (!job.evaluateTx || await p.observeDispute(job,s.task.status)) {save();return;}
    }
    if (s.task.status === 9) {
      job.phase = "disputed";
      save();
      return;
    }
    if (s.verdict.issued) {
      if (!job.decision || !tempo.matches(job.decision, s.verdict))
        throw new Review("Recorded Taskmarket verdict differs from this ruling");
      if (!job.evaluateTx) {
        job.evaluateTx = await p.recoverVerdict(job);
        if (!job.evaluateTx) {
          persist();
          return;
        }
      }
      if (s.task.status === 8) {
        job.phase = "appealing";
        const time = await p.deadlineFromTransaction(job.evaluateTx, s.config.appealWindow);
        job.marketAppeal={evaluatedTx:job.evaluateTx,deadline:Math.floor(time/1000),resolver:address.parse(s.config.disputeResolver)};
        if (job.finalizeTx) await p.verifySent(job.finalizeTx);
        else if (s.now >= time) job.finalizeTx = await p.relay(job, "finalize-verdict");
      } else if ([4, 6].includes(s.task.status)) {
        const receipt = await p.settlement(job);
        if (receipt) {
          job.settlement = receipt;
          job.phase = "settled";
        }
      } else throw new Review("Unexpected task state after verdict");
      save();
      return;
    }
    assertTerms(job, s, p.wallet);
    let claimSubmittedAt: number | undefined;
    if (job.agreement.mode === "bounty") {
      const contest = s.contest;
      if (!contest || ![0,3].includes(s.task.status)) throw new Review("Bounty is outside its evaluation lifecycle");
      if (job.bountyDeadline !== contest.deadline) {
        job.bountyDeadline = contest.deadline;
        save();
      }
      if (s.now > contest.deadline) {
        const signed = job.judgments.find(j => j.signed && !j.tx);
        if (signed) { await p.judge(job,signed,save,contest.deadline); save(); return; }
        job.phase = "window_closed";
        save();
        return;
      }
      // At the expiry second submissions are still legal. Freeze only after the close.
      if (s.now <= Number(s.task.expiryTime) * 1000 || contest.count === 0n) return;
      if (!job.bountyEntries) {
        // A large collection can span several publication cycles or need a retry.
        // The window has closed, but no entry can be judged until the set is complete.
        if (!job.collectingEntries) {
          job.collectingEntries = true;
          save();
        }
        const collect = p.collectBounty ?? evidence.collectBounty;
        const entries = await collect(job,address.parse(s.task.requester),p.wallet,contest.count,
          (tx,worker,hash) => p.submissionBlock(tx,job.id,worker,hash),
          worker => (p.rejectedWorker ?? tempo.rejectedWorker)(job.id,worker,contest.block));
        if (!entries.length || BigInt(entries.length) !== contest.count) throw new Error("Incomplete bounty entry set");
        delete job.collectingEntries;
        job.bountyEntries = entries.map(({entryIssue, ...e}) => e);
        job.evidence = job.bountyEntries[0];
        job.judgments = entries.map((e,i) => ({milestone:"Entry " + (i+1) + " · " + e.worker, entryTx:e.submitTx,
          ...(e.entryIssue && {entryIssue:e.entryIssue})}));
        job.phase = "evaluating";
        save();
        return; // Recheck the chain after loading the files, before starting a jury.
      }
      if (BigInt(job.bountyEntries.length) !== contest.count)
        throw new Review("The active bounty entry set changed during evaluation");
    } else {
      if (s.task.status !== 7) {
        if (job.evidence || ![0, 1].includes(s.task.status))
          throw new Review("Task left the expected review lifecycle");
        const expiry = Number(s.task.expiryTime);
        const closedAt = beforeEvaluation && s.task.deliverable === zeroHash && expiry > 0 && s.now > expiry * 1000
          ? expiry : undefined;
        if (job.submissionClosedAt !== closedAt || job.message) {
          job.submissionClosedAt = closedAt;
          save();
        }
        return;
      }
      if (job.submissionClosedAt !== undefined) {
        delete job.submissionClosedAt;
        save();
      }
      const source = {
        worker: address.parse(s.task.worker),
        requester: address.parse(s.task.requester),
        evaluator: p.wallet,
        deliverable: s.task.deliverable,
      };
      if (
        source.worker === zeroAddress ||
        source.worker === source.requester ||
        source.worker === source.evaluator ||
        source.requester === source.evaluator
      )
        throw new Review("Expected distinct requester, evaluator and assigned worker");
      if (!job.evidence) {
        job.evidence = await p.collect(job, source, (tx) =>
          p.submissionBlock(tx, job.id, source.worker, source.deliverable),
        );
        job.workerStake = s.workerStake;
        job.judgments = job.agreement.milestones.map((m) => ({ milestone: m.id }));
        job.phase = "evaluating";
        save();
      }
      if (
        job.workerStake?.units !== s.workerStake?.units || job.workerStake?.penaltyTo !== s.workerStake?.penaltyTo ||
        job.evidence.worker !== source.worker ||
        job.evidence.deliverable !== source.deliverable ||
        job.evidence.requester !== source.requester
      )
        throw new Review("Assignment or deliverable changed after evaluation started");
      // Revision 31 starts the review at the submission block. The API can lag the contract status.
      claimSubmittedAt = await p.deadlineFromTransaction(job.evidence.submitTx, 0);
      if (claimSubmittedAt + s.config.evaluationWindow * 1000 < s.now)
        throw new Review("Evaluation deadline passed");
    }
    // Older workers could mark a leader timeout as unscored while other entries were still
    // running. Recheck it in the same round-robin queue with the usual onchain and deadline guards.
    if (retryUnscored || (job.phase === "evaluating" && job.bountyEntries && !job.scenario && !job.decision)) {
      for (const candidate of job.judgments) {
        if (unscored(candidate) && finalWithoutScore.has(candidate.finalJuryIssue ?? ""))
          delete candidate.finalJuryIssue;
      }
    }
    if (retryUnscored) {
      job.phase = "evaluating";
      save();
      return;
    }
    const unfinished = job.judgments.filter(r => !r.entryIssue && !r.finalJuryIssue && !r.result);
    const j = nextJudgment(job, unfinished, allowFreshRuling);
    if (!j && unfinished.length) return;
    if (job.project && ((!j && job.decision && !job.evaluateTx) || (j && !j.tx && !j.evmTx && !j.signed))) {
      const project = await (p.recheckProject ?? verifyPublicProject)(await (p.taskDetail ?? evidence.taskDetail)(job.id),s.project);
      if (project?.fundingTx !== job.project.fundingTx || job.bountyEntries?.some(entry =>
        [job.project!.owner,job.project!.operator,job.project!.creator,job.project!.pool].includes(entry.worker)))
        throw new Review("The project funding or worker authority changed before evaluation");
    }
    if (j) {
      if (!j.signed && !j.tx && !j.evmTx && !j.contract) {
        if (p.casePublished && !p.casePublished(job)) return;
        if (!j.replaces) {
          const submittedAt = claimSubmittedAt ?? await p.deadlineFromTransaction(entryEvidence(job,j).submitTx, 0);
          j.submittedAtUTC = new Date(submittedAt).toISOString();
          j.taskExpiresAtUTC = new Date(Number(s.task.expiryTime) * 1000).toISOString();
        }
      }
      await p.judge(job, j, save, s.contest?.deadline ?? claimSubmittedAt! + s.config.evaluationWindow * 1000);
      save();
      return;
    }
    if (!job.decision) {
      job.decision = decide(job);
      job.phase = "ready";
      save();
      return;
    }
    // Continue checking Tempo every tick. A failed payee check needs time to change.
    // Retry the same award and idempotency key, more often near the cutoff.
    if (!job.evaluateTx && /^Taskmarket task evaluate failed \((payee_tap_required|task_requirement_not_met)\)$/.test(job.message ?? "")) {
      const deadline = s.contest?.deadline ?? claimSubmittedAt! + s.config.evaluationWindow * 1000;
      const delay = Math.min(300_000, Math.max(0, (deadline - s.now) / 4));
      const age = Date.now() - Date.parse(job.updated);
      if (age >= 0 && age < delay) return;
    }
    if (job.evaluateTx) await p.verifySent(job.evaluateTx);
    else job.evaluateTx = await p.relay(job, "evaluate");
    save();
  } catch (err) {
    if (held || (job.phase === "review" && (reconsiderRanking || retryUnscored) && !(err instanceof Review)))
      return; // Keep a recoverable hold eligible after a transient chain or index lookup failure.
    if (err instanceof Review && !job.nativeDispute) job.phase = "review";
    const message =
      err instanceof Error && "shortMessage" in err && typeof err.shortMessage === "string"
        ? err.shortMessage
        : err instanceof Error
          ? err.message
          : "Service unavailable";
    job.message = message
      .replace(/0x[0-9a-f]{65,}/gi, "[transaction data]")
      .replace(/https?:\/\/\S+\?\S+/g, "[signed URL]")
      .slice(0, 400);
    persist();
  }
}
