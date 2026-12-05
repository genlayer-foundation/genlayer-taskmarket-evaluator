import {describe, expect, it} from "vitest";
import {readNetworkInfo} from "./tempo.js";
import {chainId, diamond, ousd} from "./model.js";

describe("worker startup network discovery", () => {
  it("allows retry only for unavailable discovery and preserves the selected network", async () => {
    const record = {chainId, contractAddress:diamond, tokenAddress:ousd, tokenSymbol:"OUSD", paymentMethod:"mpp-tempo"};
    expect(await readNetworkInfo(async () => Response.json({result:{data:{chains:[record]}}})))
      .toEqual({...record,contractAddress:diamond.toLowerCase()});
    expect(await readNetworkInfo(async () => Response.json({result:{data:{chains:[]}}}))).toBeUndefined();
    expect(await readNetworkInfo(async () => { throw new Error("timeout"); })).toBeNull();
    expect(await readNetworkInfo(async () => new Response(null,{status:502}))).toBeNull();
    await expect(readNetworkInfo(async () => new Response(null,{status:403}))).rejects.toThrow();
    await expect(readNetworkInfo(async () => Response.json({unexpected:true}))).rejects.toThrow();
  });
});
