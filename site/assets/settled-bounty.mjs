// Some older publishers put a settled bounty in the active list when a
// replacement jury had no score. Accept only the exact, independently
// published case and transfer. An absent score is never a zero.
const hash = /^0x[0-9a-f]{64}$/;
export function settledBounty(row, record) {
  const {bounty, settlement, milestones} = record;
  const leg = settlement?.transfers?.[0];
  if (row.mode !== "bounty" || row.phase !== "settled" || record.phase !== "settled" ||
      row.network !== record.network || row.id !== record.id ||
      record.evaluatorVerdict !== "approve" || bounty?.verdict !== "approve" ||
      !hash.test(row.winningEntry) || bounty.winningEntry !== row.winningEntry ||
      !/^0x[0-9a-f]{40}$/.test(row.winner) || bounty.winner !== row.winner ||
      !hash.test(settlement?.tx) || row.settlement?.tx !== settlement.tx ||
      !Array.isArray(settlement.transfers) || settlement.transfers.length !== 1 ||
      leg?.role !== "worker" || leg.recipient !== row.winner || leg.units !== row.rewardUnits ||
      !/^[1-9]\d{0,30}$/.test(leg.units) || row.settlement.transfers?.length !== 1 ||
      ["role","recipient","units"].some(k => row.settlement.transfers[0]?.[k] !== leg[k]) ||
      !Array.isArray(milestones) || !Array.isArray(row.rulings) || milestones.length !== row.rulings.length) return;
  const rulings = [], entries = new Set();
  let perfect = false, missing = false;
  for (const [i,m] of milestones.entries()) {
    const r = row.rulings[i];
    if (!r || !m || m.status !== "Finalized" || m.milestone !== r.milestone ||
        !hash.test(r.entryTx) || entries.has(r.entryTx) || r.entryTx !== m.entryTx ||
        !hash.test(r.tx) || r.tx !== m.tx || r.evmTx !== m.evmTx || r.score !== m.score ||
        r.result !== m.result?.verdict || r.reason !== m.result?.reasoning) return;
    entries.add(r.entryTx);
    if (m.score === undefined) {
      if (!perfect || m.result || !hash.test(m.originalJury) || m.originalJury === m.tx) return;
      missing = true;
      rulings.push({...r, unscored:true});
    } else {
      if (!Number.isInteger(m.score) || m.score < 0 || m.score > 100 ||
          r.result !== (m.score >= 70 ? "approve" : "reject")) return;
      if (r.entryTx === row.winningEntry) {
        if (m.score !== 100) return;
        perfect = true;
      } else if (m.score === 100 && !perfect) return;
      rulings.push(r);
    }
  }
  if (!perfect || !missing) return;
  return {...row, rulings, verdict:"approve", completedAt:row.updatedAt, rankingProof:"perfect-tiebreak",
    settlementKind:"payment", settlementTx:settlement.tx, amountUnits:leg.units};
}
