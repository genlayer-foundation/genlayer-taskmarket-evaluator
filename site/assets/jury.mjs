"use strict";
import {linkedRoster} from "./bounty-roster.mjs";

export function rulingLinks(m) {
  const phase = m.bradburyPhase ?? 2;
  if (phase !== 2 && phase !== 3) return [];
  const hash = /^0x[0-9a-f]{64}$/i;
  const links = [];
  if (phase === 3 && hash.test(m.tx))
    links.push({ label: "Inspect Phase 3 ruling", url: "https://scan.bradbury.genlayer.com/tx/" + m.tx });
  if (hash.test(m.evmTx))
    links.push({ label: "Inspect Phase " + phase + " deployment receipt", url: "https://scan.testnet-chain.genlayer.com/tx/" + m.evmTx });
  return links;
}

export const juryLabels = {
  approve: "Approved", reject: "Rejected", partial: "Partial award", needs_review: "Payment decision withheld",
  evidence_limited: "Insufficient evidence for a payment decision", error: "Evaluation failed", no_verdict: "No payment verdict", finalized: "Jury rulings finalized", enrolled: "Awaiting submission",
  submitted: "Awaiting jury", judging: "Jury deliberating", provisional: "Provisional decision", appeal: "Appeal in progress",
  awaiting_buyer: "Submission deadline passed · awaiting buyer action",
  collecting: "Verifying entries",
  entries_open: "Awaiting close of entries", window_closed: "Evaluator deadline passed", expired: "Task expired", cancelled: "Task cancelled", paused: "Evaluation paused", finalizing: "Finalizing evaluation",
};

export function missedSubmissionText(timestamp) {
  return "The submission window closed on " + new Date(timestamp * 1000).toUTCString() +
    " without a delivery. The buyer can manage the escrow on Taskmarket.";
}

export function evidenceLabel(domains, brief = "") {
  const declaration = brief.match(/^Faucet evidence: observed-24h\/v1 (https:\/\/[^\s]+)$/m);
  if (declaration && URL.canParse(declaration[1]))
    return "The buyer named " + new URL(declaration[1]).hostname + " as the dispensing log for this bounty.";
  return Array.isArray(domains) && domains.length
    ? "The jury reads the submitted files and cited public pages from " + domains.join(", ") + "."
    : /^[ \t]*Web evidence[ \t]*:[ \t]*none[ \t]*$/im.test(brief)
    ? "The buyer chose a files-only review."
    : "The jury reviews the verified submission. Check its reasoning for any public sources used.";
}

function unavailable(m) {
  return m.result?.verdict === "error" && (m.evidenceLimited || m.result.reasoning?.startsWith("Evidence unavailable. ") ||
    m.result.reasoning?.startsWith("The agreed files cannot establish: "));
}

export function milestoneLabel(m) {
  if (m.status === "Finalized") {
    if (unavailable(m)) return juryLabels.evidence_limited;
    if (m.result?.verdict) return juryLabels[m.result.verdict];
    if (!m.refreshPending && !m.juryStale && m.rounds?.at(-1)?.result === 2) return "Jury disagreed · no verified verdict";
    return "Transaction finalized · no verified verdict";
  }
  if (m.status === "Accepted" && m.decision) {
    if (unavailable(m)) return "Provisional decision · insufficient evidence";
    const outcome = {approve: "approve", reject: "reject", needs_review: "withhold payment decision", error: "ruling error"};
    return outcome[m.result?.verdict] ? "Provisional decision · " + outcome[m.result.verdict] : juryLabels.provisional;
  }
  if (m.status?.startsWith("Appeal ")) return juryLabels.appeal;
  return m.status === "Awaiting jury" ? "Awaiting jury" : m.status || juryLabels.judging;
}

// A historical bounty may stay on a review hold even after its verdict
// window closes. Use the case response time, never a participant's clock.
// This only describes the evaluator window. It says nothing about a refund.
export function displayCase(record, responseDate) {
  const b = record.bounty;
  if (record.phase === "review" && Number.isSafeInteger(b?.deadline) && b.deadline >= 1e12 &&
      Date.parse(responseDate) > b.deadline && !b.verdict && !b.winner && !b.winningEntry &&
      !record.evaluatorVerdict && !record.settlement && !record.nativeDispute && !record.marketAppeal)
    return {...record, phase:"window_closed"};
  return record;
}

const delivery = {
  ready: "The jury has decided. Internet Court is waiting for confirmation from Taskmarket.",
  verdict_receipt_pending: "The verdict transaction was submitted. Internet Court is checking for confirmation on Tempo.",
  verdict_processing: "Taskmarket is still processing the verdict request.",
  verdict_reconciliation: "Taskmarket reported an earlier request for this verdict. Its outcome is still unconfirmed.",
  verdict_fee_check: "Taskmarket reported a problem with the verdict submission fee.",
  award_restricted: "Taskmarket reported a transfer restriction.",
  award_tap_required: "Taskmarket requires the winning wallet to be TAP Verified at payout. The winner needs to restore verification on that wallet. Internet Court will retry the same award.",
  verdict_requirement_unmet: "Taskmarket blocked the verdict because a task requirement was not met. Internet Court will retry the same decision.",
  verdict_not_accepted: "Taskmarket did not accept the verdict request. Internet Court will retry the same decision.",
  verdict_rate_limited: "Taskmarket limited requests. Internet Court will retry the same decision.",
  verdict_retrying: "Internet Court is retrying delivery of the verdict to Taskmarket."
};

function exhaustedJury(milestones) {
  return milestones?.every(m => m.entryIssue || m.status === "Finalized") &&
    milestones.some(m => m.tx && m.originalJury && m.originalJury !== m.tx && m.status === "Finalized" &&
      !m.result && m.score == null && !m.juryStale && !m.refreshPending && (m.rounds?.length || linkedRoster(m)));
}

const fileIssues = new Map([
  ["Submission exceeds 48 KiB", "The submitted text exceeds the 48 KiB limit."],
  ["Unsupported submission format", "The submission includes an unsupported file type."],
  ["Invalid UTF-8 submission", "The submitted files contain invalid UTF-8 text."],
]);

export function claimFileIssue(milestones) {
  const status = milestones?.[0]?.status;
  if (fileIssues.has(status) && milestones.every(m => m.status === status && !m.tx && !m.entryTx && !m.originalJury && !m.result))
    return fileIssues.get(status);
}

export function deliveryNote(record) {
  if (!record || record.settlement || record.marketAppeal || record.nativeDispute) return;
  if (record.phase === "review" && !record.bounty && !record.evaluatorVerdict) {
    const issue = claimFileIssue(record.milestones);
    if (issue) return issue + " No jury started, so there is no ruling to appeal. GIFs, animated files, PDFs, audio and video are unsupported. Check Taskmarket for available actions.";
  }
  if (record.evaluatorVerdict && Object.hasOwn(delivery, record.phase))
    return delivery[record.phase] + " Payment is unconfirmed.";
  if (record.phase === "review" && !record.evaluatorVerdict && !record.bounty?.verdict && !record.bounty?.winner &&
      !record.bounty?.winningEntry && exhaustedJury(record.milestones))
    return record.bounty
      ? "A replacement jury closed without a score. Internet Court cannot count a missing score as zero. No winner has been confirmed."
      : "Both juries closed without a verified verdict on the work. Internet Court could not issue a payment decision. Check Taskmarket for the current escrow status.";
}

export function juryStage(phase, milestones, submissionClosedAt) {
  if (phase === "tracked" && Number.isSafeInteger(submissionClosedAt) && submissionClosedAt > 0 &&
      milestones.every(m => !m.tx)) return "awaiting_buyer";
  if (phase === "window_closed" || (phase === "review" && milestones.some(m => m.status === "Evaluator deadline passed"))) return "window_closed";
  if (phase === "tracked" && milestones.some(m => m.status === juryLabels.collecting)) return "collecting";
  if (phase === "tracked" && milestones.some(m => m.status?.startsWith("Awaiting close of entries"))) return "entries_open";
  if (milestones.some(m => m.status?.startsWith("Appeal "))) return "appeal";
  if (milestones.some(m => m.status === "Accepted" && m.decision)) return "provisional";
  if (phase === "expired" || phase === "cancelled") return phase;
  if (phase === "review" && (claimFileIssue(milestones) || exhaustedJury(milestones))) return "no_verdict";
  if (phase === "review" || phase === "disputed") return "paused";
  if (phase === "tracked" && !milestones.some(m => m.tx)) return "enrolled";
  if (milestones.length && milestones.every(m => m.status === "Finalized" || m.entryIssue)) return "finalizing";
  if (!milestones.some(m => m.tx)) return "submitted";
  return "judging";
}

export function finalOutcome(milestones) {
  if (!milestones.length || !milestones.every(m => m.status === "Finalized" && m.result?.verdict)) return null;
  const verdicts = new Set(milestones.map(m => m.result.verdict));
  if (verdicts.has("error")) return milestones.some(m => m.result.verdict === "error" && !unavailable(m)) ? "error" : "evidence_limited";
  if (verdicts.has("needs_review")) return "needs_review";
  return verdicts.size === 1 ? milestones[0].result.verdict : "finalized";
}

export function caseOutcome(record, feedVerdict) {
  // A resolver's verdict governs the eventual transfers. The headline follows the original jury decision.
  if (["approve", "partial", "reject"].includes(record.evaluatorVerdict)) return record.evaluatorVerdict;
  if (feedVerdict === "error" && finalOutcome(record.milestones ?? []) === "evidence_limited") return "evidence_limited";
  if (["approve", "partial", "reject", "needs_review", "error", "no_verdict"].includes(feedVerdict)) return feedVerdict;
  if (record.bounty) return record.bounty.verdict || feedVerdict || null;
  return finalOutcome(record.milestones);
}
