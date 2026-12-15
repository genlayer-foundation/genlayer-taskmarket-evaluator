import {describe, expect, it} from "vitest";
import {readNetworkInfo, verifyEvaluatorFacets, watchEvaluatorDeployment} from "./tempo.js";
import {chainId, diamond, ousd} from "./model.js";

describe("worker startup network discovery", () => {
  const oldMain = "0xA9B325C4BAA21ea9E3f07Ba8F8CB794A99485E59";
  const oldTest = "0x23d91993e55C66e566b47852AdBDA8088c1AAEEA";
  const newMain = "0x8b341ad9ee9c006Bf85Ad2A66046Ff809783bFf5";
  const newTest = "0x3763ae8E6f64EF7d0eD1e181C0EBBf911eaA0B4a";
  const main35 = "0x78cB9c3a969edFA7b461b073786dAd9c76381EAD";
  const test35 = "0xf2415b849A379f42e20CE43d66f5Fc2d67d22114";
  it.each([[32n,oldMain,oldTest],[33n,oldMain,oldTest],[34n,newMain,newTest],[35n,main35,test35]] as const)(
    "pins both evaluator methods to their chain at revision %s", (revision,main,test) => {
    expect(() => verifyEvaluatorFacets(4217,revision,[main,main])).not.toThrow();
    expect(() => verifyEvaluatorFacets(42431,revision,[test,test])).not.toThrow();
    expect(() => verifyEvaluatorFacets(4217,revision,[main,test])).toThrow("contracts");
    expect(() => verifyEvaluatorFacets(4217,revision,[test,main])).toThrow("contracts");
    expect(() => verifyEvaluatorFacets(42431,revision,[main,main])).toThrow("contracts");
    expect(() => verifyEvaluatorFacets(4217,revision,[main])).toThrow("contracts");
    expect(() => verifyEvaluatorFacets(1,revision,[main,main])).toThrow("contracts");
  });
  it("rejects evaluator addresses from a different revision of the same chain", () => {
    expect(() => verifyEvaluatorFacets(4217,35n,[newMain,newMain])).toThrow("contracts");
    expect(() => verifyEvaluatorFacets(42431,35n,[test35,newTest])).toThrow("contracts");
    expect(() => verifyEvaluatorFacets(4217,34n,[main35,main35])).toThrow("contracts");
    expect(() => verifyEvaluatorFacets(4217,34n,[oldMain,oldMain])).toThrow("contracts");
    expect(() => verifyEvaluatorFacets(42431,34n,[newTest,oldTest])).toThrow("contracts");
    expect(() => verifyEvaluatorFacets(4217,33n,[newMain,newMain])).toThrow("contracts");
    expect(() => verifyEvaluatorFacets(42431,32n,[oldTest,newTest])).toThrow("contracts");
  });
  it("still accepts revision 31 and stops on unreviewed upgrades", () => {
    expect(() => verifyEvaluatorFacets(4217,31n,[oldMain,oldMain])).not.toThrow();
    expect(() => verifyEvaluatorFacets(4217,36n,[main35,main35])).toThrow("revision 36");
  });
  it("reports an incompatible live upgrade despite a healthy scan and recovers only on verified pins", async () => {
    const reports: string[] = [];
    const pin = chainId === 4217 ? main35 : test35;
    const old = chainId === 4217 ? newMain : newTest;
    let revision = 35n, failRead = false;
    let finalize: typeof pin | typeof old = pin;
    const check = watchEvaluatorDeployment(state => reports.push(state), async () => {
      if (failRead) throw new Error("RPC timeout");
      return {network:chainId,revision,facets:[pin,finalize]};
    });
    await check();
    expect(reports).toEqual([]);
    revision = 36n;
    await check();
    await check();
    failRead = true;
    await expect(check()).rejects.toThrow("RPC timeout");
    failRead = false;
    revision = 35n;
    finalize = old;
    await check();
    expect(reports).toEqual(["waiting-for-taskmarket"]);
    finalize = pin;
    await check();
    await check();
    expect(reports).toEqual(["waiting-for-taskmarket","ready"]);
    finalize = old;
    await check();
    expect(reports.at(-1)).toBe("waiting-for-taskmarket");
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
