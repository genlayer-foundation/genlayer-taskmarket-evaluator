import { testnetBradbury } from "genlayer-js/chains";
import { decodeFunctionData, encodeFunctionData, keccak256, parseAbi, parseTransaction,
  recoverTransactionAddress, TransactionReceiptNotFoundError, zeroAddress,
  type Address, type Hash, type PublicClient, type TransactionSerializedLegacy } from "viem";
import { bradburyDeployment, targetBountyRotations, juryDepositCeiling, juryFeeOptions, type quoteJuryFees } from "../genlayer/bradburyNetwork.js";
import type { Judgment } from "./model.js";

export const juryCall = parseAbi([
  "struct Fees { uint256 leaderTimeunitsAllocation; uint256 validatorTimeunitsAllocation; uint256 appealRounds; uint256 executionBudgetPerRound; uint256 executionConsumed; uint256 totalMessageFees; uint256[] rotations; uint256 maxPriceGenPerTimeUnit; uint256 storageFeeMaxGasPrice; uint256 receiptFeeMaxGasPrice; }",
  "struct Message { uint8 messageType; bool onAcceptance; uint256 parentIndex; address recipient; bytes32 callKey; uint256 budget; bytes feeParams; }",
  "struct Params { address sender; address recipient; uint256 numOfInitialValidators; uint256 maxRotations; uint256 validUntil; uint256 saltNonce; uint256 userValue; Fees feesDistribution; bytes txCalldata; Message[] messageAllocations; }",
  "function addTransaction(Params _params) payable",
]);

export function journalEnvelope(j: Judgment, signed: Hash, save: () => void) {
  if (j.evmTx) {
    if (!j.signed || keccak256(j.signed) !== j.evmTx) throw new Error("Bradbury envelope hash mismatch");
    j.previousEvmTxs = [...(j.previousEvmTxs ?? []), j.evmTx];
  }
  j.signed = signed;
  j.evmTx = keccak256(signed);
  j.signedAt = Date.now();
  save();
}

export async function minedEnvelope(j: Judgment, io: Pick<PublicClient,"getTransactionReceipt">) {
  if (!j.evmTx) return;
  for (const hash of [j.evmTx, ...(j.previousEvmTxs ?? []).slice().reverse()]) {
    const receipt = await io.getTransactionReceipt({hash}).catch(error => {
      if (!(error instanceof TransactionReceiptNotFoundError)) throw error;
    });
    if (receipt?.transactionHash === hash) return receipt;
  }
}

export function reservedDeployment(raw: Hash) {
  const tx = parseTransaction(raw);
  if (tx.type !== "legacy" || tx.chainId !== bradburyDeployment.chainId ||
      tx.to?.toLowerCase() !== bradburyDeployment.consensus || !tx.data ||
      tx.nonce === undefined || !tx.gasPrice || !tx.gas || !tx.value)
    throw new Error("Unexpected reserved Bradbury deployment");
  const {args:[params]} = decodeFunctionData({abi:juryCall,data:tx.data});
  const rotations = params.maxRotations;
  if (rotations > targetBountyRotations || params.feesDistribution.rotations.length !== 1 ||
      params.feesDistribution.rotations[0] !== rotations || tx.value > juryDepositCeiling(rotations))
    throw new Error("Unexpected reserved Bradbury rotation budget");
  return {tx,params,rotations,nonce:tx.nonce,gasPrice:tx.gasPrice} as const;
}

// Preserve the signed jury program, evidence, budget and nonce. Only current fee prices and
// an expired submission timestamp may change. One nonce can mine at most one candidate.
export async function refreshDeployment(raw: Hash, payer: Address, fees: Awaited<ReturnType<typeof quoteJuryFees>>,
    price: bigint, now: bigint, deadline: bigint) {
  const {params, rotations, nonce, gasPrice} = reservedDeployment(raw);
  const old = params.feesDistribution;
  if ((await recoverTransactionAddress({serializedTransaction:raw as TransactionSerializedLegacy})).toLowerCase() !== payer.toLowerCase() ||
      params.sender.toLowerCase() !== payer.toLowerCase() || params.recipient !== zeroAddress || params.userValue !== 0n ||
      params.saltNonce !== 0n || params.messageAllocations.length ||
      params.numOfInitialValidators !== BigInt(testnetBradbury.defaultNumberOfInitialValidators) ||
      old.leaderTimeunitsAllocation !== juryFeeOptions.leaderTimeunitsAllocation ||
      old.validatorTimeunitsAllocation !== juryFeeOptions.validatorTimeunitsAllocation ||
      old.appealRounds !== juryFeeOptions.appealRounds || old.executionConsumed !== 0n ||
      old.executionBudgetPerRound !== juryFeeOptions.executionBudgetPerRound || old.totalMessageFees !== 0n ||
      fees.distribution.rotations.length !== 1 || fees.distribution.rotations[0] !== rotations || params.txCalldata === "0x")
    throw new Error("Fee refresh is restricted to the original evaluator deployment");
  if (now >= deadline || fees.feeValue <= 0n || fees.feeValue > juryDepositCeiling(rotations))
    throw new Error("Bradbury evaluation deadline or deposit limit reached");
  const bumped = (gasPrice * 9n + 7n) / 8n;
  const offered = (price * 105n + 99n) / 100n;
  const newPrice = offered > bumped ? offered : bumped;
  // A dropped envelope with an expired timestamp can be resubmitted at today's lower price.
  const gasOffer = now >= params.validUntil ? offered : newPrice;
  if (gasOffer > fees.distribution.receiptFeeMaxGasPrice) throw new Error("Waiting for a compatible Bradbury fee quote");
  const renewed = now + 3600n < deadline ? now + 3600n : deadline;
  const validUntil = params.validUntil > now ? params.validUntil : renewed;
  const {maxPriceGenPerTimeUnit,storageFeeMaxGasPrice,receiptFeeMaxGasPrice} = fees.distribution;
  const data = encodeFunctionData({abi:juryCall,functionName:"addTransaction",args:[{...params,validUntil,
    feesDistribution:{...old,maxPriceGenPerTimeUnit,storageFeeMaxGasPrice,receiptFeeMaxGasPrice}}]});
  return {type:"legacy",chainId:bradburyDeployment.chainId,to:bradburyDeployment.consensus,
    nonce,data,gasPrice:gasOffer,value:fees.feeValue} as const;
}
