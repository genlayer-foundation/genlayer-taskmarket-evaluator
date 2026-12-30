import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { abi as genAbi } from "genlayer-js";
import { testnetBradbury } from "genlayer-js/chains";
import { TransactionHashVariant, type Hash as GenHash } from "genlayer-js/types";
import { privateKeyToAccount } from "viem/accounts";
import {
  createPublicClient, decodeFunctionData, fromRlp, hexToBytes, zeroAddress, zeroHash,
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
import { address, commitment, entryEvidence, isImagePolicy, mainnet, Review, rulingSchema, type Job, type Judgment } from "./model.js";
import { juryCall, journalEnvelope, minedEnvelope, refreshDeployment, reservedDeployment } from "./juryEnvelope.js";
import { deploymentInputs, matchesOriginalStream, stageJuryInputs, stagedDescriptor, type ReadInputCode } from "./juryInputs.js";
export { deploymentInputs } from "./juryInputs.js";
import {readArchiveDigest} from "./faucetArchive.js";
import { webSources } from "./webSources.js";
import { observeAppeal, juryRounds, sharedJuryHead, type AppealQuote, type JuryRound } from "./juryRounds.js";
import { bradburyDeployment, bradburyEndpoint, createBradburyClient, fundedJuryRotations, targetJuryRotations, juryDepositCeiling, quoteJuryFees, orbitEndpoint } from "../genlayer/bradburyNetwork.js";

const contracts = new URL("../../contracts/", import.meta.url.replace("/dist/src/", "/src/"));
export const code = readFileSync(fileURLToPath(new URL("acp_evaluator.py", contracts)));
// Stay below Orbit's deployment gas limit even with staged inputs. Keep
// the GenVM dependency header and line numbers. Replacements use original bytes.
const scorecardCode = Buffer.from(readFileSync(fileURLToPath(new URL("taskmarket_scorecard.py", contracts)), "utf8")
  .replace(/^[ \t]+#.*$/gm, ""));
const documentRankingCode = readFileSync(fileURLToPath(new URL("taskmarket_document_ranking.py", contracts)));
const scorecardPolicy = readFileSync(fileURLToPath(new URL("scorecard-policy.json", contracts)), "utf8");
const juryPrograms = {
  "proposal-review/v1": code,
  "proposal-review/v2": readFileSync(fileURLToPath(new URL("legacy/taskmarket_scorecard_v2.py", contracts))),
  "proposal-review/v3": scorecardCode,
  "proposal-review/v4": readFileSync(fileURLToPath(new URL("taskmarket_file_claim.py", contracts))),
  "document-ranking/v1": documentRankingCode,
  "public-research/v1": readFileSync(fileURLToPath(new URL("legacy/taskmarket_research_v1.py", contracts))),
  "public-research/v2": readFileSync(fileURLToPath(new URL("legacy/taskmarket_research_v2.py", contracts))),
  "public-research/v3": readFileSync(fileURLToPath(new URL("legacy/taskmarket_research_v3.py", contracts))),
  "public-research/v4": readFileSync(fileURLToPath(new URL("taskmarket_research.py", contracts))),
  "still-images/v1": readFileSync(fileURLToPath(new URL("legacy/taskmarket_still_images_v1.py", contracts))),
  "still-images/v2": readFileSync(fileURLToPath(new URL("taskmarket_still_images.py", contracts))),
  "faucet-ranking/v1": readFileSync(fileURLToPath(new URL("taskmarket_faucet_ranking.py", contracts))),
} satisfies Record<NonNullable<Job["juryPolicy"] | Job["imagePolicy"]>, Buffer>;
export function juryProgram(policy: Job["juryPolicy"] | Job["imagePolicy"]) {
  return policy ? juryPrograms[policy] : code;
}
function isResearch(policy: Job["juryPolicy"]) {
  return policy === "public-research/v1" || policy === "public-research/v2" || policy === "public-research/v3" || policy === "public-research/v4";
}
const deploymentEvents = parseAbi([
  "event CreatedTransaction(bytes32 indexed txId,uint256 txSlot)",
  "event NewTransaction(bytes32 indexed txId,address indexed recipient,address indexed activator)",
]);
// A mixed bounty may have both text and visual entries. An attachment must
// never change the program or comparison rules for another participant.
export function entryPolicy(job: Job, j: Judgment) {
  if (!entryEvidence(job,j).files.some(f=>f.image)) return job.juryPolicy;
  if (!isImagePolicy(job.imagePolicy) || job.faucetReportUrl)
    throw new Review("Image evidence requires an enrolled still image policy");
  return job.imagePolicy;
}
export function inputs(job: Job, j: Judgment) {
  const e = entryEvidence(job, j);
  const policy = entryPolicy(job,j);
  const visual = isImagePolicy(policy);
  const milestone = j.entryTx ? job.agreement.milestones[0] : job.agreement.milestones.find((m) => m.id === j.milestone)!;
  const metadata = {
    rubric_version: job.agreement.rubricVersion,
    milestone: j.milestone,
    taskId: job.id,
    ...(isResearch(job.juryPolicy) && e.taskReference && {taskReference:e.taskReference}),
    tempoChainId: e.chainId,
    diamond: e.diamond,
    worker: e.worker,
    ...(!visual && (job.juryPolicy === "proposal-review/v3" || job.juryPolicy === "proposal-review/v4") && {scorecard_policy:scorecardPolicy}),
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
    ...(job.juryPolicy === "faucet-ranking/v1" && {faucet_report:job.faucetReportUrl, faucet_archive:job.faucetArchive}),
    ...(policy && {comparison_policy:policy, ranked_bounty:job.agreement.mode === "bounty"}),
    ...(visual && {image_sources:milestone.webDomains ? "listed" : job.researchPolicy ? "automatic" : "files"}),
    ...((visual || job.juryPolicy === "proposal-review/v2" || job.juryPolicy === "proposal-review/v3" || job.juryPolicy === "proposal-review/v4" || isResearch(job.juryPolicy)) && job.agreement.milestones.length > 1 && {milestone_count:job.agreement.milestones.length}),
    ...(!job.juryPolicy && j.compareFixedClaim && milestone.webDomains && job.agreement.version === "genlayer-taskmarket/v2"
      && job.agreement.mode !== "bounty" && !j.entryTx && {comparison_policy:"fixed-web-claim/v1"}),
    ...(milestone.webDomains && {
      web: { ...webSources(milestone.webDomains, [...(job.postedDescriptionHash && job.agreement.rubricVersion === "taskmarket-posted-brief-v1" ? [job.agreement.brief] : []), milestone.rubric, ...e.files.map(f => f.text)], j.passageEvidence === true),
        ...(j.passageEvidence && e.description.includes("Each judge reads up to 6,000 characters per page.") && {prefixOnly:true}) },
    }),
  };
  return [job.agreement.brief, JSON.stringify(e.files), milestone.rubric, JSON.stringify(metadata)];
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
type JuryLifecycle = {
  storedStatus: number;
  decisionActive: boolean;
  latestDecision: { exists: boolean; decisionId: bigint; appealDeadline: bigint; status: number; result: number; resultHash: Hash };
};
const latestBlock = () => juryReader.getBlock();
const publicJuryHead = sharedJuryHead(latestBlock);
async function readJuryLifecycle(tx: Hash, getBlock = latestBlock) {
  const { address: data, abi } = testnetBradbury.consensusDataContract!;
  const block = await getBlock();
  const lifecycle = await juryReader.readContract({ address: data, abi, functionName: "getTransactionLifecycle",
    args: [tx, block.timestamp], blockNumber: block.number }) as JuryLifecycle;
  return {block,lifecycle};
}
// A leader can time out before proposing anything. The SDK derives the finalized outcome
// from the vote result, which is Idle in this case. Consensus retains the decision status.
export function finalizedTimeout(lifecycle: JuryLifecycle, timestamp: bigint) {
  const d = lifecycle.latestDecision;
  if (lifecycle.storedStatus !== 7 || lifecycle.decisionActive || !d.exists || d.decisionId <= 0n ||
      d.appealDeadline <= 0n || timestamp < d.appealDeadline || d.result !== 0 || d.resultHash !== zeroHash) return;
  if (d.status === 12) return "leader-timeout";
  if (d.status === 11) return "validators-timeout";
}
export async function observeRuling(tx: Hash, lifecycleOnly = false): Promise<LiveRuling> {
  // Finality and replacement checks always read their own fresh block.
  const {block,lifecycle} = await readJuryLifecycle(tx, lifecycleOnly ? latestBlock : publicJuryHead);
  const status = ["Unknown", "Pending", "Proposing", "Committing", "Revealing", "Accepted",
    "Undetermined", "Finalized", "Canceled", "Appeal revealing", "Appeal committing",
    "Validators timeout", "Leader timeout", "Leader revealing"][Number(lifecycle.storedStatus)] ?? "Processing";
  const latest = lifecycle.latestDecision;
  // Jury/quote RPC availability must never suppress the underlying decision or its deadline.
  const [jury, charge] = await Promise.all([
    lifecycleOnly ? {} : juryRounds(juryReader, tx, block.number).then(rounds => ({rounds}), () => ({juryStale:true as const})),
    !lifecycleOnly && lifecycle.decisionActive && block.timestamp < latest.appealDeadline
      ? observeAppeal(juryReader, tx, latest.decisionId, latest.appealDeadline, block.number) : {},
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
// Bradbury throttles schema inspection independently of reads and broadcasts. Share
// successful checks for identical code, but let a later tick retry a failed lookup.
export function createSchemaVerifier(
  lookup: (program: Uint8Array) => Promise<{methods?:Record<string,{readonly?:boolean}>}>,
  wait = (ms:number) => new Promise<void>(resolve => setTimeout(resolve, ms)),
) {
  const checks = new Map<Hash,Promise<void>>();
  async function check(program: Uint8Array) {
    for (let attempt = 0; ; attempt++) {
      let schema;
      try {
        schema = await lookup(program);
      } catch (error) {
        if (attempt >= 4 || !/rate limit|too many requests|\b429\b|-32017/i.test(String(error))) throw error;
        await wait(1000 * 2 ** attempt);
        continue;
      }
      if (!["get_input","get_result","get_web_evidence"].every(method => schema.methods?.[method]?.readonly))
        throw new Error("Phase 3 node could not verify the evaluator views");
      return;
    }
  }
  return (program:Uint8Array) => {
    const digest = keccak256(program);
    const cached = checks.get(digest);
    if (cached) return cached;
    const pending = check(program).catch(error => { checks.delete(digest); throw error; });
    checks.set(digest, pending);
    return pending;
  };
}
const verifyJuryProgram = createSchemaVerifier(program => observer.getContractSchemaForCode(program));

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
  // One representative program checks execution-node availability at startup.
  // Additional pinned programs are checked before their exact bytes can be signed.
  await verifyJuryProgram(scorecardCode);
  return client;
}
export async function bradburyPreflight(wallet?: Address) {
  const client = await connect();
  const rotations = await fundedJuryRotations();
  const [fees, balance] = await Promise.all([
    quoteJuryFees(wallet, rotations), wallet ? evm.getBalance({address:wallet}) : undefined,
  ]);
  const budget = {targetRotations:Number(targetJuryRotations), rotations:Number(rotations), depositGEN:formatEther(fees.feeValue),
    depositCovered:balance !== undefined && balance > fees.feeValue && fees.feeValue <= juryDepositCeiling(rotations)};
  return {network:"Bradbury Phase 3", chainId:client.chain.id, consensus:client.chain.consensusMainContract?.address,
    schemaVerified:true, wallet, balanceGEN:balance === undefined ? undefined : formatEther(balance), ...budget, bounty:budget};
}

function newJuryPolicy(agreement: Job["agreement"]): NonNullable<Job["juryPolicy"]> {
  const bounty = agreement.mode === "bounty";
  if (!bounty && agreement.milestones.length !== 1) return "proposal-review/v3";
  const fallback = bounty && mainnet ? "proposal-review/v1" : "proposal-review/v3";
  if (agreement.milestones.some(m => m.webDomains)) return fallback;
  // A wrapped or nested checklist needs the full brief, just as in the document jury.
  const header = /^\s*(?:#{1,6}\s*)?acceptance criteria\s*:?[^\S\n]*$/im.exec(agreement.brief);
  if (!header) return fallback;
  const after = agreement.brief.slice(header.index + header[0].length).trim();
  const rows = after.split(/\r?\n\s*\r?\n/, 1)[0].split(/\r?\n/);
  const numbered = rows.length <= 63 && rows.every((row, i) => {
    const match = /^\s*(\d+)[.)]\s+\S.*$/.exec(row);
    return match && Number(match[1]) === i + 1;
  });
  if (!numbered) return fallback;
  return bounty ? "document-ranking/v1" : "proposal-review/v4";
}

// Claims created before rotation funding can have proposal review pinned but no signed jury yet.
export async function pinJuryPolicy(job: Job, save: () => void, readRotations = fundedJuryRotations) {
  const bounty = job.agreement.mode === "bounty";
  let count = job.fundedJuryRotations ?? (bounty ? job.fundedBountyRotations : undefined);
  const started = job.judgments.some(j => j.replaces || j.inputUpload || j.signed || j.evmTx || j.tx || j.contract || j.result || j.finalJuryIssue);
  if (job.agreement.version === "genlayer-taskmarket/v2" && !job.decision && !started &&
      (!job.juryPolicy || (!bounty && count === undefined))) {
    const cap = await readRotations();
    if (cap < 0n || cap > targetJuryRotations) throw new Error("Invalid Bradbury rotation cap");
    count = Number(cap);
    job.fundedJuryRotations = count;
    job.juryPolicy ??= job.faucetReportUrl ? "faucet-ranking/v1" : job.researchPolicy ?? newJuryPolicy(job.agreement);
    save();
  }
  if (!job.juryPolicy || (!bounty && count === undefined)) return 0n;
  if (count === undefined || !Number.isSafeInteger(count) || count < 0 || count > Number(targetJuryRotations))
    throw new Review("Missing verified jury rotation budget");
  return BigInt(count);
}
export function bindRulingDeployment(j: Judgment) {
  if (j.bradburyPhase !== 3 && (j.signed || j.evmTx || j.tx || j.contract || j.result))
    throw new Review("This ruling originated on an earlier Bradbury deployment and requires its original record");
  if (j.evmTx && !j.signed && !j.tx) throw new Review("Missing journaled deployment envelope or ruling ID");
  if (!j.replaces && !j.signed && !j.evmTx && !j.tx && !j.contract && !j.result) {
    j.passageEvidence = true;
    j.compareFixedClaim = true;
  }
  j.bradburyPhase = 3;
}
// A replacement is possible only after a public terminal nondecision. Never re-open a
// successful verdict, a live appeal, a second attempt, or an expired marketplace window.
export function canReplaceJury(j: Judgment, outcome: string | undefined, deadlineMs: number | undefined, execution?: string) {
  // Consensus can also finalize agreement that the constructor failed. Only an explicit
  // execution failure proves there was no deployed verdict. Missing RPC data proves nothing.
  const noVerdict = ["undetermined","leader-timeout","validators-timeout"].includes(outcome ?? "") ||
    (outcome === "accepted" && execution === "FINISHED_WITH_ERROR");
  return !j.replaces && !!j.tx && !!j.evmTx && !j.result && !j.contract && j.bradburyPhase === 3 &&
    !!deadlineMs && Date.now() < deadlineMs && noVerdict;
}
async function originalDeployment(original: NonNullable<Judgment["replaces"]>, expected: string[], payer: Address) {
  const [receipt,transaction] = await Promise.all([evm.getTransactionReceipt({hash:original.evmTx}), evm.getTransaction({hash:original.evmTx})]);
  const ids = parseEventLogs({abi:deploymentEvents,logs:receipt.logs.filter(l=>l.address.toLowerCase()===bradburyDeployment.consensus)});
  if (receipt.status !== "success" || receipt.blockHash !== transaction.blockHash || !ids.length ||
      ids.some(e=>e.args.txId!==original.tx) || transaction.to?.toLowerCase()!==bradburyDeployment.consensus ||
      transaction.from.toLowerCase()!==payer.toLowerCase()) throw new Review("Original jury deployment provenance mismatch");
  const {args:[params]} = decodeFunctionData({abi:juryCall,data:transaction.input});
  if (params.sender.toLowerCase()!==payer.toLowerCase() || params.recipient!==zeroAddress)
    throw new Review("Original jury is not an evaluator deployment");
  return checkedOriginalProgram(params.txCalldata,expected,address=>juryReader.getCode({address}));
}
export async function checkedOriginalProgram(calldata:Hash, expected:string[], readCode:ReadInputCode) {
  const payload = fromRlp(calldata);
  if (!Array.isArray(payload) || payload.length!==3 || typeof payload[0]!=="string" || typeof payload[1]!=="string" || payload[2]!=="0x00")
    throw new Review("Expected the original non-leader-only jury program");
  const data = genAbi.calldata.decode(hexToBytes(payload[1] as Hash));
  const args = data instanceof Map ? data.get("args") : undefined;
  if (!Array.isArray(args) || args.length!==4 || !args.every(x=>typeof x==="string") || expected.length!==4)
    throw new Review("Original jury inputs are missing");
  const same = (values:string[]) => values.every((v,i)=>v===args[i]);
  if (!same(expected) && !same(deploymentInputs(expected)) && !same(stagedDescriptor(expected)) &&
      !await matchesOriginalStream(args,expected,readCode))
    throw new Review("Original jury inputs differ from the committed case");
  return {code:hexToBytes(payload[0] as Hash), args:args as string[], calldata};
}
export async function bradbury(privateKey: Hash) {
  const account = privateKeyToAccount(privateKey);
  const client = await connect();
  const consensus = address.parse(client.chain.consensusMainContract?.address);
  const chain = await broadcaster.getChainId();
  if (chain !== bradburyDeployment.chainId || (await broadcaster.getBlock({blockNumber:0n})).hash !== bradburyDeployment.genesis)
    throw new Error("Unexpected Bradbury broadcast network");
  return async (job: Job, j: Judgment, save: () => void, deadlineMs?: number) => {
    if (deadlineMs===0 && j.inputUpload) {
      await stageJuryInputs(inputs(job,j),j,save,0,account,broadcaster,true);
      return;
    }
    const rotations = j.replaces ? BigInt(j.replaces.rotations) : await pinJuryPolicy(job,save);
    if (job.juryPolicy === "faucet-ranking/v1" && !job.faucetArchive) {
      if (j.signed || j.evmTx || j.tx || j.replaces || !j.taskExpiresAtUTC)
        throw new Review("Missing original faucet archive commitment");
      const source = job.faucetReportUrl;
      if (!source) throw new Review("Missing enrolled faucet monitor");
      const sha256 = await readArchiveDigest(source,j.taskExpiresAtUTC);
      job.faucetArchive = {cutoffUTC:j.taskExpiresAtUTC,sha256};
      save();
    }
    bindRulingDeployment(j);
    const args = inputs(job, j);
    if (!j.signed && !j.tx) {
      if (!deadlineMs || Date.now() >= deadlineMs) throw new Error("Bradbury deployment requires an open evaluation window");
      // Stop the SDK after signing. The durable journal is the source for every broadcast.
      const original = j.replaces ? await originalDeployment(j.replaces,args,account.address) : undefined;
      const policy = entryPolicy(job,j);
      const program = original?.code ?? juryProgram(policy);
      await verifyJuryProgram(program);
      const journaled = new Error("Deployment journaled");
      const signer: typeof account = {
        ...account,
        async signTransaction(transaction, options) {
          if (!transaction.gas || transaction.gas <= 200_000n) throw new Error("Waiting for a verified Bradbury deployment gas estimate");
          if (Date.now() >= deadlineMs) throw new Error("Evaluation deadline passed before signing");
          if (original && (!transaction.data || decodeFunctionData({abi:juryCall,data:transaction.data}).args[0].txCalldata !== original.calldata))
            throw new Review("Replacement must reproduce the exact original program and arguments");
          journalEnvelope(j,await account.signTransaction(transaction,options),save);
          throw journaled;
        },
      };
      let payload = original?.args ?? deploymentInputs(args);
      // The larger scorecard plus even a small inline brief can exceed Orbit's
      // deployment gas limit. Staging binds the same four arguments by hash.
      const stage = isImagePolicy(policy) || isResearch(job.juryPolicy) || job.juryPolicy === "proposal-review/v3" || job.juryPolicy === "proposal-review/v4" || j.inputUpload ||
        payload.reduce((sum,arg) => sum + Buffer.byteLength(arg), 0) > 4000;
      if (!original && stage) {
        const staged = await stageJuryInputs(args,j,save,deadlineMs,account,broadcaster);
        if (!staged) return;
        payload = staged;
      }
      const fees = await quoteJuryFees(account.address,rotations);
      if (fees.feeValue > juryDepositCeiling(rotations))
        throw new Error("Waiting for a Bradbury deposit quote within the " + formatEther(juryDepositCeiling(rotations)) + " test GEN limit");
      if ((await evm.getBalance({ address: account.address })) <= fees.feeValue)
        throw new Error("Waiting for Bradbury test GEN to cover the deposit and network fee");
      try {
        await client.deployContract({ account: signer, code:new Uint8Array(program), args:payload,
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
    let outcome = tx.lifecycle.state === "finalized" ? tx.lifecycle.outcome : undefined;
    if (tx.lifecycle.state === "finalized" && !outcome) {
      const {block,lifecycle} = await readJuryLifecycle(j.tx);
      outcome = finalizedTimeout(lifecycle,block.timestamp);
      if (!outcome) throw new Error("Waiting for a verifiable finalized Bradbury outcome");
    }
    if (outcome === "accepted" &&
        (!tx.txExecutionResultName || tx.txExecutionResultName === "NOT_VOTED"))
      throw new Error("Waiting for Bradbury to return the finalized execution result");
    const failure = tx.lifecycle.state === "canceled" ? "Bradbury consensus ended " + tx.statusName
      : outcome !== "accepted" ? "Finalized consensus did not accept the ruling"
      : tx.txExecutionResultName === "FINISHED_WITH_ERROR" ? "Finalized deployment did not execute successfully"
      : tx.txExecutionResultName !== "FINISHED_WITH_RETURN" ? "Unexpected finalized execution status" : undefined;
    if (tx.lifecycle.state === "finalized" && canReplaceJury(j,outcome,deadlineMs,tx.txExecutionResultName)) {
      const observed = await observeRuling(j.tx,true);
      if (observed.status !== "Finalized" || !observed.deadline || observed.deadline*1000>Date.now()) return;
      const rotations = await fundedJuryRotations();
      if (Date.now() >= deadlineMs!) return;
      j.replaces = {tx:j.tx,evmTx:j.evmTx!,rotations:Number(rotations)};
      delete j.tx; delete j.evmTx; delete j.signedAt; delete j.previousEvmTxs; delete j.finalJuryIssue;
      save();
      return; // A subsequent worker tick revalidates the market and publishes the original jury link.
    }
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
