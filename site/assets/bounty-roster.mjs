// Large bounty records can link a finalized roster to its full receipt.
// Missing or stale jury data still needs a refresh.
export function linkedRoster(m) {
  return m.status === "Finalized" && m.bradburyPhase === 3 && !!m.entryTx && /^0x[0-9a-f]{64}$/i.test(m.tx) &&
    !m.refreshPending && !m.juryStale && Array.isArray(m.rounds) && !m.rounds.length;
}
