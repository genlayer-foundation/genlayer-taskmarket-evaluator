import { describe, expect, it, vi } from "vitest";
import { decodeFunctionData, encodeFunctionData, keccak256, TransactionReceiptNotFoundError, zeroAddress, type Hash, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { testnetBradbury } from "genlayer-js/chains";
import { bradburyDeployment, depositCeiling, juryFeeOptions } from "../genlayer/bradburyNetwork.js";
import { journalEnvelope, juryCall, minedEnvelope, refreshDeployment, reservedDeployment } from "./juryEnvelope.js";
import type { Judgment } from "./model.js";
const account = privateKeyToAccount(generatePrivateKey());
const feesDistribution = {...juryFeeOptions, executionConsumed:0n,maxPriceGenPerTimeUnit:2n,storageFeeMaxGasPrice:3n,receiptFeeMaxGasPrice:120n};
const params = {sender:account.address,recipient:zeroAddress as Address,saltNonce:0n,numOfInitialValidators:BigInt(testnetBradbury.defaultNumberOfInitialValidators),
  maxRotations:0n,validUntil:3000n,userValue:0n,feesDistribution,txCalldata:"0x1234" as Hash,messageAllocations:[]};
const freshFees = {feeValue:100n,distribution:{...feesDistribution,receiptFeeMaxGasPrice:1200n}};
async function signed(p=params,nonce=17) {
  return account.signTransaction({to:bradburyDeployment.consensus,chainId:4221,value:90n,gas:1_000_000n,
    nonce,gasPrice:100n,type:"legacy",data:encodeFunctionData({abi:juryCall,functionName:"addTransaction",args:[p]})});
}
describe("Bradbury jury envelope recovery", () => {
  it("refreshes the same published deployment and nonce, preserving its original evidence and jury policy",async () => {
    const raw = await signed();
    const refreshed = await refreshDeployment(raw,account.address,freshFees,1000n,2000n,5000n);
    expect(refreshed).toMatchObject({nonce:17,chainId:4221,to:bradburyDeployment.consensus,value:100n,gasPrice:1050n});
    const {args:[actual]} = decodeFunctionData({abi:juryCall,data:refreshed.data});
    expect(actual).toEqual({...params,feesDistribution:freshFees.distribution});
    const renewed = await refreshDeployment(raw,account.address,freshFees,1000n,3200n,5000n);
    expect(decodeFunctionData({abi:juryCall,data:renewed.data}).args[0].validUntil).toBe(5000n);
  });
  it.each([5n,10n])("preserves %s funded rotations during recovery and rejects mixed budgets", async rotations => {
    const distribution = {...feesDistribution,rotations:[rotations]};
    const raw = await signed({...params,maxRotations:rotations,feesDistribution:distribution});
    const fees = {feeValue:(rotations + 1n) * 10n ** 18n + 30000n,distribution:{...freshFees.distribution,rotations:[rotations]}};
    const request = await refreshDeployment(raw,account.address,fees,1000n,2000n,5000n);
    const {args:[call]} = decodeFunctionData({abi:juryCall,data:request.data});
    expect(call.maxRotations).toBe(rotations);
    expect(call.feesDistribution.rotations).toEqual([rotations]);
    expect(request.value).toBe(fees.feeValue);
    await expect(refreshDeployment(raw,account.address,freshFees,1000n,2000n,5000n)).rejects.toThrow("restricted");
    const overBudget = (rotations + 2n) * 10n ** 18n + 1n;
    await expect(refreshDeployment(raw,account.address,{...fees,feeValue:overBudget},1000n,2000n,5000n)).rejects.toThrow("limit");
    for (const n of [0n,11n]) {
      const wrong = await signed({...params,maxRotations:n,feesDistribution:distribution});
      expect(() => reservedDeployment(wrong)).toThrow("rotation budget");
    }
  });
  it("refuses another signer, a different jury or recipient, a closed window, and an excessive deposit", async () => {
    const raw = await signed();
    await expect(refreshDeployment(raw,zeroAddress,freshFees,1000n,2000n,5000n)).rejects.toThrow("restricted");
    for (const p of [{...params,recipient:account.address},{...params,numOfInitialValidators:1n},
      {...params,feesDistribution:{...feesDistribution,executionBudgetPerRound:1n}}]) {
      await expect(refreshDeployment(await signed(p),account.address,freshFees,1000n,2000n,5000n)).rejects.toThrow("restricted");
    }
    await expect(refreshDeployment(raw,account.address,{...freshFees,feeValue:depositCeiling+1n},1000n,2000n,5000n)).rejects.toThrow("limit");
    await expect(refreshDeployment(raw,account.address,freshFees,1000n,5000n,5000n)).rejects.toThrow("deadline");
    expect(() => reservedDeployment("0x1234")).toThrow();
  });
  it.each([0,1])("recovers whichever same-nonce candidate mined after a restart (candidate %i)", async winner => {
    const first = await signed(), next = await refreshDeployment(first,account.address,freshFees,1000n,2000n,5000n);
    const second = await account.signTransaction({...next,gas:1_000_000n});
    const j: Judgment = {milestone:"work"};
    const save = vi.fn();
    journalEnvelope(j,first,save); journalEnvelope(j,second,save);
    expect(save).toHaveBeenCalledTimes(2);
    expect(j.previousEvmTxs).toEqual([keccak256(first)]);
    const hash = keccak256([first,second][winner]);
    const getTransactionReceipt = vi.fn(async ({hash:h}:{hash:Hash}) => {
      if (hash === h) return {transactionHash:hash,status:"success"};
      throw new TransactionReceiptNotFoundError({hash:h});
    });
    const copy = JSON.parse(JSON.stringify(j));
    const result = await minedEnvelope(copy,{getTransactionReceipt} as unknown as Parameters<typeof minedEnvelope>[1]);
    expect(result?.transactionHash).toBe(hash);
    expect(() => journalEnvelope({...j,evmTx:keccak256(first)},second,save)).toThrow("mismatch");
  });
});
