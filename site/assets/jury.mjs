"use strict";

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

export function juryStage(phase, milestones, submissionClosedAt) {
  if (phase === "tracked" && Number.isSafeInteger(submissionClosedAt) && submissionClosedAt > 0 &&
      milestones.every(m => !m.tx)) return "awaiting_buyer";
  if (phase === "window_closed" || (phase === "review" && milestones.some(m => m.status === "Evaluator deadline passed"))) return "window_closed";
  if (phase === "tracked" && milestones.some(m => m.status === "Awaiting close of entries")) return "entries_open";
  if (milestones.some(m => m.status?.startsWith("Appeal "))) return "appeal";
  if (milestones.some(m => m.status === "Accepted" && m.decision)) return "provisional";
  if (phase === "expired" || phase === "cancelled") return phase;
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
