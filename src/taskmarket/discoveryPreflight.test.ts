import {describe, expect, it} from "vitest";
import {readNetworkInfo, verifyEvaluatorFacets} from "./tempo.js";
import {chainId, diamond, ousd} from "./model.js";

describe("worker startup network discovery", () => {
  it.each([32n,33n])("pins both evaluator methods to their chain at revision %s", revision => {
    const main = "0xA9B325C4BAA21ea9E3f07Ba8F8CB794A99485E59";
    const test = "0x23d91993e55C66e566b47852AdBDA8088c1AAEEA";
    expect(() => verifyEvaluatorFacets(4217,revision,[main,main])).not.toThrow();
    expect(() => verifyEvaluatorFacets(42431,revision,[test,test])).not.toThrow();
    expect(() => verifyEvaluatorFacets(4217,revision,[main,test])).toThrow("contracts");
    expect(() => verifyEvaluatorFacets(4217,revision,[test,main])).toThrow("contracts");
    expect(() => verifyEvaluatorFacets(42431,revision,[main,main])).toThrow("contracts");
    expect(() => verifyEvaluatorFacets(4217,revision,[main])).toThrow("contracts");
    expect(() => verifyEvaluatorFacets(1,revision,[main,main])).toThrow("contracts");
  });
  it("still accepts revision 31 and stops on unreviewed upgrades", () => {
    const main = "0xA9B325C4BAA21ea9E3f07Ba8F8CB794A99485E59";
    expect(() => verifyEvaluatorFacets(4217,31n,[main,main])).not.toThrow();
    expect(() => verifyEvaluatorFacets(4217,34n,[main,main])).toThrow("revision 34");
  });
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
