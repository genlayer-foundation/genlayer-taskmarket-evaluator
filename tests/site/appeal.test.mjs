import { describe, it, expect, vi } from "vitest";
import { encodeFunctionData } from "viem";
import { testnetBradbury } from "genlayer-js/chains";
import { appealCalldata, challenge, testGen } from "../../site/assets/appeal.mjs";

// The public Nov 30 Phase 3 ruling and its actual decision-1 charge. The
// wallet mock never connects to a network or signs a transaction.
const tx = "0xa59c0a11120f25ad1f6968f19b4a7ca5103abc6f46d5bb743859188171130186";
const evmTx = "0xb7c0642b091cac6ee73f9712f5eb6707820231b855353789866f74c5b7f816c5";
const envelope = "0x63e80c4d5f25bdea66175ac41eca145a2c85fb03209fb7b046e593f0946cf62b";
const from = "0x" + "77".repeat(20);
const signer = "0xc8ddec88b7062374df73f20bfdb2287cb027ae01";
const main = testnetBradbury.consensusMainContract.address.toLowerCase();
const bond = "1610", funding = "2000000000000016638";
function fixture(override={}) {
  const m = {tx,evmTx,bradburyPhase:3,status:"Accepted",decision:"1",deadline:Math.floor(Date.now()/1000)+180,
    quote:{bond,funding}};
  const quote = "0x" + [1,bond,funding,m.deadline].map(x => BigInt(x).toString(16).padStart(64,"0")).join("");
  const receipt = {status:"0x1",transactionHash:evmTx,from:signer,to:main,logs:[{address:main,topics:[
    "0x8620e7f03a280a3d2aa84bd41ba19524c2d7f1dbfa9d79cb81877b0f8c963f9b",tx]}]};
  const request = vi.fn(async ({method,params=[]}) => {
    if (override[method]) return override[method](params,receipt,quote);
    if (method === "eth_chainId") return "0x107d";
    if (method === "eth_accounts" || method === "eth_requestAccounts") return [from];
    if (method === "eth_getTransactionReceipt") return receipt;
    if (method === "eth_getBlockByNumber") return params[0] === "0x0"
      ? {hash:"0x17d89764d4f4f963158fc4c5e8f2cb670c2837740b35f37081c12860c3df97e4"}
      : {number:"0x10",timestamp:"0x1"};
    if (method === "eth_call") {
      if (params[0].data.startsWith("0x326e524b")) return quote;
      if (params[0].data === "0x3ab76e9f") return "0x" + "0192c6c9482251790965b7136352b26234d81d79".padStart(64,"0");
      if (params[0].from && params[1] === "latest") return "0x";
    }
    if (method === "eth_sendTransaction") return envelope;
    throw Error("Unexpected wallet method: " + method);
  });
  return {m,request};
}

describe("Phase 3 appeal", () => {
  it("encodes the canonical SDK 2.1 normalized fee schedule and exact charge",async () => {
    const expected = encodeFunctionData({abi:testnetBradbury.consensusMainContract.abi,functionName:"topUpAndSubmitAppeal",
      args:[tx,1n,{leaderTimeunitsAllocation:0n,validatorTimeunitsAllocation:0n,appealRounds:0n,executionBudgetPerRound:0n,
        executionConsumed:0n,totalMessageFees:0n,rotations:[0n],maxPriceGenPerTimeUnit:0n,storageFeeMaxGasPrice:0n,receiptFeeMaxGasPrice:0n}]});
    expect(appealCalldata(tx,"1")).toBe(expected);
    const {m,request}=fixture();
    expect(await challenge({request},m,"tempo-testnet",()=>true)).toBe(envelope);
    expect(request.mock.calls.at(-1)[0]).toEqual({method:"eth_sendTransaction",params:[{from,to:main,
      chainId:"0x107d",data:expected,value:"0x"+(BigInt(bond)+BigInt(funding)).toString(16)}]});
    expect(testGen(BigInt(bond)+BigInt(funding))).toBe("2.000000000000018248 test GEN");
  });
  it.each([
    ["wrong signer",{eth_getTransactionReceipt:(_,r)=>({...r,from})}],
    ["wrong creation target",{eth_getTransactionReceipt:(_,r)=>({...r,to:from})}],
    ["substituted ruling",{eth_getTransactionReceipt:(_,r)=>({...r,logs:[]})}],
    ["wrong chain",{eth_chainId:()=>"0x1",wallet_switchEthereumChain:()=>null}],
    ["mismatched deployment",{eth_call:()=>"0x"+"0".repeat(64)}],
    ["changed account",{eth_accounts:()=>[signer]}],
    ["changed quote",{eth_call:params=>params[0].data==="0x3ab76e9f"?"0x"+"0192c6c9482251790965b7136352b26234d81d79".padStart(64,"0"):"0x"}],
  ])("never sends for %s",async (_,overrides) => {
    const {m,request}=fixture(overrides);
    await expect(challenge({request},m,"tempo-testnet",()=>true)).rejects.toThrow();
    expect(request.mock.calls.some(([arg])=>arg.method==="eth_sendTransaction")).toBe(false);
  });
  it("refuses stale quotes, expired windows and an evaluator from the other network", async () => {
    const {m,request}=fixture();
    await expect(challenge({request},{...m,deadline:1},"tempo-testnet",()=>true)).rejects.toThrow();
    await expect(challenge({request},m,"tempo-testnet",()=>false)).rejects.toThrow();
    await expect(challenge({request},{...m,quoteStale:true},"tempo-testnet",()=>true)).rejects.toThrow();
    await expect(challenge({request},m,"tempo-mainnet",()=>true)).rejects.toThrow();
    expect(request.mock.calls.some(([arg])=>arg.method==="eth_sendTransaction")).toBe(false);
  });
});
