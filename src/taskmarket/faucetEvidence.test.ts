import {describe, expect, it} from "vitest";
import {createHash} from "node:crypto";
import {previewPosting} from "./eligibilityPreview.js";
import {archiveDigest,publicReportAddress} from "./faucetArchive.js";
import {postedTerms} from "./postedTerms.js";
import {Journal} from "./store.js";
import {digest} from "./model.js";
import {pinJuryPolicy} from "./bradbury.js";

const plain = "Find 5 currently working testnet faucets for Sepolia, Base Sepolia, and Arbitrum Sepolia";
const source = "https://monitor.example.org/status.json";
const brief = plain+"\n\nFaucet evidence: observed-24h/v1 "+source;
const settings = {mode:"bounty",publicEvidence:true,workerStake:false,evaluatorStake:false,hasFees:false,transformingHook:false,selfAssigned:false};
const terms = (description:string) => postedTerms({mode:"bounty",description,reward:1000000n,feeBps:0});

describe("delivery-time faucet evidence", () => {
  it("uses the same rules in preview and enrollment, with pinned older jobs left intact", async () => {
    const db = new Journal(":memory:");
    try {
      expect(previewPosting(settings,plain,"1")).toEqual({eligible:false,code:"faucet"});
      expect(()=>db.track(digest("fresh"),terms(plain))).toThrow(/dated evidence/);
      expect(previewPosting(settings,brief+"\nWeb evidence: none","1")).toEqual({eligible:false,code:"faucet"});
      expect(previewPosting(settings,brief,"1")).toMatchObject({eligible:true,faucetReport:source});
      const id=digest("eligible");
      db.track(id,terms(brief));
      const job=db.get(id)!;
      await pinJuryPolicy(job,()=>db.save(job),async()=>5n);
      expect(job.juryPolicy).toBe("faucet-ranking/v1");
      const old={...job,agreement:terms(plain),faucetReportUrl:undefined,juryPolicy:"document-ranking/v1" as const};
      db.save(old);
      db.track(id,old.agreement);
      expect(db.get(id)?.juryPolicy).toBe("document-ranking/v1");
      expect(db.get(id)?.faucetReportUrl).toBeUndefined();
    } finally {db.close();}
  });
  it.each(["https://127.0.0.1/x","https://u:p@some.org/x","https://site.org:444/x","https://site.org/x#f","http://site.org/x"])("rejects unsafe report %s",url=>{
    expect(previewPosting(settings,brief.replace(source,url),"1")).toEqual({eligible:false,code:"faucet"});
  });
  it.each(["List five working Sepolia ETH faucets.", "Find faucets that still dispense ETH."])(
    "recognizes delivery-time checks in an ordinary brief: %s", description => {
      expect(previewPosting(settings,description,"1")).toEqual({eligible:false,code:"faucet"});
    },
  );
  it("leaves ordinary faucet documentation eligible",()=>{
    expect(previewPosting(settings,"Write a guide to how testnet faucets work.","1").eligible).toBe(true);
  });
  it("pins historical rows across order, duplicates and later additions",()=>{
    const checkedAt="2026-12-11T10:00:00Z", url="https://faucet.example.org/";
    const row={url,checkedAt,dispensing:true};
    const hash=(observations:unknown[])=>archiveDigest(JSON.stringify({version:"faucet-status/v1",observations}),checkedAt);
    const expected=createHash("sha256").update(JSON.stringify([[url,Date.parse(checkedAt),true]])).digest("hex");
    expect(hash([row,row,{...row,checkedAt:"2026-12-11T10:00:01Z",dispensing:false}])).toBe(expected);
    expect(()=>hash([row,{...row,dispensing:false}])).toThrow();
    expect(()=>hash([{...row,checkedAt:"2026-02-31T10:00:00Z"}])).toThrow();
    for (const invalid of ["https://faucet.example.org/#", "https://127.0.0.1/x", "https://faucet.example.org/ü"]) {
      expect(()=>hash([{...row,url:invalid}])).toThrow();
    }
    const later = {...row,checkedAt:"2026-12-11T10:00:01Z"};
    expect(hash([row,later,{...later,dispensing:false}])).toBe(expected);
  });
  it("uses only publicly routable IPv4 addresses for the evaluator's preflight",()=>{
    for(const ip of ["10.0.0.1","169.254.169.254","127.0.0.1","192.0.2.1","100.64.0.1","224.10.1.1","::1"])
      expect(publicReportAddress(ip)).toBe(false);
    expect(publicReportAddress("1.1.1.1")).toBe(true);
  });
});
