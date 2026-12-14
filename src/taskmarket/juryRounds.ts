import { testnetBradbury } from "genlayer-js/chains";
import { BaseError, ContractFunctionRevertedError, parseAbi, toFunctionSelector, zeroAddress, type Address, type Hash, type PublicClient } from "viem";

export type JuryRound = {
  index: number; committed: number; revealed: number; result: number;
  jurors: { address: Address; vote: number }[];
};
export type AppealQuote = { bond: string; funding: string };
export type DecisionSnapshot = { decision: string; deadline: number; status: string; result?: { verdict: string; reasoning: string } };

// Concurrent case observations can share one latest-block request. Never cache
// a resolved head or let a failed request poison the next refresh.
export function sharedJuryHead<T>(read: () => Promise<T>) {
  let pending: Promise<T> | undefined;
  return () => pending ??= read().finally(() => { pending = undefined; });
}

type StoredRound = {
  round: bigint; votesCommitted: bigint; votesRevealed: bigint; result: number;
  roundValidators: Address[]; validatorVotes: number[];
};
function needsPagedRead(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  // Splitting a quota error into several more reads exhausts the same quota.
  return !/rate limit|too many requests|429/i.test(message) &&
    /revert|response.*large|return.*large|response size|out of gas|gas.*cap|no data|not supported/i.test(message);
}
export function publicRound(round: StoredRound, expected: number): JuryRound {
  const { roundValidators, validatorVotes } = round;
  if (round.round !== BigInt(expected) || roundValidators.length !== validatorVotes.length ||
      roundValidators.some(a => a === zeroAddress) || round.votesCommitted > BigInt(roundValidators.length) ||
      round.votesRevealed > round.votesCommitted) throw new Error("Incomplete Bradbury jury round");
  return { index: expected, committed: Number(round.votesCommitted), revealed: Number(round.votesRevealed),
    result: round.result, jurors: roundValidators.map((address, i) => ({address, vote: validatorVotes[i]})) };
}

const pageAbi = parseAbi([
  "function getRoundValidatorsPage(bytes32,uint256,uint256,uint256) view returns(address[],uint256)",
  "function getValidatorVotes(bytes32,uint256) view returns(uint8[])",
  "function getVotesCommitted(bytes32,uint256) view returns(uint256)",
  "function getVotesRevealed(bytes32,uint256) view returns(uint256)",
  "function getResult(bytes32,uint256) view returns(uint8)",
]);
// Large committees can exceed an RPC's limit for the legacy combined getter.
// Read only the public fields, using the same 64-seat page size as the SDK.
async function pagedRound(client: PublicClient, tx: Hash, round: bigint, blockNumber: bigint): Promise<StoredRound> {
  const address = testnetBradbury.roundsStorageContract!.address;
  const params = {address, abi:pageAbi, blockNumber} as const;
  const page = (offset: bigint) => client.readContract({...params,functionName:"getRoundValidatorsPage",args:[tx,round,offset,64n]});
  const args = [tx,round] as const;
  const [[first,total],votes,votesCommitted,votesRevealed,result] = await Promise.all([
    page(0n), client.readContract({...params,functionName:"getValidatorVotes",args}),
    client.readContract({...params,functionName:"getVotesCommitted",args}),
    client.readContract({...params,functionName:"getVotesRevealed",args}),
    client.readContract({...params,functionName:"getResult",args}),
  ]);
  const roundValidators = [...first];
  for (let offset = 64n; offset < total; offset += 64n) {
    const [seats, count] = await page(offset);
    if (count !== total) throw new Error("Bradbury committee changed inside a block");
    roundValidators.push(...seats);
  }
  if (BigInt(roundValidators.length) !== total) throw new Error("Incomplete Bradbury committee");
  return {round,roundValidators,validatorVotes:[...votes],votesCommitted,votesRevealed,result};
}

export async function juryRounds(client: PublicClient, tx: Hash, blockNumber: bigint) {
  // ConsensusData returns the complete indexed round history in one call.
  // Only the public roster, execution votes and counters leave this process.
  const data = testnetBradbury.consensusDataContract!;
  try {
    const [record,rows] = await client.readContract({address:data.address,abi:data.abi,functionName:"getTransactionAllData",
      args:[tx],blockNumber}) as [{id:Hash},StoredRound[]];
    if (record.id.toLowerCase() !== tx.toLowerCase()) throw new Error("Bradbury ruling identity mismatch");
    return rows.flatMap((r,i) => r.roundValidators.length ? [publicRound(r,i)] : []);
  } catch (error) {
    if (!needsPagedRead(error)) throw error;
  }
  const {address, abi} = testnetBradbury.roundsStorageContract!;
  const last = await client.readContract({address, abi, functionName:"getRoundNumber", args:[tx], blockNumber}) as bigint;
  // The protocol fee schedule's MAX_ROUNDS is a uint8.
  if (last > 255n) throw new Error("Unknown Bradbury round index");
  const rounds = [];
  for (let index = 0; index <= Number(last); index++) {
    const stored = await client.readContract({address, abi, functionName:"getRoundData", args:[tx, BigInt(index)], blockNumber})
      .catch(error => {
        if (!needsPagedRead(error)) throw error;
        return pagedRound(client,tx,BigInt(index),blockNumber);
      }) as StoredRound;
    if (stored.roundValidators.length === 0 && stored.votesCommitted === 0n && stored.votesRevealed === 0n) continue;
    rounds.push(publicRound(stored, index));
  }
  return rounds;
}

export async function appealQuote(client: PublicClient, tx: Hash, decision: bigint, deadline: bigint, blockNumber: bigint): Promise<AppealQuote | undefined> {
  const { address, abi } = testnetBradbury.consensusDataContract!;
  const read = () => client.readContract({address, abi, functionName:"estimateLatestAppealCharge", args:[tx], blockNumber});
  // A transient read error disables wallet appeals. Allow one brief retry at
  // the same block without holding up publication of every other jury.
  const started = Date.now();
  const [id, bond, funding, expires] = await read().catch(async error => {
    const message = error instanceof Error ? error.message : "";
    const remaining = 1000 - (Date.now() - started);
    if (remaining <= 0 || /rate limit|too many requests|\b429\b|revert/i.test(message) ||
        !/\b50[234]\b|fetch failed|ECONNRESET|header not found/i.test(message)) throw error;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(error), remaining);
    });
    try { return await Promise.race([read(), timeout]); }
    finally { clearTimeout(timer); }
  }) as readonly bigint[];
  if (id !== decision || expires !== deadline) return;
  return {bond: String(bond), funding: String(funding)};
}

const cannotAppeal = toFunctionSelector("CanNotAppeal()");

// For an active decision, no quote and no stale flag means the protocol
// declined this appeal. Keep the decision visible and recheck on every refresh.
export async function observeAppeal(client: PublicClient, tx: Hash, decision: bigint, deadline: bigint, blockNumber: bigint):
  Promise<{quote?: AppealQuote; quoteStale?: true}> {
  try {
    const quote = await appealQuote(client, tx, decision, deadline, blockNumber);
    return quote ? {quote} : {quoteStale:true};
  } catch (error) {
    const revert = error instanceof BaseError && error.walk(e => e instanceof ContractFunctionRevertedError);
    if (revert instanceof ContractFunctionRevertedError && revert.raw === cannotAppeal) return {};
    return {quoteStale:true};
  }
}

export function decisionHistory(previous: DecisionSnapshot[], current: {decision?: string; deadline?: number; status: string; result?: DecisionSnapshot["result"]}) {
  if (!current.decision || !current.deadline) return previous;
  const old = previous.find(item => item.decision === current.decision);
  const result = current.result ?? old?.result;
  const record = { decision: current.decision, deadline: current.deadline, status: current.status, ...(result && {result}) };
  return [...previous.filter(item => item.decision !== current.decision), record];
}
