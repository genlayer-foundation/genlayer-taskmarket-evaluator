import { readFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { testnetBradbury } from "genlayer-js/chains";
import { TransactionHashVariant, type Hash as GenHash } from "genlayer-js/types";
import { privateKeyToAccount } from "viem/accounts";
import {
  createPublicClient,
  fallback,
  http,
  keccak256,
  parseEventLogs,
  parseAbi,
  TransactionNotFoundError,
  formatEther,
  type Address,
  type Hash,
} from "viem";
import { address, commitment, entryEvidence, Review, rulingSchema, type Job, type Judgment } from "./model.js";
import { journalEnvelope, minedEnvelope, refreshDeployment, reservedDeployment } from "./juryEnvelope.js";
import { webSources } from "./webSources.js";
import { appealQuote, juryRounds, type AppealQuote, type JuryRound } from "./juryRounds.js";
import { bradburyDeployment, bradburyEndpoint, createBradburyClient, fundedBountyRotations, targetBountyRotations, juryDepositCeiling, quoteJuryFees, orbitEndpoint } from "../genlayer/bradburyNetwork.js";

export const code = readFileSync(
  fileURLToPath(
    new URL("../../contracts/acp_evaluator.py", new URL(import.meta.url.replace("/dist/src/", "/src/"))),
  ),
);
const deploymentEvents = parseAbi([
  "event CreatedTransaction(bytes32 indexed txId,uint256 txSlot)",
  "event NewTransaction(bytes32 indexed txId,address indexed recipient,address indexed activator)",
]);
export function inputs(job: Job, j: Judgment) {
  const e = entryEvidence(job, j);
  const milestone = j.entryTx ? job.agreement.milestones[0] : job.agreement.milestones.find((m) => m.id === j.milestone)!;
  const metadata = {
    rubric_version: job.agreement.rubricVersion,
    milestone: j.milestone,
    taskId: job.id,
    tempoChainId: e.chainId,
    diamond: e.diamond,
    worker: e.worker,
    ...(j.passageEvidence && e.publicFiles && {verifiedPublicFiles:e.publicFiles}),
    ...(j.passageEvidence && e.posting && {taskPostedAtUTC:e.posting.at, taskCreationTx:e.posting.tx}),
    ...(j.taskExpiresAtUTC && {taskExpiresAtUTC:j.taskExpiresAtUTC}),
    ...(j.submittedAtUTC && {submittedAtUTC:j.submittedAtUTC}),
    briefHash: e.briefHash,
    manifestHash: e.deliverable,
    submissionId: e.submissionId,
    submitTx: e.submitTx,
    evidenceHash: commitment(e),
    ...(j.bradburyPhase === 3 && { bradburyConsensus: bradburyDeployment.consensus }),
    ...(job.agreement.version === "genlayer-taskmarket/v2" && { decision_policy: "pass-fail" }),
    ...(job.juryPolicy && {comparison_policy:job.juryPolicy, ranked_bounty:job.agreement.mode === "bounty"}),
    ...(!job.juryPolicy && j.compareFixedClaim && milestone.webDomains && job.agreement.version === "genlayer-taskmarket/v2"
      && job.agreement.mode !== "bounty" && !j.entryTx && {comparison_policy:"fixed-web-claim/v1"}),
    ...(milestone.webDomains && {
      web: { ...webSources(milestone.webDomains, [...(job.postedDescriptionHash && job.agreement.rubricVersion === "taskmarket-posted-brief-v1" ? [job.agreement.brief] : []), milestone.rubric, ...e.files.map(f => f.text)], j.passageEvidence === true),
        ...(j.passageEvidence && e.description.includes("Each judge reads up to 6,000 characters per page.") && {prefixOnly:true}) },
    }),
  };
  return [job.agreement.brief, JSON.stringify(e.files), milestone.rubric, JSON.stringify(metadata)];
}
export function deploymentInputs(args: string[]) {
  const [brief, submission, rubric, metadata] = args;
  if (Buffer.byteLength(submission) < 8192) return args;
  const packed = "deflate-v1:" + deflateSync(submission).toString("base64");
  return Buffer.byteLength(packed) < Buffer.byteLength(submission) ? [brief,packed,rubric,metadata] : args;
}
const evm = createPublicClient({ transport: http(bradburyEndpoint) });
// The GenVM node supports simulation and reads. Only Orbit accepts signed broadcasts.
const broadcaster = createPublicClient({transport:http(orbitEndpoint)});
const juryReader = createPublicClient({transport:fallback([
  http(bradburyEndpoint,{retryCount:0,timeout:4000}),http(orbitEndpoint,{retryCount:0,timeout:4000}),
],{retryCount:0})});
const observer = createBradburyClient(undefined, bradburyEndpoint);
export async function envelopeFinalized(j: Judgment, io = evm) {
  if (!j.signed || !j.evmTx || keccak256(j.signed) !== j.evmTx) return false;
  const receipt = await minedEnvelope(j,io);
  const tip = await io.getBlock({blockTag:"finalized"});
  if (!receipt || receipt.blockNumber > tip.number) return false;
  const block = await io.getBlock({blockNumber:receipt.blockNumber});
  if (block.hash !== receipt.blockHash) return false;
  j.evmTx = receipt.transactionHash;
  return true;
}
export async function publicRulingId(j: Judgment) {
  if (j.tx || !j.evmTx || j.bradburyPhase !== 3) return j.tx;
  const receipt = await minedEnvelope(j,evm);
  if (!receipt || receipt.status !== "success") return;
  const logs = receipt.logs.filter((l) => l.address.toLowerCase() === observer.chain.consensusMainContract!.address.toLowerCase());
  const ids = new Set(parseEventLogs({ abi: deploymentEvents, logs }).map((e) => e.args.txId));
  if (ids.size === 1) return [...ids][0];
}

export type LiveRuling = {
  status: string;
  rounds?: JuryRound[];
  quote?: AppealQuote;
  quoteStale?: true;
  juryStale?: true;
  decision?: string;
  deadline?: number;
  result?: { verdict: string; reasoning: string };
};
export async function observeRuling(tx: Hash, lifecycleOnly = false): Promise<LiveRuling> {
  const { address: data, abi } = testnetBradbury.consensusDataContract!;
  const block = await juryReader.getBlock();
  const lifecycle = await juryReader.readContract({ address: data, abi, functionName: "getTransactionLifecycle",
    args: [tx, block.timestamp], blockNumber: block.number }) as {
      storedStatus: number; decisionActive: boolean;
      latestDecision: { decisionId: bigint; appealDeadline: bigint };
    };
  const status = ["Unknown", "Pending", "Proposing", "Committing", "Revealing", "Accepted",
    "Undetermined", "Finalized", "Canceled", "Appeal revealing", "Appeal committing",
    "Validators timeout", "Leader timeout", "Leader revealing"][Number(lifecycle.storedStatus)] ?? "Processing";
  const latest = lifecycle.latestDecision;
  // Jury/quote RPC availability must never suppress the underlying decision or its deadline.
  const [jury, charge] = await Promise.all([
    lifecycleOnly ? {} : juryRounds(juryReader, tx, block.number).then(rounds => ({rounds}), () => ({juryStale:true as const})),
    !lifecycleOnly && lifecycle.decisionActive && block.timestamp < latest.appealDeadline
      ? appealQuote(juryReader, tx, latest.decisionId, latest.appealDeadline, block.number)
        .then(quote => quote ? {quote} : {}, () => ({quoteStale:true as const})) : {},
  ]);
  const ruling = { status, ...jury, ...charge };
  if (!lifecycle.decisionActive && (status !== "Finalized" || !latest.appealDeadline)) return ruling;
  const decision = String(lifecycle.latestDecision.decisionId);
  const deadline = Number(lifecycle.latestDecision.appealDeadline);
  return { ...ruling, decision, deadline };
}

export async function provisionalReasons(job: Job, j: Judgment, tx: Hash) {
  const receipt = await observer.getTransaction({ hash: tx as GenHash });
  if (receipt.lifecycle.state !== "decided" || receipt.lifecycle.outcome !== "accepted" ||
      receipt.txExecutionResultName !== "FINISHED_WITH_RETURN") return;
  const contract = address.parse(receipt.txDataDecoded && "contractAddress" in receipt.txDataDecoded
    ? receipt.txDataDecoded.contractAddress : receipt.recipient);
  const read = (functionName: string) => observer.readContract({ address: contract, functionName, args: [],
    transactionHashVariant: TransactionHashVariant.LATEST_NONFINAL });
  const [pinned, value] = await Promise.all([read("get_input"), read("get_result")]);
  const expected = inputs(job, j);
  if (["task_spec", "submission", "rubric", "metadata_json"].some((key, i) => (pinned as Record<string, unknown>)[key] !== expected[i])) return;
  const result = rulingSchema.parse(value);
  return { verdict: result.verdict, reasoning: result.reasoning };
}
async function connect() {
  const client = observer;
  const [chain, genesis] = await Promise.all([evm.getChainId(), evm.getBlock({ blockNumber: 0n })]);
  if (
    chain !== bradburyDeployment.chainId || chain !== testnetBradbury.id ||
    genesis.hash !== bradburyDeployment.genesis
  )
    throw new Error("Unexpected Bradbury network");
  if (
    address.parse(client.chain.consensusMainContract?.address) !== bradburyDeployment.consensus ||
    address.parse(client.chain.consensusDataContract?.address) !== bradburyDeployment.data
  )
    throw new Error("Unexpected Bradbury consensus contract");
  const manager = await evm.readContract({ address: bradburyDeployment.consensus,
    abi: parseAbi(["function addressManager() view returns (address)"]), functionName: "addressManager" });
  if (address.parse(manager) !== bradburyDeployment.manager) throw new Error("Unexpected Bradbury Phase 3 address manager");
  const schema = await client.getContractSchemaForCode(code);
  if (!["get_input", "get_result", "get_web_evidence"].every(method => schema.methods?.[method]?.readonly))
    throw new Error("Phase 3 node could not verify the evaluator views");
  return client;
}
export async function bradburyPreflight(wallet?: Address) {
  const client = await connect();
  const bountyRotations = await fundedBountyRotations();
  const [fees, bountyFees, balance] = await Promise.all([
    quoteJuryFees(wallet), quoteJuryFees(wallet,bountyRotations),
    wallet ? evm.getBalance({ address: wallet }) : undefined,
  ]);
  return {
    network: "Bradbury Phase 3",
    chainId: client.chain.id,
    consensus: client.chain.consensusMainContract?.address,
    schemaVerified: true,
    depositGEN: formatEther(fees.feeValue),
    wallet,
    balanceGEN: balance === undefined ? undefined : formatEther(balance),
    depositCovered: balance !== undefined && balance > fees.feeValue && fees.feeValue <= juryDepositCeiling(0n),
    bounty: {targetRotations:Number(targetBountyRotations), rotations:Number(bountyRotations), depositGEN:formatEther(bountyFees.feeValue),
      depositCovered:balance !== undefined && balance > bountyFees.feeValue && bountyFees.feeValue <= juryDepositCeiling(bountyRotations)},
  };
}
// Pin one policy for the whole case before the first signature. A journal restored with an
// older jury must verify and finish every entry under the original policy.
export async function pinJuryPolicy(job: Job, save: () => void, readRotations = fundedBountyRotations) {
  if (!job.juryPolicy && job.agreement.version === "genlayer-taskmarket/v2" && !job.decision &&
      job.judgments.every(j => !j.signed && !j.evmTx && !j.tx && !j.contract && !j.result && !j.finalJuryIssue)) {
    if (job.agreement.mode === "bounty") job.fundedBountyRotations = Number(await readRotations());
    job.juryPolicy = "proposal-review/v1";
    save();
  }
  if (!job.juryPolicy || job.agreement.mode !== "bounty") return 0n;
  const count = job.fundedBountyRotations;
  if (count === undefined || !Number.isSafeInteger(count) || count < 0 || count > Number(targetBountyRotations))
    throw new Review("Missing verified bounty rotation budget");
  return BigInt(count);
}
export function bindRulingDeployment(j: Judgment) {
  if (j.bradburyPhase !== 3 && (j.signed || j.evmTx || j.tx || j.contract || j.result))
    throw new Review("This ruling originated on an earlier Bradbury deployment and requires its original record");
  if (j.evmTx && !j.signed && !j.tx) throw new Review("Missing journaled deployment envelope or ruling ID");
  if (!j.signed && !j.evmTx && !j.tx && !j.contract && !j.result) {
    j.passageEvidence = true;
    j.compareFixedClaim = true;
  }
  j.bradburyPhase = 3;
}
export async function bradbury(privateKey: Hash) {
  const account = privateKeyToAccount(privateKey);
  const client = await connect();
  const consensus = address.parse(client.chain.consensusMainContract?.address);
  const chain = await broadcaster.getChainId();
  if (chain !== bradburyDeployment.chainId || (await broadcaster.getBlock({blockNumber:0n})).hash !== bradburyDeployment.genesis)
    throw new Error("Unexpected Bradbury broadcast network");
  return async (job: Job, j: Judgment, save: () => void, deadlineMs?: number) => {
    const rotations = await pinJuryPolicy(job,save);
    bindRulingDeployment(j);
    const args = inputs(job, j);
    if (!j.signed && !j.tx) {
      if (!deadlineMs || Date.now() >= deadlineMs) throw new Error("Bradbury deployment requires an open evaluation window");
      // Stop the SDK after signing. The durable journal is the source for every broadcast.
      const journaled = new Error("Deployment journaled");
      const signer: typeof account = {
        ...account,
        async signTransaction(transaction, options) {
          if (!transaction.gas || transaction.gas <= 200_000n) throw new Error("Waiting for a verified Bradbury deployment gas estimate");
          if (Date.now() >= deadlineMs) throw new Error("Evaluation deadline passed before signing");
          journalEnvelope(j,await account.signTransaction(transaction,options),save);
          throw journaled;
        },
      };
      const fees = await quoteJuryFees(account.address,rotations);
      if (fees.feeValue > juryDepositCeiling(rotations))
        throw new Error("Waiting for a Bradbury deposit quote within the " + formatEther(juryDepositCeiling(rotations)) + " test GEN limit");
      if ((await evm.getBalance({ address: account.address })) <= fees.feeValue)
        throw new Error("Waiting for Bradbury test GEN to cover the deposit and network fee");
      try {
        await client.deployContract({ account: signer, code:new Uint8Array(code), args:deploymentInputs(args),
          fees, consensusMaxRotations:Number(rotations) });
      } catch (error) {
        if (error !== journaled) throw error;
      }
    }
    if (!j.tx && j.signed && j.evmTx) {
      if (keccak256(j.signed) !== j.evmTx) throw new Review("Bradbury envelope hash mismatch");
      const receipt = await minedEnvelope(j,evm);
      if (!receipt) {
        const {nonce,params,gasPrice} = reservedDeployment(j.signed);
        const pending = await broadcaster.getTransaction({ hash:j.evmTx }).catch(error => {
          if (!(error instanceof TransactionNotFoundError)) throw error;
        });
        if (pending || !deadlineMs || Date.now() >= deadlineMs) return;
        const [price,block] = await Promise.all([evm.getGasPrice(),evm.getBlock()]);
        if (block.timestamp >= params.validUntil || (block.baseFeePerGas ?? price) > gasPrice ||
            price > params.feesDistribution.receiptFeeMaxGasPrice) {
          const interval = Math.min(300_000,60_000 * (1 + (j.previousEvmTxs?.length ?? 0)));
          if (j.signedAt && Date.now() - j.signedAt < interval) return;
          const counts = await Promise.all([evm,broadcaster].flatMap(reader =>
            (["latest","pending"] as const).map(blockTag => reader.getTransactionCount({address:account.address,blockTag}))));
          if (counts.some(count => count !== nonce)) throw new Error("Waiting for the original Bradbury nonce to reconcile");
          const fees = await quoteJuryFees(account.address,rotations);
          const request = await refreshDeployment(j.signed,account.address,fees,price,block.timestamp,BigInt(Math.floor(deadlineMs/1000)));
          const estimate = await evm.estimateGas({...request,account:account.address});
          const gas = estimate * 2n;
          if (estimate <= 200_000n || await evm.getBalance({address:account.address}) < gas * request.gasPrice + request.value)
            throw new Error("Waiting for a funded, simulated Bradbury fee replacement");
          if (Date.now() >= deadlineMs) return;
          journalEnvelope(j,await account.signTransaction({...request,gas}),save);
        }
        const sent = await broadcaster.sendRawTransaction({serializedTransaction:j.signed});
        if (sent !== j.evmTx) throw new Review("Unexpected Bradbury broadcast hash");
        return;
      }
      if (receipt.status === "reverted") throw new Review("Bradbury deployment reverted");
      const events = parseEventLogs({
        abi: deploymentEvents,
        logs: receipt.logs.filter((l) => l.address.toLowerCase() === consensus),
      });
      const ids = new Set(events.map((l) => l.args.txId));
      if (ids.size !== 1) throw new Review("Cannot identify one deployment in the Bradbury receipt");
      j.tx = events[0].args.txId;
      j.evmTx = receipt.transactionHash;
      delete j.signed;
      save();
    }
    if (!j.tx) return;
    const tx = await client.getTransaction({ hash: j.tx as GenHash });
    if (tx.lifecycle.state !== "finalized" && tx.lifecycle.state !== "canceled") return;
    const failure = tx.lifecycle.state === "canceled" ? "Bradbury consensus ended " + tx.statusName
      : tx.lifecycle.outcome !== "accepted" ? "Finalized consensus did not accept the ruling"
      : tx.txExecutionResultName !== "FINISHED_WITH_RETURN" ? "Finalized deployment did not execute successfully" : undefined;
    if (failure) {
      if (!j.entryTx) throw new Review(failure);
      // A terminal jury cannot score this entry. Finish observing the other entries before
      // reporting the incomplete ranking. An unscored entry cannot be treated as a loss.
      j.finalJuryIssue = failure;
      save();
      return;
    }
    const contract = address.parse(
      tx.txDataDecoded && "contractAddress" in tx.txDataDecoded
        ? tx.txDataDecoded.contractAddress
        : tx.recipient,
    );
    const read = (functionName: string) =>
      client.readContract({
        address: contract,
        functionName,
        args: [],
        transactionHashVariant: TransactionHashVariant.LATEST_FINAL,
      });
    const input = (await read("get_input")) as Record<string, unknown>;
    if (["task_spec", "submission", "rubric", "metadata_json"].some((key, i) => input[key] !== args[i]))
      throw new Review("Finalized contract inputs differ from the pinned deployment");
    j.result = rulingSchema.parse(await read("get_result"));
    j.contract = contract;
    save();
  };
}
