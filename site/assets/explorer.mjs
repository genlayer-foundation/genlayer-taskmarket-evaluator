import {settledBounty} from "./settled-bounty.mjs";
import * as guidance from "./eligibility-reasons.mjs";
import {renderSettlement} from "./settlement.mjs";
import {claimFileIssue, deliveryNote, displayCase, evidenceLabel, caseOutcome, juryLabels, juryStage, missedSubmissionText, milestoneLabel, rulingLinks} from "./jury.mjs";

const {eligibilityReasons} = guidance;
const form = document.querySelector("#filters");
const statusLine = document.querySelector("#status");
const records = document.querySelector("#records");
const retry = document.querySelector("#retry");
const clear = document.querySelector("#clear");
const params = new URLSearchParams(location.search);
// The original case permalinks were issued exclusively for Tempo testnet.
if (params.has("case") && !params.has("network")) params.set("network", "tempo-testnet");
const networks = {
  "tempo-mainnet": {label: "Tempo mainnet", token: "OUSD", task: "https://taskmarket.dev/tasks/", tx: "https://explore.tempo.xyz/tx/"},
  "tempo-testnet": {label: "Tempo testnet", token: "test OUSD", task: "https://testnet-market.daydreams.systems/tasks/", tx: "https://explore.testnet.tempo.xyz/tx/"},
};
const transaction = /^0x[0-9a-f]{64}$/i;
const units = /^\d{1,31}$/;
const date = new Intl.DateTimeFormat("en", {day: "numeric", month: "long", year: "numeric", timeZone: "UTC"});
const live = new Map();
const nextLiveCheck = new Map();
const staleLive = new Set();
const caseKey = row => row.network + "/" + row.id;
let cases = [];
let incomplete = false;
let ready = false;
let busy = false;
let nextIndex = 0;
let lastRender;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function link(label, url) {
  const node = element("a", label);
  node.href = url;
  return node;
}

function money(amount, token) {
  const value = BigInt(amount);
  const decimals = (value % 1000000n).toString().padStart(6, "0").replace(/0+$/, "");
  return (value / 1000000n).toLocaleString("en") + (decimals ? "." + decimals : "") + " " + token;
}

function validIdentity(row) {
  return row?.venue === "taskmarket" && typeof row.network === "string" && Object.hasOwn(networks, row.network) &&
    typeof row.id === "string" && transaction.test(row.id);
}

// A local selection survives a missed verdict window. Verify it against
// the approved entry independently of where Taskmarket sent the funds.
function validExternalSelection(row) {
  if (row.winner === undefined && row.winningEntry === undefined) return row.rankingProof === undefined;
  if (!/^0x[0-9a-f]{40}$/.test(row.winner) || !transaction.test(row.winningEntry) ||
      row.verdict !== "no_verdict" || !Array.isArray(row.rulings)) return false;
  const matches = row.rulings.filter(r => r?.entryTx === row.winningEntry);
  const entry = matches[0];
  return matches.length === 1 && entry.result === "approve" && entry.priceUnits === row.amountUnits &&
    Number.isInteger(entry.score) && entry.score >= 70 && entry.score <= 100 &&
    (row.rankingProof === undefined || (row.rankingProof === "perfect-tiebreak" && entry.score === 100)) &&
    typeof entry.milestone === "string" && entry.milestone.endsWith(" · " + row.winner);
}

function validRecord(row, group) {
  if (!validIdentity(row) || row.reasonCode !== undefined || typeof row.brief !== "string" ||
      !(row.rulingNetwork === "bradbury-testnet" || (row.network === "tempo-testnet" && row.rulingNetwork === undefined))) return false;
  const settled = group === "evaluations", active = group === "inProgress";
  if (!Number.isFinite(Date.parse(settled ? row.completedAt : row.updatedAt))) return false;
  if (settled) {
    if (row.settledBy === "taskmarket") {
      if (row.settlement?.tx !== row.settlementTx ||
          !["error","needs_review","no_verdict"].includes(row.verdict)) return false;
      if (row.settlementKind === "refund" || row.mode === "bounty") {
        const legs = row.settlement?.transfers;
        const refund = row.settlementKind === "refund";
        if (row.mode !== "bounty" || !validExternalSelection(row) || row.marketAppeal || row.nativeDispute ||
            !Array.isArray(legs) || legs.length !== 1 || legs[0]?.role !== (refund ? "buyer_refund" : "worker") ||
            legs[0].units !== row.amountUnits || !/^0x[0-9a-f]{40}$/.test(legs[0].recipient)) return false;
        if (!refund && (!Array.isArray(row.rulings) || !row.rulings.some(r =>
          transaction.test(r?.entryTx) && r.priceUnits === legs[0].units &&
          typeof r.milestone === "string" && r.milestone.endsWith(" · " + legs[0].recipient)))) return false;
      }
    } else if (row.settledBy !== undefined && (row.settledBy !== "requester" || row.verdict !== "needs_review" ||
        row.settlementKind !== "refund" || !units.test(row.workerFeeUnits) || !transaction.test(row.timeoutTx))) return false;
    if (!transaction.test(row.settlementTx) || !["payment","refund"].includes(row.settlementKind) || !units.test(row.amountUnits)) return false;
  } else if (row.settlementTx || !units.test(row.rewardUnits)) return false;
  if (group === "closed") {
    if (row.phase !== "window_closed" || row.mode !== "bounty" || row.verdict !== undefined) return false;
  } else if (active) {
    if (!["tracked","evaluating","review","disputed","appealing","ready"].includes(row.phase)) return false;
  } else {
    const outcomes = ["approve","partial","reject"];
    if (!settled || row.settledBy === "requester") outcomes.push("needs_review");
    if (!settled) outcomes.push("finalized","error");
    if (row.settledBy === "taskmarket") outcomes.push("error","no_verdict","needs_review");
    if (!outcomes.includes(row.verdict)) return false;
  }
  return Array.isArray(row.rulings) && row.rulings.length > 0 && row.rulings.every(m => {
    if (!m || typeof m.milestone !== "string" || typeof m.rubric !== "string" || !units.test(m.priceUnits)) return false;
    if (m.webDomains !== undefined && !(Array.isArray(m.webDomains) && m.webDomains.every(h => typeof h === "string"))) return false;
    if (m.entryIssue !== undefined) return row.mode === "bounty" && transaction.test(m.entryTx) &&
      !m.tx && !m.result && typeof m.entryIssue === "string";
    // The jury can finish ranking before a Taskmarket payout gate blocks delivery.
    // A closed window retains its ranking proof and has no payment verdict.
    if (m.unscored === true) return row.mode === "bounty" && row.rankingProof === "perfect-tiebreak" &&
      (row.verdict === "approve" || group === "closed" || (settled && row.settledBy === "taskmarket")) &&
      transaction.test(row.winningEntry) && transaction.test(m.entryTx) &&
      transaction.test(m.tx) && m.score === undefined && m.result === undefined;
    if ((active || group === "closed" || row.settledBy === "taskmarket") && m.result === undefined) return m.tx === undefined || transaction.test(m.tx);
    return transaction.test(m.tx) && typeof m.reason === "string" && ["approve","reject","needs_review","error"].includes(m.result);
  });
}

function milestones(row, snapshot) {
  const observed = snapshot || row;
  let waiting = "Awaiting jury";
  if (observed.phase === "tracked") {
    waiting = row.mode === "bounty" ? "Awaiting close of entries" :
      observed.submissionClosedAt ? "No submission received" : "Awaiting submission";
  } else if (observed.phase === "window_closed") waiting = "Evaluator deadline passed";
  else if (snapshot?.phase === "review" && !snapshot.bounty && row.mode !== "bounty" &&
      row.rulings.every(r => !r.tx && !r.result) && claimFileIssue(snapshot.milestones))
    waiting = snapshot.milestones[0].status;
  return row.rulings.map(r => {
    const base = {milestone: r.milestone, tx: r.tx, evmTx: r.evmTx, bradburyPhase: r.bradburyPhase,
      status: row.settledBy === "taskmarket" ? "No verified jury decision" : r.tx ? "Pending" : waiting};
    if (r.entryIssue) return {...base, status:"Ineligible entry", entryIssue:r.entryIssue};
    if (r.unscored) return {...base, status:"Finalized"};
    if (r.result) return {...base, status: "Finalized", result: {verdict: r.result, reasoning: r.reason}};
    const m = snapshot?.milestones.find(item => item.milestone === r.milestone);
    // The index has no attachment policy. Only the matching live record
    // distinguishes a text-only enrollment from a new image-enabled case.
    if (m && observed.phase === "tracked" && !m.tx && !r.tx) {
      if (row.mode === "bounty" && m.status === juryLabels.collecting) return {...base, status:m.status};
      if (m.status === waiting + " · still images accepted") return {...base, stillImages:true};
      if (m.status === waiting) return {...base, stillImages:false};
    }
    if (!m || !transaction.test(m.tx) || (r.tx && m.tx !== r.tx)) return base;
    return m;
  });
}

function caseCard({row, stage, ms, inProgress, stale, submissionClosedAt, note, timestamp}, expanded) {
  const network = networks[row.network], key = caseKey(row);
  const card = element("article", undefined, "case");
  card.dataset.key = key;
  const meta = element("div", undefined, "case-meta");
  const buyerAction = stage === "awaiting_buyer";
  // Polling Taskmarket can advance updatedAt long after the jury ruled.
  const updated = !row.settlementTx && !buyerAction;
  const time = element("time", (updated ? "Updated " : "") + date.format(new Date(timestamp)));
  time.dateTime = timestamp;
  const fileIssue = claimFileIssue(ms);
  let category = inProgress ? "Case in progress" : "Final jury decision";
  if (!inProgress && ms.length && ms.every(m => m.entryIssue)) category = "Bounty eligibility decision";
  if (buyerAction) category = "Escrow pending";
  if (stage === "no_verdict") category = fileIssue ? "Outside file limits" : "Jury review complete";
  if (row.settledBy === "taskmarket") category = row.settlementKind === "refund" ?
    "Buyer refunded on Taskmarket" : "Worker paid on Taskmarket";
  if (["expired", "cancelled", "window_closed"].includes(stage)) category = "Closed without a payment verdict";
  meta.append(element("strong", category), element("span", network.label), time);
  const headline = row.brief.length <= 160 ? row.brief : row.brief.match(/^.{1,157}?[.!?](?=\s)/s)?.[0] ||
    row.brief.slice(0,157).replace(/\s+\S*$/, "") + "…";
  const decision = stage === "provisional" && ms.length === 1 ? milestoneLabel(ms[0]) : juryLabels[stage];
  card.append(meta, element("h2", decision), element("p", headline, "case-brief"));
  if (note) card.append(element("p", note));
  const beforeDelivery = stage === "enrolled" || stage === "entries_open";
  const media = beforeDelivery && guidance.mentionsMedia?.(row.brief);
  const manySources = beforeDelivery && !row.rulings.some(r => r.webDomains?.length) && guidance.mayNeedMoreReads?.(row.brief);
  if (media) {
    const consequence = stage === "entries_open" ?
      "One unsupported attachment makes the whole bounty entry ineligible, even with a written explanation." :
      "An unsupported attachment can prevent the jury from evaluating the submission.";
    const formats = ms.every(m => m.stillImages === true) ? guidance.stillImageGuide :
      ms.every(m => m.stillImages === false) ? "This case uses text-only rules. Its jury cannot inspect images or other binary attachments." :
      "Check the live case for supported file types before submitting.";
    card.append(element("p", formats + " " + consequence, "file-notice"));
  }
  if (manySources) {
    card.append(element("p", "Automatic research covers at most six pages per entry or milestone. Include every reference the buyer requires. Where the brief allows, cite a page that supports several items.", "file-notice"));
  } else if (!media && (beforeDelivery || stage === "submitted")) {
    card.append(element("p", "Follow the live jury record for the decision, reasons and appeal deadline. Taskmarket email alerts are optional."));
  }
  if (buyerAction) card.append(element("p", missedSubmissionText(submissionClosedAt)), link("View task on Taskmarket", network.task + row.id));
  if (stage === "window_closed" || (["no_verdict","evidence_limited"].includes(stage) && !row.settlementTx))
    card.append(link("Check escrow status on Taskmarket", network.task + row.id));
  if (row.winner) card.append(element("p", "Jury selection · " + row.winner));
  if (row.rankingProof === "perfect-tiebreak") card.append(element("p", "The selected entry earned 100/100 and arrived before every entry whose jury closed without a score."));
  if (row.bountyDeadline) card.append(element("p", "Taskmarket evaluator deadline · " + new Date(row.bountyDeadline).toUTCString()));
  if (stale) card.append(element("p", "Showing the last case update. Reconnecting…"));
  const reasoning = element("div", undefined, "reasons");
  for (const m of ms) {
    if (!m.result?.reasoning || !(m.status === "Finalized" || (m.status === "Accepted" && m.decision))) continue;
    const label = m.status === "Finalized" ? "Jury reasoning" : "Provisional reasoning";
    reasoning.append(element("h3", ms.length > 1 ? m.milestone + " · " + milestoneLabel(m) : label), element("p", m.result.reasoning));
  }
  if (reasoning.childElementCount) card.append(reasoning);
  const links = element("div", undefined, "case-links");
  const permalink = "/explorer?case=" + row.id + "&network=" + row.network;
  links.append(link("Link to this case", permalink));
  const caseLink = fileIssue ? "View case details" : inProgress ? "Follow live jury record" : "View jury record";
  links.append(link(caseLink, "/case?network=" + row.network + "&task=" + row.id));
  if (ms.length === 1)
    for (const receipt of rulingLinks(ms[0])) links.append(link(receipt.label, receipt.url));
  const detail = element("details");
  detail.open = expanded;
  detail.append(element("summary", "Milestones, terms and payment"));
  if (headline !== row.brief) detail.append(element("h3", "Agreed brief"), element("p", row.brief));
  const items = element("ol");
  row.rulings.forEach((r, i) => {
    const m = ms[i], item = element("li");
    item.append(element("h3", r.milestone + " · " + milestoneLabel(m)), element("p", r.rubric));
    if (!claimFileIssue([m])) item.append(element("p", m.entryIssue || evidenceLabel(m.webDomains ?? r.webDomains, row.brief)));
    item.append(element("p", (row.mode === "bounty" ? "Contest prize " : "Agreed price ") + money(r.priceUnits, network.token)));
    if (ms.length > 1)
      for (const receipt of rulingLinks(m)) item.append(link(receipt.label, receipt.url));
    if (transaction.test(r.entryTx)) {
      item.append(link(r.entryTx === row.winningEntry ? "Selected entry · verify submission" : "Verify submitted entry", network.tx + r.entryTx));
      // Older public feeds include a numeric placeholder even when the jury failed.
      if (r.result === "error") item.append(element("p","No verified score"));
      else if (["approve","reject"].includes(r.result) && Number.isInteger(r.score) && r.score >= 0 && r.score <= 100)
        item.append(element("p","Final jury score · " + r.score + "/100"));
    }
    items.append(item);
  });
  detail.append(items, link("Task on Taskmarket", network.task + row.id));
  if (row.settledBy === "taskmarket") {
    const amount = money(row.amountUnits, network.token);
    const different = row.mode === "bounty" && row.winner && row.settlementKind === "payment" &&
      row.settlement.transfers[0].recipient !== row.winner;
    card.append(element("p", (row.settlementKind === "refund"
      ? "Taskmarket refunded " + amount + " to the buyer after the bounty expired."
      : different ? "Taskmarket paid a different entrant " + amount + " after the evaluator was removed."
      : "Taskmarket paid the worker " + amount + " after the evaluator was removed.") +
      " Internet Court issued no payment verdict."));
  } else if (row.settledBy === "requester") {
    card.append(element("p", "The buyer rejected the delivery after the evaluator timeout. " +
      money(row.workerFeeUnits, network.token) + " went to the worker as the agreed rejection fee and " +
      money(row.amountUnits, network.token) + " returned to the buyer."),
      link("Verify requester settlement", network.tx + row.settlementTx));
    detail.append(link("View evaluator timeout", network.tx + row.timeoutTx));
  }
  const completeReceipt = renderSettlement(detail,row,network.tx,network.token,card);
  if (row.settlementTx && !completeReceipt) {
    detail.append(element("p", money(row.amountUnits, network.token) +
      (row.settlementKind === "refund" ? " refunded to the requester" : " paid to the worker")),
      link(network.label + " settlement receipt", network.tx + row.settlementTx));
  } else if (!row.settlementTx) detail.append(element("p", "Agreed reward " + money(row.rewardUnits, network.token)));
  card.append(links, detail);
  return card;
}

function unavailableCard(row) {
  const card = element("article", undefined, "case");
  card.dataset.key = caseKey(row);
  card.append(element("strong", networks[row.network].label), element("h2", "Case summary unavailable"),
    element("p", row.id), link("View jury record", "/case?network=" + row.network + "&task=" + row.id));
  return card;
}

// The public feed groups missing faucet logs and invalid domain lists under
// "web". Only the local draft checker has the brief to distinguish them.
const postingReasons = {
  ...eligibilityReasons,
  web: [
    "Web evidence missing or unsupported",
    "If the bounty requires working faucets, name a public dispensing log in the brief and require faucets.json. A working link alone cannot prove that a faucet sent tokens.",
    "If you restrict sources with “Web evidence”, list one to eight distinct public hostnames and cite up to three HTTPS pages on those hosts."
  ]
};

function postingCard(row) {
  const card = element("article", undefined, "case");
  card.dataset.key = caseKey(row);
  const meta = element("div", undefined, "case-meta");
  meta.append(element("strong", "Outside service terms"), element("span", networks[row.network].label));
  const [title, ...steps] = postingReasons[row.reasonCode];
  card.append(meta, element("h2", title), element("p", "The assignment reached Internet Court. A jury case could not open under these terms."),
    ...steps.map(step => element("p", step)));
  const links = element("div", undefined, "case-links");
  const checker = "/assets/check-posting.html?network=" + row.network;
  links.append(link("View posting on Taskmarket", networks[row.network].task + row.id));
  if (row.reasonCode === "web" || row.reasonCode === "faucet")
    links.append(link("See the faucet evidence format", checker + "#faucet-evidence"));
  links.append(link("Check a revised posting", checker), link("Link to this assignment", "/explorer?case=" + row.id + "&network=" + row.network));
  card.append(links);
  return card;
}

function withinScope(row) {
  if (row.reasonCode && Date.now() - Date.parse(row.updatedAt) > 600_000) return false;
  const id = params.get("case"), network = params.get("network"), venue = params.get("venue");
  const q = (params.get("q") || "").trim().toLowerCase();
  const terms = row.reasonCode ? postingReasons[row.reasonCode] : [row.brief, ...row.rulings.map(r => r.milestone)];
  return (!id || id.toLowerCase() === row.id.toLowerCase()) && (!network || network === row.network) &&
    (!venue || venue === row.venue) && (!q || [row.id, ...terms].some(s => s.toLowerCase().includes(q)));
}

function render() {
  if (!ready) return;
  const decision = params.get("verdict");
  const visible = [];
  for (const row of cases.filter(withinScope)) {
    if (row.unavailable) {
      if (!decision) visible.push({row});
      continue;
    }
    if (row.reasonCode) {
      if (!decision || decision === "ineligible") visible.push({row, stage:"ineligible"});
      continue;
    }
    const snapshot = row.active && live.get(caseKey(row));
    const delivery = row.pendingDelivery ? live.get(caseKey(row)) : undefined;
    const matchesDecision = delivery && delivery.evaluatorVerdict === row.verdict &&
      (!row.winningEntry || delivery.bounty?.winningEntry === row.winningEntry);
    const ms = milestones(row, snapshot || undefined);
    // Older indexes copy an entry's error or review status onto the bounty.
    // An external payout or refund leaves that status on the entry alone.
    const externalBounty = row.mode === "bounty" && row.settledBy === "taskmarket";
    const final = caseOutcome({milestones:ms, evaluatorVerdict:snapshot?.evaluatorVerdict,
      bounty:row.mode === "bounty" ? snapshot?.bounty || {} : undefined}, externalBounty ? "no_verdict" : row.verdict);
    const submissionClosedAt = (snapshot || row).submissionClosedAt;
    const stage = final || juryStage(snapshot?.phase || row.phase, ms, submissionClosedAt);
    const inProgress = row.active && !final && !["awaiting_buyer", "expired", "cancelled", "window_closed", "no_verdict"].includes(stage);
    if (!decision || decision === stage || (decision === "in_progress" && inProgress)) {
      // Rechecking escrow can change updatedAt long after the worker missed delivery.
      // Use the deadline only while the live case still reports a missed submission.
      const missed = stage === "awaiting_buyer" && new Date(submissionClosedAt * 1000);
      const timestamp = missed && Number.isFinite(missed.getTime()) ? missed.toISOString() :
        row.settlementTx ? row.completedAt : row.updatedAt;
      visible.push({row, stage, ms, inProgress, submissionClosedAt, timestamp, note:deliveryNote(matchesDecision ? delivery : snapshot),
        stale: staleLive.has(caseKey(row)) || ms.some(m => m.refreshPending)});
    }
  }
  const activity = item => Date.parse(item.timestamp ?? item.row.updatedAt);
  visible.sort((a,b) => activity(b) - activity(a));
  clear.hidden = !["q","venue","network","verdict","case"].some(k => params.get(k));
  const signature = JSON.stringify([params.toString(), incomplete, visible]);
  if (signature === lastRender) return;
  lastRender = signature;
  const expanded = new Set(Array.from(records.querySelectorAll("article")).filter(a => a.querySelector("details")?.open).map(a => a.dataset.key));
  statusLine.textContent = visible.length ? visible.length + (visible.length === 1 ? " record" : " records") :
    clear.hidden ? "No enrolled cases yet." : "No cases match these filters.";
  if (incomplete) statusLine.textContent += " Some case summaries are temporarily unavailable.";
  records.replaceChildren(...visible.map(item =>
    item.row.unavailable ? unavailableCard(item.row) : item.row.reasonCode ? postingCard(item.row) :
      caseCard(item, expanded.has(caseKey(item.row)))));
}

function filter() {
  params.delete("case");
  for (const [name, value] of new FormData(form)) {
    if (value.trim()) params.set(name, value.trim());
    else params.delete(name);
  }
  history.replaceState(null, "", "/explorer" + (params.size ? "?" + params : ""));
  render();
  refresh();
}

async function recoverBounty(row) {
  try {
    const response = await fetch("/cases/" + caseKey(row) + ".json", {cache:"no-store", signal:AbortSignal.timeout(4500)});
    if (!response.ok) return;
    const complete = settledBounty(row, await response.json());
    if (validRecord(complete, "evaluations")) return complete;
  } catch { /* Leave the direct case link available while the live record catches up. */ }
}

async function readIndex() {
  const response = await fetch("/completed.json", {signal: AbortSignal.timeout(12000)});
  if (!response.ok) throw Error();
  const feed = await response.json();
  if (feed.version !== 1) throw Error();
  const rows = [], missing = new Map(), settlements = [];
  let partial = false;
  for (const group of ["evaluations","unsettled","inProgress","closed"]) {
    const entries = feed[group] === undefined && group !== "evaluations" ? [] : feed[group];
    if (!Array.isArray(entries)) throw Error();
    for (const row of entries) {
      if (validRecord(row, group)) {
        const pendingDelivery = group === "unsettled" && ["approve","partial","reject"].includes(row.verdict) &&
          !row.marketAppeal && !row.nativeDispute;
        rows.push({...row, unavailable:false, active:group === "inProgress", pendingDelivery});
      } else if (group === "inProgress" && validIdentity(row) && row.mode === "bounty" && row.phase === "settled") {
        settlements.push(row);
      } else {
        // Keep the independent case permalink. Never infer a payment or verdict from a broken summary.
        partial = true;
        if (validIdentity(row)) missing.set(caseKey(row), row);
      }
    }
  }
  const known = new Set(rows.map(caseKey));
  await Promise.all(settlements.map(async row => {
    const key = caseKey(row);
    if (known.has(key)) return;
    const recovered = await recoverBounty(row);
    if (recovered && !known.has(key)) {
      rows.push({...recovered, active:false, unavailable:false});
      known.add(key);
    } else if (!recovered) missing.set(key,row);
  }));
  for (const [key, row] of missing) if (!known.has(key)) {
    partial = true;
    rows.push({id:row.id, network:row.network, venue:row.venue,
      brief:"", rulings:[], unavailable:true, updatedAt:"1970-01-01T00:00:00Z"});
    known.add(key);
  }
  for (const row of Array.isArray(feed.eligibility) ? feed.eligibility : []) {
    if (row && row.venue === "taskmarket" && Object.hasOwn(networks, row.network) && transaction.test(row.id) &&
        Object.hasOwn(eligibilityReasons, row.reasonCode) && row.reasonCode !== "visibility" &&
        Number.isFinite(Date.parse(row.updatedAt)) && !known.has(caseKey(row))) {
      rows.push({id:row.id, network:row.network, venue:"taskmarket", reasonCode:row.reasonCode, updatedAt:row.updatedAt});
      known.add(caseKey(row));
    }
  }
  incomplete = partial;
  cases = rows;
  const active = new Set(cases.filter(r => r.active || r.pendingDelivery).map(caseKey));
  for (const key of live.keys()) if (!active.has(key)) live.delete(key);
  for (const key of nextLiveCheck.keys()) if (!active.has(key)) nextLiveCheck.delete(key);
  for (const key of staleLive) if (!active.has(key)) staleLive.delete(key);
  ready = true;
}

async function readLive(row) {
  const key = caseKey(row);
  if (row.phase === "tracked" && Date.now() < (nextLiveCheck.get(key) || 0)) return;
  try {
    const response = await fetch("/cases/" + key + ".json", {cache:"no-store", signal:AbortSignal.timeout(4500)});
    if (!response.ok) throw Error();
    const record = await response.json();
    if (record.network !== row.network || record.id !== row.id || !Array.isArray(record.milestones) ||
        !record.milestones.every(m => m && typeof m.milestone === "string" && typeof m.status === "string" &&
          (!m.result || (typeof m.result.reasoning === "string" && ["approve","reject","needs_review","error"].includes(m.result.verdict))))) throw Error();
    live.set(key, displayCase(record, response.headers?.get("date")));
    staleLive.delete(key);
    nextLiveCheck.delete(key);
  } catch {
    // The first upload may still be in flight when the index lists a new case.
    if (live.has(key)) staleLive.add(key);
    if (row.phase === "tracked") nextLiveCheck.set(key, Date.now() + 20000);
  }
}

async function refresh() {
  if (busy || document.hidden) return;
  busy = true;
  try {
    if (Date.now() >= nextIndex) {
      await readIndex();
      nextIndex = Date.now() + 30000;
    }
    retry.hidden = true;
    render();
    await Promise.all(cases.filter(r => (r.active || r.pendingDelivery) && withinScope(r)).map(readLive));
    render();
  } catch {
    lastRender = undefined;
    statusLine.textContent = ready ? "Showing the last case update. Retrying…" : "Court records are temporarily unavailable.";
    retry.hidden = false;
  } finally {
    busy = false;
  }
}

for (const field of form.elements) {
  if (!field.name) continue;
  const value = params.get(field.name) || "";
  if (field instanceof HTMLSelectElement && !Array.from(field.options).some(o => o.value === value)) field.add(new Option("Unknown filter", value));
  field.value = value;
}
form.addEventListener("submit", event => { event.preventDefault(); filter(); });
form.addEventListener("change", event => { if (event.target instanceof HTMLSelectElement) filter(); });
retry.addEventListener("click", refresh);
document.addEventListener("visibilitychange", refresh);
setInterval(refresh, 5000);
refresh();
