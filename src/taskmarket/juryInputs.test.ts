import {inflateSync} from "node:zlib";
import {createHash} from "node:crypto";
import {describe, expect, it, vi} from "vitest";
import {decodeAbiParameters, toRlp, toHex, hexToBytes, keccak256, sha256, zeroHash, type PublicClient} from "viem";
import {generatePrivateKey, privateKeyToAccount} from "viem/accounts";
import {inputParts, stageJuryInputs, stagedDescriptor} from "./juryInputs.js";
import {abi} from "genlayer-js";
import {canReplaceJury, checkedOriginalProgram, deploymentInputs, finalizedTimeout} from "./bradbury.js";
import type {Judgment} from "./model.js";

describe("jury recovery", () => {
  it("reconstructs the four original arguments from immutable chunks for a full-size text submission", () => {
    const input=Array.from({length:760},(_,i)=>createHash("sha256").update(String(i)).digest("hex")).join("");
    const args=["brief","🙂"+input,"rubric","{}"];
    const {parts,digest}=inputParts(args);
    expect(parts.length).toBeGreaterThan(1);
    const bytes=parts.map(part=>{
      const init=hexToBytes(part.data).slice(32), runtime=init.slice(12);
      expect(keccak256(runtime)).toBe(part.runtimeHash);
      expect(new DataView(init.buffer,init.byteOffset).getUint16(1)).toBe(runtime.length);
      expect(new DataView(runtime.buffer,runtime.byteOffset).getUint16(1)).toBe(runtime.length-12);
      const [data]=decodeAbiParameters([{type:"bytes"}],("0x"+Buffer.from(runtime.slice(12)).toString("hex")) as `0x${string}`);
      return hexToBytes(data);
    });
    const raw=inflateSync(Buffer.concat(bytes));
    expect(sha256(raw)).toBe(digest);
    expect(JSON.parse(raw.toString())).toEqual(args);
    expect(stagedDescriptor(args)[3]).toContain(parts[0].address);
  });
  it("does not sign when the immutable storage factory cannot be verified", async () => {
    const account=privateKeyToAccount(generatePrivateKey()), rpc={getCode:vi.fn(async()=>"0x00")};
    const save=vi.fn();
    await expect(stageJuryInputs(["a","b","c","{}"],{milestone:"work"},save,Date.now()+10000,account,rpc as unknown as PublicClient)).rejects.toThrow("factory");
    expect(save).not.toHaveBeenCalled();
  });
  it("reuses exact original source bytes and encoded inputs, including legacy compressed submissions", () => {
    const expected=["brief","proof ".repeat(2000),"rubric","{}"];
    for(const args of [expected,deploymentInputs(expected),stagedDescriptor(expected)]) {
      const encoded=toHex(abi.calldata.encode({args}));
      const payload=toRlp(["0x616263",encoded,"0x00"]);
      expect(checkedOriginalProgram(payload,expected)).toEqual({code:hexToBytes("0x616263"),args,calldata:payload});
      expect(()=>checkedOriginalProgram(payload,["different",...expected.slice(1)])).toThrow("committed case");
      expect(()=>checkedOriginalProgram(toRlp(["0x616263",encoded,"0x01"]),expected)).toThrow("non-leader-only");
    }
  });
  it("permits one replacement only for a finalized nondecision during the market window", () => {
    const j:Judgment={milestone:"work",bradburyPhase:3,tx:zeroHash,evmTx:zeroHash};
    const future=Date.now()+60000;
    for(const outcome of ["undetermined","leader-timeout","validators-timeout"]) expect(canReplaceJury(j,outcome,future)).toBe(true);
    for(const outcome of ["accepted","unknown",undefined]) expect(canReplaceJury(j,outcome,future)).toBe(false);
    expect(canReplaceJury(j,"accepted",future,"FINISHED_WITH_RETURN")).toBe(false);
    expect(canReplaceJury(j,"accepted",future,"NOT_VOTED")).toBe(false);
    expect(canReplaceJury(j,"accepted",future,"FINISHED_WITH_ERROR")).toBe(true);
    expect(canReplaceJury({...j,contract:"0x1111111111111111111111111111111111111111"},"accepted",future,"FINISHED_WITH_ERROR")).toBe(false);
    expect(canReplaceJury(j,"undetermined",Date.now()-1)).toBe(false);
    expect(canReplaceJury({...j,replaces:{tx:zeroHash,evmTx:zeroHash,rotations:5}},"undetermined",future)).toBe(false);
  });
  it("recovers a finalized timeout without a proposal only from a closed consensus decision", () => {
    const decision = {exists:true,decisionId:1n,appealDeadline:5000n,status:12,result:0,resultHash:zeroHash};
    const lifecycle = {storedStatus:7,decisionActive:false,latestDecision:decision};
    expect(finalizedTimeout(lifecycle,5000n)).toBe("leader-timeout");
    expect(finalizedTimeout({...lifecycle,latestDecision:{...decision,status:11}},5001n)).toBe("validators-timeout");
    for (const change of [{exists:false},{decisionId:0n},{appealDeadline:0n},{status:5},{result:1},{resultHash:keccak256("0x01")}])
      expect(finalizedTimeout({...lifecycle,latestDecision:{...decision,...change}},5001n)).toBeUndefined();
    expect(finalizedTimeout({...lifecycle,storedStatus:12},5001n)).toBeUndefined();
    expect(finalizedTimeout({...lifecycle,decisionActive:true},5001n)).toBeUndefined();
    expect(finalizedTimeout(lifecycle,4999n)).toBeUndefined();
  });
});
