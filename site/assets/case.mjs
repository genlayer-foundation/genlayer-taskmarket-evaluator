import {renderSettlement} from "./settlement.mjs";
import {claimFileIssue, deliveryNote, displayCase, evidenceLabel, caseOutcome, juryLabels, juryStage, missedSubmissionText, milestoneLabel, rulingLinks} from "./jury.mjs";
import * as guidance from "./eligibility-reasons.mjs";
import {linkedRoster} from "./bounty-roster.mjs";
import {appendJury} from "./jury-history.mjs";
import {appendChallenge} from "./appeal.mjs";
const query = new URLSearchParams(location.search);
const network = query.get("network"), task = query.get("task");
const validId = value => /^0x[a-f0-9]{64}$/.test(value || "");
const statusLine = document.querySelector("#status"), list = document.querySelector("#milestones");
const page = document.querySelector("#task");
const guide = document.querySelector(".case-guide");
function el(tag, text) { const node = document.createElement(tag); node.textContent = text; return node; }
function link(label, url) { const a = el("a", label); a.href = url; a.className = "text-link"; return a; }
let last = "", connected = false;
let current = [];
function render(data) {
  const outcome = caseOutcome(data);
  const stage = juryStage(data.phase, data.milestones, data.submissionClosedAt);
  const closed = stage === "window_closed";
  const decisionLabel = data.milestones.length && data.milestones.every(m => m.entryIssue) ? "Bounty eligibility decision" : "Final jury decision";
  const outside = data.phase === "settled" && !data.evaluatorVerdict && !data.nativeDispute && !data.marketAppeal;
  const legs = data.settlement?.transfers;
  const outsidePayment = outside && legs?.find(leg => leg.role === "worker");
  const outsideAward = outsidePayment && data.bounty;
  const expiryRefund = outside && data.bounty &&
    validId(data.settlement?.tx) && legs?.length === 1 && legs[0].role === "buyer_refund";
  statusLine.textContent = expiryRefund ? "Buyer refunded on Taskmarket · " + juryLabels.no_verdict :
    outsidePayment ? "Worker paid on Taskmarket · " + (outcome && !outsideAward ? juryLabels[outcome] : juryLabels.no_verdict) :
    closed ? juryLabels.window_closed :
    outcome ? decisionLabel + " · " + juryLabels[outcome] : juryLabels[stage];
  const content = JSON.stringify(data);
  current = data.milestones;
  if (content === last) return;
  if (guide) guide.hidden = Boolean(claimFileIssue(current));
  last = content;
  const expanded = new Set(Array.from(list.querySelectorAll("details[data-jury-group][open]"), d => d.dataset.juryGroup));
  list.replaceChildren();
  const note = deliveryNote(data);
  if (note) list.append(el("p", note));
  if (stage === "entries_open" || stage === "enrolled") {
    const images = data.milestones.some(m => m.status?.endsWith(" · still images accepted"));
    const limits = el("p", "The jury reads up to 48 KiB of public UTF-8 text or supported source code per submission. " +
      (images ? guidance.stillImageGuide : "This case uses text-only rules. Its jury cannot inspect images or other binary attachments.") +
      (stage === "entries_open" ? " One unsupported file makes the whole entry ineligible. Check Taskmarket for the submission deadline." : "") +
      (data.milestones.some(m => m.webDomains?.length) ? "" : " If the task uses automatic research, the jury can read up to six pages per entry or milestone."));
    limits.className = "file-notice";
    list.append(limits);
  }
  if (stage === "awaiting_buyer") list.append(el("p", missedSubmissionText(data.submissionClosedAt)));
  if (data.bounty?.deadline) list.append(el("p","Taskmarket evaluator deadline · " + new Date(data.bounty.deadline).toUTCString()));
  if ((closed || expiryRefund || outsideAward) && outcome) list.append(el("p","Jury decision · " + juryLabels[outcome]));
  if (data.bounty?.winner) list.append(el("p","Jury selection · " + data.bounty.winner));
  if (outsideAward && data.bounty.winner && data.bounty.winner !== outsidePayment.recipient)
    list.append(el("p","Taskmarket paid a different entrant after the evaluator was removed."));
  if (closed) list.append(el("p","Taskmarket did not record an Internet Court verdict before the deadline. Check Taskmarket for the current escrow status."));
  else if (outcome === "evidence_limited" && data.phase === "review" && !data.settlement && !data.marketAppeal && !data.nativeDispute)
    list.append(el("p","Internet Court issued no payment verdict. Check the task on Taskmarket for the current escrow status and available actions."));
  for (const m of data.milestones) {
    const card = el("article", ""); card.className = "live-milestone";
    card.append(el("h2",milestoneLabel(m)), el("p",m.milestone));
    if (!claimFileIssue([m])) card.append(el("p",m.entryIssue || evidenceLabel(m.webDomains)));
    if (validId(m.originalJury)) {
      const replacement = m.status === "Awaiting replacement jury" ? "A replacement jury is pending."
        : m.status === "Finalized" ? "The replacement jury has finished its review."
        : "This is the replacement jury.";
      card.append(el("p","The first jury closed without a verdict. " + replacement + " The original evidence and rules still apply."),
        link("View the original jury","https://scan.bradbury.genlayer.com/tx/" + m.originalJury));
    }
    if (m.refreshPending) card.append(el("p","Last observed ruling. Reconnecting to Bradbury. Open the ruling to check the current appeal status."));
    if (validId(m.entryTx)) {
      card.append(link(m.entryTx === data.bounty?.winningEntry ? "Selected entry · verify submission" : "Verify submitted entry",
        (network === "tempo-mainnet" ? "https://explore.tempo.xyz/tx/" : "https://explore.testnet.tempo.xyz/tx/") + m.entryTx));
    }
    if (m.status === "Finalized" && ["approve","reject"].includes(m.result?.verdict) && Number.isInteger(m.score))
      card.append(el("p","Final jury score · " + m.score + "/100"));
    if (m.result && (m.status === "Finalized" || (m.status === "Accepted" && m.decision)))
      card.append(el("h3","Jury reasoning"),el("p",m.result.reasoning));
    if (validId(m.tx)) {
      appendJury(card, m);
      for (const receipt of rulingLinks(m)) card.append(link(receipt.label, receipt.url));
      card.append(el("code",m.tx));
    }
    appendChallenge(card, m, network, () => connected && current.some(item => item.tx === m.tx &&
      !item.refreshPending && !item.quoteStale && item.decision === m.decision && item.status === m.status && item.deadline === m.deadline &&
      item.quote?.bond === m.quote?.bond && item.quote?.funding === m.quote?.funding));
    const unavailable = m.bradburyPhase === 3 && m.decision && Number.isSafeInteger(m.deadline) &&
      !m.refreshPending && !m.quoteStale && !m.quote && m.deadline*1000 > Date.now() &&
      ["Accepted","Undetermined","Validators timeout","Leader timeout"].includes(m.status);
    if (unavailable) {
      const notice = el("p", "Bradbury is not accepting an appeal on this decision right now. This page checks again automatically.");
      notice.dataset.appealUnavailable = String(m.deadline*1000);
      card.append(notice);
    }
    if (m.decision && Number.isSafeInteger(m.deadline) && validId(m.tx)) {
      const epoch = m.deadline * 1000;
      card.append(el("p","Decision " + m.decision + (unavailable ? " · Decision deadline " : " · Appeal deadline ") +
        new Date(epoch).toISOString().replace("T"," ").replace(".000Z"," UTC")));
      const clock = el("strong",""); clock.dataset.deadline = String(epoch); card.append(clock);
    }
    if (!unavailable && !m.refreshPending && m.bradburyPhase === 3 && validId(m.tx) && !["Finalized","Canceled"].includes(m.status)) {
      const commands = el("details",""); commands.dataset.expires = String((m.deadline || 0) * 1000);
      commands.append(el("summary", m.decision ? "Check the quote and appeal with the GenLayer CLI" : "Prepare the commands for this ruling"),
        el("p","Once the jury has issued an eligible decision, check the quote. Use the second command only if you want to fund an appeal from your wallet."),
        el("pre","genlayer network set testnet-bradbury\ngenlayer appeal-bond " + m.tx + "\ngenlayer appeal " + m.tx));
      card.append(commands);
    }
    list.append(card);
  }
  if (expiryRefund) {
    list.append(el("p","Taskmarket refunded the buyer after the bounty expired. Internet Court issued no payment verdict."));
  } else if (outsideAward) {
    list.append(el("p","Internet Court issued no payment verdict. The receipt shows who Taskmarket paid."));
  } else if (outsidePayment) {
    list.append(el("p","Tempo confirms the worker payout. The receipt lists the reward and any returned stake."));
  } else if (data.phase === "settled" && outcome === "needs_review")
    list.append(el("p", "The buyer rejected the delivery after the evaluator timeout. The settlement receipt shows the buyer’s refund and the worker’s rejection fee."));
  if (data.phase === "settled") list.append(link("View settlement receipt","/explorer?network=" + network + "&case=" + task));
  for (const d of list.querySelectorAll("details[data-jury-group]")) d.open = expanded.has(d.dataset.juryGroup);
  renderSettlement(list,data,network === "tempo-mainnet" ? "https://explore.tempo.xyz/tx/" : "https://explore.testnet.tempo.xyz/tx/",network === "tempo-mainnet" ? "OUSD" : "test OUSD");
  countdown();
}
function countdown() {
  for (const note of list.querySelectorAll("[data-appeal-unavailable]"))
    note.hidden = Number(note.dataset.appealUnavailable) <= Date.now();
  for (const section of list.querySelectorAll(".appeal-action")) section.updateChallenge();
  for (const node of list.querySelectorAll("[data-deadline]")) {
    const secs = Math.ceil((Number(node.dataset.deadline) - Date.now()) / 1000);
    node.textContent = secs > 0 ? secs + " seconds remaining by your device clock" : "The recorded appeal deadline has passed.";
  }
  for (const commands of list.querySelectorAll("details[data-expires]")) {
    const expires = Number(commands.dataset.expires);
    commands.hidden = !connected || (expires !== 0 && expires <= Date.now());
  }
}
function recheckHold() {
  if (document.hidden) document.addEventListener("visibilitychange", recheckHold, {once:true});
  else refresh();
}
async function refresh() {
  try {
    const response = await fetch("/cases/" + network + "/" + task + ".json", {cache:"no-store", signal:AbortSignal.timeout(4500)});
    if (!response.ok) throw Error();
    const record = await response.json();
    const data = displayCase(record, response.headers.get("date"));
    if (data.id !== task || data.network !== network || !Array.isArray(data.milestones)) throw Error();
    connected = true; render(data);
    const juryComplete = data.milestones.every(m =>
      !m.tx || m.status === "Canceled" || (m.status === "Finalized" && (m.bradburyPhase !== 3 || linkedRoster(m) || (m.rounds?.length && !m.refreshPending && !m.juryStale))));
    if (juryComplete && ["settled","expired","cancelled"].includes(record.phase)) return;
    if (juryComplete && record.phase === "window_closed") {
      if (record.bounty && record.milestones.some(m => m.entryTx)) setTimeout(recheckHold, 300_000);
      return;
    }
    // A held bounty can still receive a Taskmarket receipt after the displayed cutoff.
    if (juryComplete && record.phase === "review") {
      setTimeout(recheckHold, 30_000);
      return;
    }
  } catch {
    connected = false;
    statusLine.textContent = !last ? "Case data unavailable. Retrying…" :
      current.some(m => validId(m.tx)) ? "Live updates interrupted. Check the linked Bradbury transaction for the current decision." :
      "Live updates interrupted. Check Taskmarket for the latest job status.";
    countdown();
  }
  setTimeout(refresh, 1000);
}
if (["tempo-mainnet","tempo-testnet"].includes(network) && validId(task)) {
  page.href = (network === "tempo-mainnet" ? "https://taskmarket.dev" : "https://testnet-market.daydreams.systems") + "/tasks/" + task;
  page.hidden = false; setInterval(countdown, 1000); refresh();
} else statusLine.textContent = "Find your Taskmarket job in the explorer and open its live jury record.";
