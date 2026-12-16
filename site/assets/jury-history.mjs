import {linkedRoster} from "./bounty-roster.mjs";

const votes = ["No public vote", "Returned a result", "Execution error", "Timeout", "Nondeterministic disagreement", "Deterministic violation"];
const outcomes = ["Awaiting result", "Majority agreement", "Majority disagreement", "Majority timeout", "Deterministic violation", "No majority"];
function el(tag, text) { const node = document.createElement(tag); node.textContent = text; return node; }

export function appendJury(card, m) {
  if (!m.tx) return;
  card.append(el("h3","Jury rounds"));
  if (linkedRoster(m)) {
    card.append(el("p","Open the Phase 3 ruling below to see the jury roster and votes."));
  } else if (!m.rounds?.length) {
    card.append(el("p", m.bradburyPhase === 3
      ? "A verified jury roster is not available for this ruling yet."
      : "This archived Phase 2 record does not include a verified jury roster."));
    return;
  }
  if (m.juryStale || m.refreshPending) card.append(el("p","Showing the last verified jury roster. Live jury data is temporarily unavailable."));
  for (const round of m.rounds) {
    const details = el("details","");
    details.dataset.juryGroup = m.tx + "/round/" + round.index;
    const label = round.index === 0 ? "Initial jury (round 0)" : "Round " + round.index;
    details.append(el("summary",label + " · " + round.jurors.length + " selected · " +
      round.committed + " committed · " + round.revealed + " revealed"));
    details.append(el("p",(outcomes[round.result] ?? "Protocol result " + round.result) +
      ". Vote labels report protocol execution outcomes for this round."));
    const table = el("table",""); table.className = "jury-votes";
    const thead = table.createTHead().insertRow();
    for (const text of ["Selected validator","Public vote"]) {
      const head = el("th",text); head.scope = "col"; thead.append(head);
    }
    const body = table.createTBody();
    for (const juror of round.jurors) {
      if (!/^0x[a-f0-9]{40}$/i.test(juror.address)) continue;
      const row = body.insertRow();
      const a = el("a",juror.address); a.className = "text-link";
      a.href = "https://scan.testnet-chain.genlayer.com/address/" + juror.address;
      row.insertCell().append(a); row.insertCell().textContent = votes[juror.vote] ?? "Protocol vote " + juror.vote;
    }
    details.append(table); card.append(details);
  }
  if (m.history?.length > 1) {
    const history = el("details",""); history.dataset.juryGroup = m.tx + "/decisions";
    history.append(el("summary","Observed decisions (" + m.history.length + ")"));
    const steps = el("ol","");
    for (const d of m.history) {
      const li = el("li","Decision " + d.decision + " · " + d.status + " · appeal deadline " + new Date(d.deadline*1000).toUTCString());
      const current = d.status === "Finalized" && m.status === d.status && m.decision === d.decision && m.deadline === d.deadline;
      const result = d.result ?? (current ? m.result : undefined);
      if (result) li.append(el("p",result.verdict + " · " + result.reasoning));
      steps.append(li);
    }
    history.append(steps); card.append(history);
  }
}
