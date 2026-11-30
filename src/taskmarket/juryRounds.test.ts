import { describe, expect, it, vi } from "vitest";
import type { Address, Hash, PublicClient } from "viem";
import { appealQuote, decisionHistory, juryRounds, publicRound } from "./juryRounds.js";

const tx = ("0x"+"1".repeat(64)) as Hash;
const address = ("0x"+"1".repeat(40)) as Address;
const first = {round:0n, votesCommitted:1n,votesRevealed:0n,result:0,roundValidators:[address],validatorVotes:[0]};

describe("public Bradbury jury records", () => {
  it("preserves the round and the unrevealed vote, rejecting a misaligned roster", () => {
    expect(publicRound(first,0)).toEqual({index:0,committed:1,revealed:0,result:0,jurors:[{address,vote:0}]});
    expect(()=>publicRound({...first,validatorVotes:[]},0)).toThrow();
  });
  it("reads initial and appeal rounds at one block and never publishes hashes or private payloads", async () => {
    const readContract = vi.fn(async (_args: {functionName:string;blockNumber:bigint}) => [
      {id:tx,privateLog:"private"}, [{...first,votesRevealed:1n,validatorVotes:[1]},
        {...first,round:1n,votesRevealed:1n,validatorVotes:[4]}]]);
    const rounds = await juryRounds({readContract} as unknown as PublicClient,tx,91n);
    expect(rounds.map(r=>[r.index,r.jurors[0].vote])).toEqual([[0,1],[1,4]]);
    expect(JSON.stringify(rounds)).not.toContain("private");
    expect(readContract).toHaveBeenCalledTimes(1);
    expect(readContract.mock.calls[0][0]).toMatchObject({blockNumber:91n,functionName:"getTransactionAllData"});
  });
  it("does not amplify a transport quota error into extra RPC calls",async () => {
    const readContract=vi.fn().mockRejectedValue(new Error("Rate Limit Exceeded"));
    await expect(juryRounds({readContract} as unknown as PublicClient,tx,91n)).rejects.toThrow("Rate Limit");
    expect(readContract).toHaveBeenCalledTimes(1);
  });
  it("binds both charge components to the same decision and expiry",async () => {
    const client = {readContract:vi.fn(async()=>[2n,1610n,2000000000000016638n,80n])} as unknown as PublicClient;
    await expect(appealQuote(client,tx,2n,80n,20n)).resolves.toEqual({bond:"1610",funding:"2000000000000016638"});
    await expect(appealQuote(client,tx,1n,80n,20n)).resolves.toBeUndefined();
    await expect(appealQuote(client,tx,2n,70n,20n)).resolves.toBeUndefined();
  });
  it("retains all seats when the RPC requires the paged roster",async () => {
    const readContract = vi.fn(async ({functionName,args}: {functionName:string;args:Array<string|bigint>}) => {
      switch (functionName) {
        case "getTransactionAllData": throw Error("RPC response too large");
        case "getRoundNumber": return 0n;
        case "getRoundData": throw Error("RPC response too large");
        case "getRoundValidatorsPage": return [Array(args[2]===0n ? 64 : 1).fill(address),65n];
        case "getValidatorVotes": return Array(65).fill(1);
        case "getVotesCommitted": case "getVotesRevealed": return 65n;
        case "getResult": return 1;
        default: throw Error("Unexpected call");
      }
    });
    const [round] = await juryRounds({readContract} as unknown as PublicClient,tx,91n);
    expect(round.jurors).toHaveLength(65);
    expect(round.revealed).toBe(65);
  });
  it("keeps the reason for each observed decision through appeal, restart and finality",() => {
    const initial = {status:"Accepted",decision:"1",deadline:99,result:{verdict:"approve",reasoning:"Original ruling"}};
    const history = decisionHistory([],initial);
    expect(decisionHistory(history,{status:"Appeal revealing"})).toEqual([initial]);
    const second = {...initial,decision:"2",deadline:160,result:{verdict:"reject",reasoning:"Revised ruling"}};
    const saved = JSON.parse(JSON.stringify(decisionHistory(history,second)));
    expect(decisionHistory(saved,{status:"Finalized",decision:"2",deadline:160})).toEqual([initial,{...second,status:"Finalized"}]);
  });
});
