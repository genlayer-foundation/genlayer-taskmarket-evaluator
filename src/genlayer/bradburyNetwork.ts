import { createClient, createFeesDistribution } from "genlayer-js";
import { testnetBradbury } from "genlayer-js/chains";
import {createPublicClient, http, parseAbi, type Account, type Address} from "viem";

// The intelligent-contract node and the underlying Orbit chain have different RPCs.
export const bradburyEndpoint = "https://rpc.bradbury.genlayer.com";
export const orbitEndpoint = testnetBradbury.rpcUrls.default.http[0];

// Orbit handles fees, broadcasts and consensus receipts. GenVM executes views and reads schemas.
export function createBradburyClient(account?: Account, endpoint = orbitEndpoint) {
  const consensus = createClient({ chain: testnetBradbury, account, endpoint });
  const node = createClient({ chain: testnetBradbury, endpoint: bradburyEndpoint });
  return { ...consensus, getContractSchemaForCode: node.getContractSchemaForCode,
    getContractSchema: node.getContractSchema, readContract: node.readContract, getContractCode: node.getContractCode };
}

// genlayer-networks/bradbury-phase-3, consensus v0.6.0. Phase 2 shares the same rollup.
export const bradburyDeployment = {
  chainId: 4221,
  genesis: "0x17d89764d4f4f963158fc4c5e8f2cb670c2837740b35f37081c12860c3df97e4",
  manager: "0x0192c6c9482251790965b7136352b26234d81d79",
  consensus: "0x0f4f0e05475723790e4a2ed0598370783c300926",
  data: "0x2247b85b7ca7fb1fea990b4afab4328d9c597f28",
} as const;

export const juryFeeOptions = {
  leaderTimeunitsAllocation: 130n,
  validatorTimeunitsAllocation: 230n,
  executionBudgetPerRound: 10n ** 18n,
  appealRounds: 0n,
  rotations: [0n],
  totalMessageFees: 0n,
};
export const targetBountyRotations = 10n;
export const depositCeiling = 3n * 10n ** 18n;
export function juryDepositCeiling(rotations: bigint) {
  if (rotations < 0n || rotations > targetBountyRotations) throw new Error("Unsupported jury rotation count");
  // One execution budget per attempt plus room for protocol fees.
  return rotations === 0n ? depositCeiling : (rotations + 2n) * 10n ** 18n;
}

const feeViews = parseAbi([
  "function maxRotationsPerRound() view returns (uint256)",
  "function GENPerTimeUnit() view returns (uint256)",
  "function storageUnitPrice() view returns (uint256)",
  "function quoteGasPrice() view returns (uint256)",
  "function calculateRoundFees((uint256 leaderTimeunitsAllocation,uint256 validatorTimeunitsAllocation,uint256 appealRounds,uint256 executionBudgetPerRound,uint256 executionConsumed,uint256 totalMessageFees,uint256[] rotations,uint256 maxPriceGenPerTimeUnit,uint256 storageFeeMaxGasPrice,uint256 receiptFeeMaxGasPrice),uint256,uint256) view returns (uint256)",
]);
const feeReader = createPublicClient({transport:http(bradburyEndpoint)});
export async function fundedBountyRotations() {
  const cap = await feeReader.readContract({address:testnetBradbury.feeManagerContract!.address,
    abi:feeViews, functionName:"maxRotationsPerRound"});
  return cap < targetBountyRotations ? cap : targetBountyRotations;
}
export async function quoteJuryFees(payer?: Address, rotations = 0n) {
  // The evaluator sets its execution budget explicitly. Quote the fixed distribution on one
  // block using bounded read gas and the actual payer, including when L2 gas prices spike.
  const block = await feeReader.getBlock();
  const at = {address:testnetBradbury.feeManagerContract!.address, abi:feeViews,
    blockNumber:block.number, gas:1_000_000n, account:payer} as const;
  const [timePrice, storagePrice, quotedGasPrice, gasPrice] = await Promise.all([
    feeReader.readContract({...at,functionName:"GENPerTimeUnit"}),
    feeReader.readContract({...at,functionName:"storageUnitPrice"}),
    feeReader.readContract({...at,functionName:"quoteGasPrice"}),
    feeReader.getGasPrice(),
  ]);
  const receiptPrice = quotedGasPrice > gasPrice ? quotedGasPrice : gasPrice;
  if (!receiptPrice) throw new Error("Missing Bradbury receipt gas price");
  const cap = (price:bigint) => (price * 12_000n + 9_999n) / 10_000n;
  const distribution = createFeesDistribution({...juryFeeOptions,rotations:[rotations],
    maxPriceGenPerTimeUnit:cap(timePrice),storageFeeMaxGasPrice:cap(storagePrice),receiptFeeMaxGasPrice:cap(receiptPrice)});
  const feeValue = await feeReader.readContract({...at,functionName:"calculateRoundFees",
    args:[distribution,BigInt(testnetBradbury.defaultNumberOfInitialValidators),0n]});
  return {distribution,feeValue};
}

export async function deploymentFees(client: ReturnType<typeof createClient>) {
  if (!client.chain.isStudio && !client.chain.feeManagerContract) return;
  const estimate = await client.estimateTransactionFees(juryFeeOptions);
  if (!estimate.policy.enabled) return;
  if (estimate.feeValue > depositCeiling) throw new Error("Quoted jury deposit exceeds 3 GEN");
  return estimate;
}
