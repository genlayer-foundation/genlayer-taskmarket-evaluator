import {deflateSync, inflateSync} from "node:zlib";
import {createHash} from "node:crypto";
import {describe, expect, it, vi} from "vitest";
import {concatHex, decodeAbiParameters, encodeAbiParameters, getContractAddress, numberToHex, size,
  toRlp, toHex, hexToBytes, keccak256, sha256, zeroHash, type Hash, type PublicClient} from "viem";
import {generatePrivateKey, privateKeyToAccount} from "viem/accounts";
import {inputParts, stageJuryInputs, stagedDescriptor} from "./juryInputs.js";
import {abi} from "genlayer-js";
import {canReplaceJury, checkedOriginalProgram, deploymentInputs, finalizedTimeout} from "./bradbury.js";
import type {Judgment} from "./model.js";

const program = (args:string[]) => toRlp(["0x616263",toHex(abi.calldata.encode({args})),"0x00"]);

// Model a previous runtime that produced a different valid zlib stream, including its
// actual deterministic chunk addresses. Do not rely on the current compressor.
function originalChunks(expected:string[], compressed:Buffer) {
  const runtime = new Map<Hash,Hash>();
  const constant = (data:Hash) => concatHex(["0x61",numberToHex(size(data),{size:2}),"0x80600c6000396000f3",data]);
  const parts:Hash[] = [];
  for (let i=0;i<compressed.length;i+=16384) {
    const code = constant(encodeAbiParameters([{type:"bytes"}],[toHex(compressed.subarray(i,i+16384))]));
    const address = getContractAddress({from:"0x4e59b44847b379578588920cA78FbF26c0B4956C",opcode:"CREATE2",salt:zeroHash,bytecode:constant(code)});
    parts.push(address);
    runtime.set(address,code);
  }
  const digest = sha256(Buffer.from(JSON.stringify(expected))).slice(2);
  const args = ["","","","bradbury-inputs/v1:"+JSON.stringify({sha256:digest,parts})];
  return {args,calldata:program(args),read:vi.fn(async (address:Hash)=>runtime.get(address)),parts};
}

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
  it("reuses exact original source bytes and encoded inputs without extra reads on a match", async () => {
    const expected=["brief","proof ".repeat(2000),"rubric","{}"];
    const read=vi.fn();
    for(const args of [expected,deploymentInputs(expected),stagedDescriptor(expected)]) {
      const encoded=toHex(abi.calldata.encode({args}));
      const payload=toRlp(["0x616263",encoded,"0x00"]);
      await expect(checkedOriginalProgram(payload,expected,read)).resolves.toEqual({code:hexToBytes("0x616263"),args,calldata:payload});
      await expect(checkedOriginalProgram(payload,["different",...expected.slice(1)],read)).rejects.toThrow("committed case");
      await expect(checkedOriginalProgram(toRlp(["0x616263",encoded,"0x01"]),expected,read)).rejects.toThrow("non-leader-only");
    }
    expect(read).not.toHaveBeenCalled();
  });
  it("verifies the original chunks across zlib versions and returns the original calldata unchanged", async () => {
    const expected=["brief","proof 🌿".repeat(2400),"rubric","{}"];
    const {args,calldata,read,parts}=originalChunks(expected,deflateSync(JSON.stringify(expected),{level:0}));
    expect(args).not.toEqual(stagedDescriptor(expected));
    await expect(checkedOriginalProgram(calldata,expected,read)).resolves.toEqual({code:hexToBytes("0x616263"),args,calldata});
    expect(read).toHaveBeenCalledTimes(2);
    await expect(checkedOriginalProgram(calldata,expected,async()=>undefined)).rejects.toThrow("Waiting");
    await expect(checkedOriginalProgram(calldata,expected,async()=>{throw new Error("RPC offline")})).rejects.toThrow("RPC offline");
    await expect(checkedOriginalProgram(calldata,expected,async()=>"0x00")).rejects.toThrow("committed case");
    // Keep the correct bytes but substitute an invalid runtime prefix.
    const first = (await read(parts[0]))!;
    await expect(checkedOriginalProgram(calldata,expected,async()=>`0x00${first.slice(4)}`)).rejects.toThrow("committed case");
    read.mockClear();
    const tooMany = args[3].replace(JSON.stringify(parts),JSON.stringify(Array(50).fill(parts[0])));
    for (const changed of [["extra",...args.slice(1)],args.map(s=>s.replace('"parts":','"more":1,"parts":')),
      ["","","",tooMany],["","","","bradbury-inputs/v1:{"],["","","",args[3].replace(parts[0],"0x1234")]]) {
      await expect(checkedOriginalProgram(program(changed),expected,read)).rejects.toThrow("committed case");
    }
    expect(read).not.toHaveBeenCalled();
  });
  it("rejects forged commitments, truncated, oversized or trailing compressed bytes, and substituted chunks", async () => {
    const expected=["brief","proof","rubric","{}"];
    const packed=deflateSync(JSON.stringify(expected),{level:0});
    const original=originalChunks(expected,packed);
    for (const invalid of [deflateSync(JSON.stringify(["brief","other","rubric","{}"])),packed.subarray(0,-1),
      deflateSync("x".repeat(1000000)),Buffer.concat([packed,Buffer.from([1])])]) {
      const {calldata,read,parts}=originalChunks(expected,invalid);
      await expect(checkedOriginalProgram(calldata,expected,read)).rejects.toThrow("committed case");
      await expect(checkedOriginalProgram(original.calldata,expected,()=>read(parts[0]))).rejects.toThrow("committed case");
    }
  });
  it("validates legacy inline compression by its exact contents and retains the original stream", async () => {
    const expected=["brief","a repeated passage".repeat(900),"rubric","{}"];
    const pack=(value:string)=>"deflate-v1:"+deflateSync(value,{level:1}).toString("base64");
    const args=[expected[0],pack(expected[1]),...expected.slice(2)];
    expect(args).not.toEqual(deploymentInputs(expected));
    await expect(checkedOriginalProgram(program(args),expected,vi.fn())).resolves.toMatchObject({args});
    for (const changed of [[args[0],pack(expected[1]+"!"),...args.slice(2)],["other",...args.slice(1)],
      [args[0],args[1]+" ",...args.slice(2)],[...args.slice(0,3),"changed"]]) {
      await expect(checkedOriginalProgram(program(changed),expected,vi.fn())).rejects.toThrow("committed case");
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
