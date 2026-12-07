import { deflateSync } from "node:zlib";
import { bytesToHex, concatHex, encodeAbiParameters, getContractAddress, keccak256, numberToHex,
  parseTransaction, sha256, size, zeroHash, type Hash, type LocalAccount, type TransactionSerializedLegacy, recoverTransactionAddress, type PublicClient } from "viem";
import { bradburyDeployment } from "../genlayer/bradburyNetwork.js";
import type { Judgment } from "./model.js";

// The standard deterministic deployment proxy is already present on Bradbury.
const factory = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
const factoryHash = "0x2fa86add0aed31f33a762c9d88e807c475bd51d0f52bd0955754b2608f7e4989";
const chunkBytes = 16_384;

// A read-only EVM program: copy the following constant bytes from its own code and return them.
// Used once as initcode to install the runtime, and once by the runtime to return ABI-encoded bytes.
function constantReturn(data: Hash) {
  return concatHex(["0x61",numberToHex(size(data),{size:2}),"0x80600c6000396000f3",data]);
}
export function inputParts(args: string[]) {
  const raw = Buffer.from(JSON.stringify(args));
  if (raw.length > 800_000) throw new Error("Jury input exceeds the supported transport limit");
  const compressed = deflateSync(raw);
  const parts = [];
  for (let offset=0; offset<compressed.length; offset+=chunkBytes) {
    const bytes = bytesToHex(compressed.subarray(offset,offset+chunkBytes));
    const runtime = constantReturn(encodeAbiParameters([{type:"bytes"}],[bytes]));
    const init = constantReturn(runtime);
    const address = getContractAddress({from:factory,opcode:"CREATE2",salt:zeroHash,bytecode:init});
    parts.push({address, runtimeHash:keccak256(runtime), data:concatHex([zeroHash,init])});
  }
  return {parts, digest:sha256(raw)};
}

function descriptor(bundle: ReturnType<typeof inputParts>) {
  return ["","","","bradbury-inputs/v1:"+JSON.stringify({sha256:bundle.digest.slice(2),parts:bundle.parts.map(p=>p.address)})];
}
export const stagedDescriptor = (args:string[]) => descriptor(inputParts(args));

// Include only a transport marker in the fourth argument. A normal metadata argument is JSON.
export async function stageJuryInputs(args: string[], j: Judgment, save: () => void, deadline: number,
  account: LocalAccount, rpc: PublicClient, finishReservedOnly = false): Promise<string[] | undefined> {
  const bundle = inputParts(args);
  const parts = finishReservedOnly ? bundle.parts.filter(part => part.address === j.inputUpload?.address) : bundle.parts;
  if (finishReservedOnly && parts.length !== 1) throw new Error("Missing original jury input reservation");
  const factoryCode = await rpc.getCode({address:factory});
  if (!factoryCode || keccak256(factoryCode) !== factoryHash) throw new Error("Unexpected Bradbury input factory");
  // The jury executes on this same chain after the input writes. Its constructor also checks the digest.
  const block = await rpc.getBlockNumber({cacheTime:0});
  for (const part of parts) {
    const code = await rpc.getCode({address:part.address,blockNumber:block-1n});
    if (code && keccak256(code) !== part.runtimeHash) throw new Error("Unexpected immutable jury input code");
    const reservation = j.inputUpload?.address === part.address ? j.inputUpload : undefined;
    if (code && !reservation) continue;
    if (j.inputUpload && !reservation) throw new Error("Reserved jury input differs from evidence");
    if (reservation) {
      const signed = reservation.signed;
      const tx = parseTransaction(signed);
      if (tx.to?.toLowerCase() !== factory.toLowerCase() || tx.data !== part.data || tx.chainId !== bradburyDeployment.chainId ||
          tx.type !== "legacy" || tx.value || tx.nonce === undefined || !tx.gas || !tx.gasPrice ||
          tx.gas > 8_000_000n || tx.gas*tx.gasPrice > 10n**18n/10n ||
          (await recoverTransactionAddress({serializedTransaction:signed as TransactionSerializedLegacy})).toLowerCase() !== account.address.toLowerCase())
        throw new Error("Invalid reserved jury input transaction");
      if (code) {
        // Another uploader can install the same public bytes. Keep our nonce reserved
        // until our account's transaction count advances on the same canonical block.
        const count = await rpc.getTransactionCount({address:account.address,blockNumber:block-1n});
        if (count > tx.nonce) {
          delete j.inputUpload;
          save();
          continue;
        }
        await rpc.sendRawTransaction({serializedTransaction:signed});
        return;
      }
      const latest = await rpc.getTransactionCount({address:account.address});
      if (latest > tx.nonce) {
        if (await rpc.getTransactionCount({address:account.address,blockTag:"finalized"}) > tx.nonce) {
          delete j.inputUpload; save(); // Mined without installing this chunk. The next tick rechecks its address.
        }
        return;
      }
    }
    if (await rpc.getCode({address:part.address,blockTag:"latest"})) return; // Wait for one successor block.
    if (!finishReservedOnly && Date.now() >= deadline) return;
    const gasPrice = await rpc.getGasPrice();
    let reserved = j.inputUpload;
    if (!reserved || ((parseTransaction(reserved.signed).gasPrice ?? 0n) < gasPrice && Date.now()-reserved.signedAt>60_000)) {
      const prior = reserved && parseTransaction(reserved.signed);
      const nonce = prior?.nonce ?? await rpc.getTransactionCount({address:account.address,blockTag:"pending"});
      const gas = await rpc.estimateGas({account:account.address,to:factory,data:part.data});
      const minPrice = ((prior?.gasPrice ?? 0n)*9n+7n)/8n;
      const price = (gasPrice*105n+99n)/100n;
      const gasLimit = gas + gas/4n;
      const offer = price > minPrice ? price : minPrice;
      if (gasLimit > 8_000_000n || gasLimit * offer > 10n**18n/10n) throw new Error("Bradbury input upload exceeds gas budget");
      if (!finishReservedOnly && Date.now() >= deadline) return;
      const signed = await account.signTransaction({type:"legacy",chainId:bradburyDeployment.chainId,nonce,
        to:factory,data:part.data,value:0n,gas:gasLimit,gasPrice:offer});
      reserved = j.inputUpload = {address:part.address,signed,signedAt:Date.now()};
      save();
    }
    const sent = await rpc.sendRawTransaction({serializedTransaction:reserved.signed});
    if (sent !== keccak256(reserved.signed)) throw new Error("Unexpected jury input broadcast hash");
    return;
  }
  if (j.inputUpload) throw new Error("Orphaned jury input reservation");
  return finishReservedOnly ? undefined : descriptor(bundle);
}
