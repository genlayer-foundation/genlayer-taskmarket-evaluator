import { afterEach, describe, expect, it, vi } from "vitest";
import { keccak256, sha256, stringToBytes, parseAbi, encodeEventTopics, encodeAbiParameters } from "viem";
import { collectBounty, collectEvidence, indexedSettlement } from "./evidence.js";
import sharp from "sharp";
import { discover } from "./inbox.js";
import { example, fixtureAddress } from "./demo.js";
import { verifiedPosting } from "./tempo.js";
import { api, chainId, claimMode, diamond, digest, bountyEntryIssues, Review, type Job } from "./model.js";
import type { Journal } from "./store.js";
import { taskDescription } from "./description.js";

afterEach(() => vi.unstubAllGlobals());
const agreement = example(false),
  id = digest("task"),
  worker = fixtureAddress("1"),
  requester = fixtureAddress("2"),
  evaluator = fixtureAddress("3");
const subId = "0366d3ac-1a39-4933-aac5-c639b24c6e72",
  artifact = "697ff257-2467-4a93-b3e3-7e7225f8abe1";
const task = {
  id,
  chainId,
  mode: "claim",
  description: JSON.stringify(agreement),
  requester,
  taskVisibility: "public",
  submissionVisibility: "public",
  evaluatorDeadline: null,
  appealDeadline: null,
  claimedBy: worker,
  evaluator,
  status: "review",
  projectId: null,
  hooks: [],
  platformFeeBps: 0,
};
it("uses the expiry index only to look for a cleared bounty with no award",async()=>{
  const expired={...task,mode:"bounty",status:"expired",evaluator:null,awards:[],escrow:{booked:"0"}};
  for (const fields of [{chainId:0},{id:digest("other")},{mode:"claim"},{evaluator},{awards:[{}]},{escrow:{booked:"1"}},{}]) {
    vi.stubGlobal("fetch",async()=>Response.json({...expired,...fields}));
    expect(await indexedSettlement(id)).toBe(Object.keys(fields).length ? undefined : "expired");
  }
  const settlementTxHash=digest("payout");
  vi.stubGlobal("fetch",async()=>Response.json({...task,status:"completed",awards:[{settlementTxHash}]}));
  expect(await indexedSettlement(id)).toBe(settlementTxHash);
});

function publicData(tamper: "none" | "manifest" | "file" | "terms" | "index" | "offline" | "sha" | "keccak", description = task.description, mode = "claim",
  policy?: keyof typeof bountyEntryIssues, generic?: {name:string; bytes?:Uint8Array}) {
  const contents = "A public guide.";
  const file = generic?.bytes ?? (policy === "encoding" ? Uint8Array.of(255) : stringToBytes(contents));
  const item = {
    fileName: generic?.name ?? "guide.md",
    mimeType: generic ? "application/octet-stream; charset=utf-8" : policy === "media" ? "image/png" : "text/markdown",
    sizeBytes: policy === "size" ? 48*1024+1 : file.length,
    sha256Hash: tamper === "sha" ? digest("wrong sha") : sha256(file),
    keccak256Hash: tamper === "keccak" ? digest("wrong keccak") : keccak256(file),
    displayOrder: 0,
  };
  const manifest = JSON.stringify({ version: "taskmarket-artifacts-v1", artifacts: [item] });
  const source = { worker, requester, evaluator, deliverable: digest(manifest) };
  const submitTx = digest("submit");
  const previewUrl = "https://taskmarket." + "a".repeat(32) + ".r2.cloudflarestorage.com/guide";
  const path = "/api/tasks/" + id;
  const responses: Record<string, string | Uint8Array<ArrayBuffer>> = {
    [path]: JSON.stringify({ ...task, mode, description: tamper === "terms" ? "different agreement" : description }),
    [path + "/submissions"]: JSON.stringify([
      {
        id: subId,
        taskId: id,
        workerAddress: worker,
        rejectedAt: null,
        submitTxHash: submitTx,
        deliverableHash: source.deliverable,
        artifacts: tamper === "index" ? [] : [{ id: artifact, displayOrder: 0, keccak256Hash: item.keccak256Hash }],
      },
    ]),
    [path + "/submissions/" + subId + "/manifest"]: manifest + (tamper === "manifest" ? " " : ""),
    [path + "/artifacts/" + artifact + "/preview"]: JSON.stringify({ previewUrl }),
    "/guide": tamper === "file" ? "B public guide." : Uint8Array.from(file),
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: URL) => new Response(responses[url.pathname], {status: tamper === "offline" && url.pathname === "/guide" ? 503 : 200})),
  );
  return { source, submitTx, contents };
}
function bundle(version: 1 | 2, kind: "size" | "media" | "text", mode: "claim" | "bounty" = "bounty", truncate = false) {
  const job = {id,agreement:{...agreement,mode}} as Job;
  const small = publicData("none",taskDescription(job.agreement),mode);
  const original = fetch;
  const files = Array.from({length:18},(_,i) => ({
    ...(version === 2 && {kind:"file",role:"attachment",mediaKind:"text"}),
    displayOrder:i, fileName:"part-" + i + ".md", mimeType:kind === "media" && i === 17 ? "application/zip" : "text/markdown",
    sizeBytes:kind === "size" ? 3000 : 10, keccak256Hash:digest("part" + i), sha256Hash:digest("sha" + i)
  }));
  const manifest = JSON.stringify({version:"taskmarket-artifacts-v" + version,artifacts:files});
  const index = files.map((item,i)=>({...item,id:artifact.slice(0,-2) + String(i).padStart(2,"0")}));
  if (truncate) index.pop();
  const large = {id:"13e720cb-ca65-492f-aa31-15548bcdba0c",taskId:id,workerAddress:worker,
    rejectedAt:null, submitTxHash:digest("large bundle"),deliverableHash:digest(manifest),artifacts:index};
  vi.stubGlobal("fetch",vi.fn(async (url:URL) => {
    if (url.pathname.endsWith("/submissions")) {
      const others = mode === "bounty" ? await (await original(url)).json() : [];
      return Response.json([large,...others]);
    }
    if (url.pathname.endsWith(large.id + "/manifest")) return new Response(manifest);
    return original(url);
  }));
  const verify = vi.fn(async(tx:string) => tx === large.submitTxHash ? 33n : 34n);
  return {large,small,verify,collect:()=>collectBounty(job,requester,evaluator,2n,verify,async()=>false),
    claim:()=>collectEvidence(job,{...small.source,deliverable:large.deliverableHash},verify)};
}
function capturedLink(change: "none" | "small" | "linkOnly" | "fileOnly" | "link" | "capture" |
  "missing" | "duplicate" | "hash" | "size" | "manifest" | "version" | "noHash" = "none", mode = "bounty") {
  const job = {id,agreement: {...agreement,mode}} as Job;
  const description = taskDescription(job.agreement);
  const {source,submitTx} = publicData("none",description,mode);
  const original = fetch;
  const contents = stringToBytes("A public guide.");
  const file = {kind:"file", role:"attachment", displayOrder:0, mimeType:"text/plain", mediaKind:"text",
    fileName:"guide.txt", sizeBytes:contents.length, sha256Hash:sha256(contents).slice(2), keccak256Hash:keccak256(contents)};
  const capture = {...file, displayOrder:1, mimeType:"image/png", mediaKind:"image", fileName:"capture.png",
    sizeBytes:change === "small" ? 500 : 157847, sha256Hash:digest("png").slice(2), keccak256Hash:digest("capture")};
  const details = {url:"https://example.org/source",host:"example.org",captures:change === "linkOnly" ? [] : [capture.sha256Hash]};
  const link = {kind:"web_link", role:"attachment", displayOrder:2, details};
  const captureId = "8d04ab92-d7ee-4449-8c99-0c96114c38a1";
  const linkId = "cdf52bd9-ebd4-43dc-96d2-59e638ba70bc";
  const artifacts = change === "fileOnly" ? [file] : change === "linkOnly" ? [file,link] : [file,capture,link];
  const manifest = JSON.stringify({version:change === "version" ? "taskmarket-artifacts-v3" : "taskmarket-artifacts-v2",artifacts});
  source.deliverable = digest(manifest);
  const index = [
    {id:artifact,...file},
    ...(change === "fileOnly" || change === "linkOnly" || change === "missing" ? [] : [{
      ...capture, id:change === "duplicate" ? artifact : captureId, captureOf:change === "capture" ? artifact : linkId,
      sizeBytes:change === "size" ? 19 : capture.sizeBytes,
      keccak256Hash:change === "hash" ? digest("other") : change === "noHash" ? undefined : capture.keccak256Hash,
    }]),
    ...(change === "fileOnly" ? [] : [{...link, id:linkId, details:change === "link" ? {...details,url:"https://example.org/other"} : details}]),
  ].reverse();
  vi.stubGlobal("fetch",vi.fn(async (url:URL) => {
    if (url.pathname.endsWith("/submissions")) return Response.json([{id:subId,taskId:id,workerAddress:worker,
      rejectedAt:null,submitTxHash:submitTx,deliverableHash:source.deliverable,artifacts:index}]);
    if (url.pathname.endsWith("/manifest")) return new Response(manifest + (change === "manifest" ? " " : ""));
    return original(url);
  }));
  const verify = vi.fn().mockResolvedValue(34n);
  return {source,submitTx,verify,job,collect:()=>collectBounty(job,requester,evaluator,1n,verify,async()=>false)};
}
function disclosedFile(schema:string, mode:"bounty"|"claim", change = "") {
  const job = {id,agreement:{...agreement,mode}} as Job;
  const {source,submitTx,contents} = publicData("none",taskDescription(job.agreement),mode);
  const original = fetch;
  const model = {provider:"provider",modelId:"small",modelVersion:"unpinned"};
  const disclosure = {schema,models:[schema.endsWith("v2") ? {custom:model} : model],harness:"test"};
  const file = {kind:"file", role:"attachment", displayOrder:0, mimeType:"text/markdown", mediaKind:"text",
    fileName:"guide.md", sizeBytes:contents.length, sha256Hash:sha256(stringToBytes(contents)).slice(2), keccak256Hash:digest(contents)};
  const manifest = JSON.stringify({artifacts:[{...file,...(change === "unknownField" && {unrecognized:true})}],
    disclosure,version:"taskmarket-artifacts-v3"});
  source.deliverable = digest(manifest);
  const row = {...file,id:artifact,taskId:id,submissionId:subId,workerAddress:worker,
    ...(change === "worker" && {workerAddress:requester}), ...(change === "file" && {sizeBytes:2}),
    ...(change === "submission" && {submissionId:artifact}), ...(change === "task" && {taskId:digest("other")})};
  vi.stubGlobal("fetch",vi.fn(async (url:URL) => {
    if (url.pathname.endsWith("/submissions")) return Response.json([{id:subId,taskId:id,workerAddress:worker,
      rejectedAt:null,submitTxHash:submitTx,deliverableHash:source.deliverable,artifacts:[row],
      disclosure:change === "missing" ? null : {...disclosure,...(change === "disclosure" && {harness:"other"})}}]);
    if (url.pathname.endsWith("/manifest")) return new Response(manifest + (change === "manifest" ? " " : ""));
    return original(url);
  }));
  const verify = vi.fn().mockResolvedValue(34n);
  return {manifest,contents,job,submitTx,collect: async () => mode === "claim" ? collectEvidence(job,source,verify) :
    (await collectBounty(job,requester,evaluator,1n,verify,async()=>false))[0]};
}
function pullRequestEntry(change = "none") {
  const url = "https://github.com/owner/project/pull/177";
  const link = change === "other" ? url + "8" : change === "spoof" ? url.replace("github.com", "github.com.example.org")
    : url.replace("owner", "Owner");
  const text = "Proof and credits [here](" + link + ").";
  const bytes = stringToBytes(text);
  const job = {id,agreement:{...agreement,mode:"bounty", milestones:[{...agreement.milestones[0],
    webDomains:[change === "domain" ? "example.org" : "github.com"]}]}} as Job;
  const {source,submitTx} = publicData("none",taskDescription(job.agreement),"bounty",undefined,{name:"proof.md",bytes});
  const original = fetch;
  const file = {kind:"file",role:"attachment",displayOrder:0,fileName:"proof.md",mimeType:"text/markdown",
    mediaKind:"text",sizeBytes:bytes.length,sha256Hash:sha256(bytes).slice(2),keccak256Hash:keccak256(bytes)};
  const details = {host:"github.com",repo:"owner/project",number:change === "number" ? 178 : 177,
    url,headCommit:"a".repeat(40),baseBranch:"research"};
  const pr = {kind:"pull_request",role:"attachment",displayOrder:1,details};
  const manifest = JSON.stringify(change === "v1" ? {version:"taskmarket-artifacts-v1",artifacts:[file]}
    : {version:"taskmarket-artifacts-v2",artifacts:change === "alone" ? [pr] : [file,pr]});
  source.deliverable = digest(manifest);
  const owner = {taskId:id,submissionId:subId,workerAddress:worker};
  const index = [{...pr,...owner,id:"cdf52bd9-ebd4-43dc-96d2-59e638ba70bc",
    workerAddress:change === "worker" ? evaluator : worker,
    details:change === "index" ? {...details,headCommit:"b".repeat(40)} : details},
    ...(change === "alone" ? [] : [{...file,...owner,id:artifact}])];
  vi.stubGlobal("fetch",vi.fn(async (url:URL) => {
    if (url.pathname.endsWith("/submissions")) return Response.json([{id:subId,taskId:id,workerAddress:worker,
      rejectedAt:null,submitTxHash:submitTx,deliverableHash:source.deliverable,artifacts:index}]);
    if (url.pathname.endsWith("/manifest")) return new Response(manifest);
    if (url.pathname === "/guide" && change === "bytes") return new Response(text.replace("177","178"));
    return original(url);
  }));
  const verify = vi.fn().mockResolvedValue(34n);
  return {source,submitTx,verify,manifest,text,collect:()=>collectBounty(job,requester,evaluator,1n,verify,async()=>false)};
}
describe("public evidence", () => {
  it("binds a native v2 PR to the same GitHub link in the verified file without changing jury evidence", async () => {
    const f = pullRequestEntry();
    const [entry] = await f.collect();
    expect(f.verify).toHaveBeenCalledWith(f.submitTx,worker,f.source.deliverable);
    expect(entry.manifest).toBe(f.manifest);
    expect(entry.files).toEqual([{name:"proof.md",text:f.text,keccak256:digest(f.text)}]);
    expect(entry.entryIssue).toBeUndefined();
    expect(vi.mocked(fetch).mock.calls.map(([url]) => new URL(String(url)).hostname)).not.toContain("github.com");
  });
  it.each(["other","spoof","domain","alone"])(
    "keeps the bounty retryable when a PR has no matching permitted citation (%s)", async change => {
      const pending = pullRequestEntry(change).collect();
      await expect(pending).rejects.toThrow("matching permitted citation");
      await expect(pending).rejects.not.toBeInstanceOf(Review);
    });
  it.each([["worker","index differs"],["index","index differs"],["v1","Unsupported pull request"],
    ["bytes","Downloaded artifact differs"],["number","Invalid input"]])(
    "rejects inconsistent PR evidence before it reaches a jury (%s)", async (change,reason) => {
      await expect(pullRequestEntry(change).collect()).rejects.toThrow(reason);
    });
  it.each([["none","size"],["small","media"]] as const)("checks committed v2 captures with %s change against the %s limit", async (change,issue) => {
    const f = capturedLink(change);
    const [entry] = await f.collect();
    expect(f.verify).toHaveBeenCalledWith(f.submitTx,worker,f.source.deliverable);
    expect(entry).toMatchObject({worker, files:[], entryIssue:bountyEntryIssues[issue]});
    expect(digest(entry.manifest)).toBe(f.source.deliverable);
    expect(vi.mocked(fetch).mock.calls).toHaveLength(3);
  });
  it.each(["link","capture","missing","duplicate","hash","noHash","size","manifest","version"] as const)(
    "keeps the bounty on hold for inconsistent or unknown v2 evidence (%s)", async change => {
      await expect(capturedLink(change).collect()).rejects.toThrow();
      expect(vi.mocked(fetch).mock.calls.every(([url]) => new URL(String(url)).origin === new URL(api).origin)).toBe(true);
    });
  it("does not discard a standalone link or extend claim eligibility", async () => {
    const pending = capturedLink("linkOnly").collect();
    await expect(pending).rejects.toThrow("standalone web link");
    await expect(pending).rejects.not.toBeInstanceOf(Review);
    const f = capturedLink("none","claim");
    await expect(collectEvidence(f.job,f.source,f.verify)).rejects.toThrow("Unsupported web link");
  });
  it("requires the Tempo receipt before applying the file limits to a v2 bounty", async () => {
    const f = capturedLink();
    f.verify.mockRejectedValue(new Review("Invalid submission receipt"));
    await expect(f.collect()).rejects.toThrow("Invalid submission receipt");
    expect(vi.mocked(fetch).mock.calls).toHaveLength(2);
  });
  it.each(["claim","bounty"] as const)("verifies disclosed v3 files on a %s without adding model metadata to the jury files", async mode => {
    for (const schema of ["taskmarket-disclosure-v1","taskmarket-disclosure-v2"]) {
      const f=disclosedFile(schema,mode);
      const entry=await f.collect();
      expect(entry.manifest).toBe(f.manifest);
      expect(entry.deliverable).toBe(digest(f.manifest));
      expect(entry.files).toEqual([{name:"guide.md",keccak256:digest(f.contents),text:f.contents}]);
    }
  });
  it("collects mixed v1 and v3 bounty files in verified block order", async () => {
    const f=disclosedFile("taskmarket-disclosure-v2","bounty");
    const original=fetch;
    const oldId="13e720cb-ca65-492f-aa31-15548bcdba0c";
    const oldFile={...JSON.parse(f.manifest).artifacts[0],fileName:"legacy.md"};
    delete oldFile.kind;
    const old=JSON.stringify({version:"taskmarket-artifacts-v1",artifacts:[oldFile]});
    const oldTx=digest("previous entry");
    vi.stubGlobal("fetch",async (url:URL) => {
      if (url.pathname.endsWith("/submissions")) return Response.json([...(await (await original(url)).json()),
        {id:oldId,taskId:id,workerAddress:fixtureAddress("7"),rejectedAt:null,submitTxHash:oldTx,
          deliverableHash:digest(old),artifacts:[{...oldFile,id:oldId}]}]);
      if (url.pathname.endsWith(oldId+"/manifest")) return new Response(old);
      if (url.pathname.endsWith(oldId+"/preview")) return original(new URL(url.href.replace(oldId,artifact)));
      return original(url);
    });
    const all=await collectBounty(f.job,requester,evaluator,2n,async tx=>tx===oldTx?12n:18n,async()=>false);
    expect(all.map(e=>[e.submitTx,e.files[0].name])).toEqual([[oldTx,"legacy.md"],[f.submitTx,"guide.md"]]);
  });
  it.each(["missing","disclosure","manifest","worker","submission","task","file","schema","unknownField"])("stops inconsistent v3 evidence before a preview (%s)", async change => {
    const f=disclosedFile(change==="schema" ? "unknown" : "taskmarket-disclosure-v1","bounty",change);
    await expect(f.collect()).rejects.toThrow();
    expect(vi.mocked(fetch).mock.calls.some(([url])=>String(url).includes("/preview"))).toBe(false);
  });
  it("uses the normal verified file path for file-only v2 bounties", async () => {
    const [entry] = await capturedLink("fileOnly").collect();
    expect(entry.files[0].text).toBe("A public guide.");
    expect(entry.entryIssue).toBeUndefined();
  });
  it("derives posting time only from a matching creation event and its own block", async () => {
    const tx=digest("create"), blockHash=digest("creation block");
    const abi=parseAbi(["event TaskCreated(bytes32 indexed taskId,address indexed requester,uint256 reward,bytes4 indexed mode,uint256 expiryTime,bool stakeRequired,uint16 stakeBps)"]);
    const event={address:diamond,topics:encodeEventTopics({abi,eventName:"TaskCreated",args:{taskId:id,requester,mode:claimMode}}),
      data:encodeAbiParameters([{type:"uint256"},{type:"uint256"},{type:"bool"},{type:"uint16"}],[100n,900n,false,0])};
    const receipt={status:"success",transactionHash:tx,blockHash,logs:[event]};
    const getTransactionReceipt=vi.fn().mockResolvedValue(receipt), getBlock=vi.fn().mockResolvedValue({timestamp:97n});
    const io={getTransactionReceipt,getBlock} as unknown as Parameters<typeof verifiedPosting>[4];
    expect(await verifiedPosting(id,requester,claimMode,tx,io)).toEqual({tx,at:new Date(97000).toISOString()});
    expect(getBlock).toHaveBeenCalledWith({blockHash});
    for (const bad of [{...receipt,status:"reverted"},{...receipt,transactionHash:digest("other")},{...receipt,logs:[]},
      {...receipt,logs:[{...event,address:worker}]}]) {
      getTransactionReceipt.mockResolvedValue(bad);
      expect(await verifiedPosting(id,requester,claimMode,tx,io)).toBeUndefined();
    }
    getTransactionReceipt.mockResolvedValue(receipt);
    expect(await verifiedPosting(id,worker,claimMode,tx,io)).toBeUndefined();
    expect(await verifiedPosting(digest("different task"),requester,claimMode,tx,io)).toBeUndefined();
  });
  it("verifies a bounty entry without a claim and waits for the full onchain count", async () => {
    const bounty = {...agreement, mode:"bounty" as const};
    const f = publicData("none",taskDescription(bounty),"bounty");
    const job = {id,agreement:bounty} as Job;
    const verify = vi.fn().mockResolvedValue(34n), rejected = vi.fn().mockResolvedValue(false);
    await expect(collectBounty(job,requester,evaluator,2n,verify,rejected)).rejects.toThrow("all active");
    const [entry] = await collectBounty(job,requester,evaluator,1n,verify,rejected);
    expect(verify).toHaveBeenCalledWith(f.submitTx,worker,f.source.deliverable);
    expect(entry.files[0].text).toBe(f.contents);
    rejected.mockResolvedValue(true);
    await expect(collectBounty(job,requester,evaluator,1n,verify,rejected)).rejects.toThrow("Ineligible");
  });
  it.each([1,2] as const)("checks all v%i manifest items for existing bounty exclusions before the download limit", async version => {
    for (const reason of ["size","media"] as const) {
      const f = bundle(version,reason);
      const [oversized,valid] = await f.collect();
      expect(f.verify).toHaveBeenCalledWith(f.large.submitTxHash,worker,f.large.deliverableHash);
      expect(oversized).toMatchObject({files:[],entryIssue:bountyEntryIssues[reason]});
      expect(digest(oversized.manifest)).toBe(f.large.deliverableHash);
      expect(valid.files[0].text).toBe(f.small.contents);
    }
    await expect(bundle(version,"size","bounty",true).collect()).rejects.toBeInstanceOf(Review);
    await expect(bundle(version,"text").collect()).rejects.toThrow("at most 12");
  });
  it("keeps the original artifact limit for claims", async () => {
    await expect(bundle(1,"size","claim").claim()).rejects.toThrow("at most 12");
  });
  it.each(["size", "media", "encoding"] as const)("records verified %s failures against the entry", async issue => {
    const bounty = {...agreement, mode:"bounty" as const};
    const job = {id,agreement:bounty} as Job;
    const fixture = publicData("none", taskDescription(bounty), "bounty", issue);
    const verify = vi.fn().mockResolvedValue(34n);
    const [entry] = await collectBounty(job,requester,evaluator,1n,verify,async () => false);
    expect(verify).toHaveBeenCalledWith(fixture.submitTx,worker,fixture.source.deliverable);
    expect(entry).toMatchObject({worker, files:[], submitBlock:"34", entryIssue:bountyEntryIssues[issue]});
    expect(digest(entry.manifest)).toBe(fixture.source.deliverable);
  });
  it.each(["keccak","sha"] as const)("isolates a contradictory %s only on a second identical download for a bounty", async bad => {
    const bounty = {...agreement, mode:"bounty" as const};
    const fixture = publicData(bad, taskDescription(bounty), "bounty");
    const verify = vi.fn().mockResolvedValue(34n);
    const [entry] = await collectBounty({id,agreement:bounty} as Job,requester,evaluator,1n,verify,async()=>false);
    expect(verify).toHaveBeenCalledWith(fixture.submitTx,worker,fixture.source.deliverable);
    expect(entry).toMatchObject({files:[],entryIssue:bountyEntryIssues.checksums,submitTx:fixture.submitTx});
    expect(digest(entry.manifest)).toBe(fixture.source.deliverable);
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/preview?"))).toHaveLength(2);
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/guide"))).toHaveLength(2);
    const claim = publicData(bad);
    await expect(collectEvidence({id,agreement} as Job,claim.source,async()=>34n)).rejects.toThrow("submitted bytes");
  });
  it.each(["offline","changed","short"] as const)("does not exclude a worker on a %s preview", async failure => {
    const bounty = {...agreement, mode:"bounty" as const};
    publicData("keccak", taskDescription(bounty), "bounty");
    const original = fetch;
    let reads = 0;
    vi.stubGlobal("fetch",async (url:URL) => {
      if (url.pathname === "/guide") {
        reads++;
        if (failure === "short") return new Response("short");
        if (reads === 2) return failure === "offline" ? new Response("",{status:503}) : new Response("B public guide.");
      }
      return original(url);
    });
    await expect(collectBounty({id,agreement:bounty} as Job,requester,evaluator,1n,async()=>34n,async()=>false))
      .rejects.toThrow(failure === "offline" ? "503" : "submitted bytes");
    expect(reads).toBe(failure === "short" ? 1 : 2);
  });
  it("preserves integrity holds and retries outages before classifying a bounty entry", async () => {
    const bounty = {...agreement, mode:"bounty" as const};
    const collect = (verify = async () => 1n) => collectBounty({id,agreement:bounty} as Job,
      requester,evaluator,1n,verify,async () => false);
    publicData("none",taskDescription(bounty),"bounty","size");
    await expect(collect(async () => {throw new Review("Invalid submission receipt");})).rejects.toThrow("receipt");
    for (const tamper of ["manifest","index","file"] as const) {
      publicData(tamper,taskDescription(bounty),"bounty",tamper === "file" ? "encoding" : "media");
      await expect(collect()).rejects.toBeInstanceOf(Review);
    }
    publicData("offline",taskDescription(bounty),"bounty","encoding");
    await expect(collect()).rejects.toThrow("503");
    await expect(collect()).rejects.not.toBeInstanceOf(Review);
  });
  it("binds the visible headline, rubric and prices to the enrolled agreement", async () => {
    const description = taskDescription(agreement);
    expect(description.split("\n")[0]).toBe("Explain how a requester selects an evaluator at task creation.");
    expect(description).toContain(agreement.milestones[0].rubric);
    expect(description).toContain("1 test OUSD");
    const { source } = publicData("none", description);
    const collect = () => collectEvidence({ id, agreement } as Job, source, async () => 123n);
    expect((await collect()).briefHash).toBe(digest(description));
    for (const part of [description.split("\n")[0], agreement.milestones[0].rubric, "1 test OUSD"]) {
      publicData("none", description.replace(part, "Edited after posting"));
      await expect(collect()).rejects.toThrow("terms differ");
    }
  });
  it("pins the buyer’s ordinary brief through delivery", async () => {
    const description = "Return a public report using the posted criteria.";
    const {source} = publicData("none",description);
    const job = {id,agreement,postedDescriptionHash:digest(description)} as Job;
    expect((await collectEvidence(job,source,async()=>123n)).description).toBe(description);
    publicData("none",description+" Changed after assignment.");
    await expect(collectEvidence(job,source,async()=>123n)).rejects.toThrow("terms differ");
  });
  it("reads a generic Markdown attachment only after verifying its bytes and text format", async () => {
    const read = (name:string, bytes?:Uint8Array, tamper:"none"|"file"="none") => {
      const {source} = publicData(tamper,task.description,"claim",undefined,{name,bytes});
      return collectEvidence({id,agreement} as Job,source,async()=>23n);
    };
    const verified = await read("briefing.MD");
    expect(verified.files[0].text).toBe("A public guide.");
    expect(verified.publicFiles).toEqual([{name:"briefing.MD",bytes:15,mime:"application/octet-stream; charset=utf-8"}]);
    await expect(read("guide.pdf")).rejects.toThrow("media type");
    const source = await read("arithmetic.py",stringToBytes("print(2 + 2)"));
    expect(source.files[0].text).toBe("print(2 + 2)");
    await expect(read("arithmetic.py",Uint8Array.of(0,255))).rejects.toThrow();
    await expect(read("guide.md",Uint8Array.of(255))).rejects.toThrow("UTF-8");
    await expect(read("guide.md",Uint8Array.of(65,0,66))).rejects.toThrow("media type");
    await expect(read("briefing.md",undefined,"file")).rejects.toThrow("submitted bytes");
  });
  it.each(["analysis.ts","scene.js","Proof.lean","bracket.scad","changes.diff"])("reads %s only for newly enrolled source reviews",async name=>{
    const {source} = publicData("none",task.description,"claim",undefined,{name});
    const old = {id,agreement} as Job;
    const job = {...old,researchPolicy:"public-research/v1" as const};
    expect((await collectEvidence(job,source,async()=>23n)).files[0].name).toBe(name);
    await expect(collectEvidence(old,source,async()=>23n)).rejects.toThrow("media type");
    const binary = publicData("none",task.description,"claim",undefined,{name,bytes:Uint8Array.of(0,1,2)});
    await expect(collectEvidence(job,binary.source,async()=>23n)).rejects.toThrow("media type");
  });
  it("verifies the manifest and original image before deriving a jury preview, independently of the text cap",async()=>{
    const bytes=await sharp({create:{width:256,height:256,channels:3,background:"blue"}}).png({compressionLevel:0}).toBuffer();
    expect(bytes.length).toBeGreaterThan(48*1024);
    const read=(tamper:Parameters<typeof publicData>[0],imagePolicy?:Job["imagePolicy"])=>{
      const {source}=publicData(tamper,task.description,"claim",undefined,{name:"proof.PnG",bytes});
      return collectEvidence({id,agreement,imagePolicy} as Job,source,async()=>23n);
    };
    const entry=await read("none","still-images/v1");
    expect(entry.files[0]).toMatchObject({name:"proof.PnG",text:"",keccak256:keccak256(bytes),image:{source:"png",width:256,height:256}});
    expect(entry.publicFiles?.[0].bytes).toBe(bytes.length);
    await expect(read("none")).rejects.toThrow("text budget");
    await expect(read("manifest","still-images/v1")).rejects.toThrow("Manifest differs");
    for (const tamper of ["sha","keccak","file"] as const)
      await expect(read(tamper,"still-images/v1")).rejects.toThrow("differs from the submitted bytes");
    await expect(read("offline","still-images/v1")).rejects.toThrow("unavailable");
  });
  it("isolates unsupported bounty images while a missing image remains retryable",async()=>{
    const bounty={...agreement,mode:"bounty" as const};
    const job={id,agreement:bounty,imagePolicy:"still-images/v1"} as Job;
    const data=await sharp({create:{width:16,height:16,channels:3,background:"red"}}).webp().toBuffer();
    const read=(name:string,bytes:Uint8Array,tamper:Parameters<typeof publicData>[0]="none")=>{
      publicData(tamper,taskDescription(bounty),"bounty",undefined,{name,bytes});
      return collectBounty(job,requester,evaluator,1n,async()=>23n,async()=>false);
    };
    expect((await read("image.webp",data))[0].files[0].image?.source).toBe("webp");
    expect((await read("image.gif",new Uint8Array(50*1024)))[0].entryIssue).toBe(bountyEntryIssues.media);
    for (const file of ["image.gif","image.jpeg","image.png","image.svg"]) {
      expect((await read(file,data))[0]).toMatchObject({entryIssue:bountyEntryIssues.media,files:[]});
    }
    expect((await read("image.webp",data,"sha"))[0]).toMatchObject({entryIssue:bountyEntryIssues.checksums,files:[]});
    await expect(read("image.webp",data,"offline")).rejects.toThrow("unavailable");
  });
  it("pins published terms, canonical manifest, file bytes and the verified submission", async () => {
    const { source, submitTx, contents } = publicData("none");
    const verify = vi.fn(async () => 123n);
    const e = await collectEvidence({ id, agreement } as Job, source, verify);
    expect(verify).toHaveBeenCalledWith(submitTx);
    expect(e.submitBlock).toBe("123");
    expect(e.files[0].text).toBe(contents);
    expect(digest(e.manifest)).toBe(e.deliverable);
  });
  it.each(["manifest", "file", "terms"] as const)("withholds changed %s", async (tamper) => {
    const { source } = publicData(tamper);
    await expect(collectEvidence({ id, agreement } as Job, source, async () => 123n)).rejects.toThrow();
  });
});
describe("public evaluator inbox", () => {
  it.each([task.description, taskDescription(agreement)])("enrolls only a matching assigned task for an approved buyer", async (description) => {
    const next = "opaque cursor",
      track = vi.fn();
    const db = { get: () => undefined, track } as unknown as Journal;
    const queueItem = {
      role: "evaluator",
      intent: "evaluate_work",
      task: { status: "review" },
      actions: [{ type: "evaluate", taskId: id }],
    };
    const fn = vi.fn(async (url: URL) =>
      Response.json(
        url.pathname === "/api/agents/action-queue"
          ? { items: [{ ...queueItem, task: { chainId: 84532 } }, queueItem], nextCursor: next }
          : { ...task, description },
      ),
    );
    vi.stubGlobal("fetch", fn);
    expect(await discover(db, evaluator, agreement, new Set([requester]), "page1")).toBe(next);
    expect(fn.mock.calls[0][0].origin).toBe(api);
    expect(fn.mock.calls[0][0].searchParams.get("cursor")).toBe("page1");
    expect(track).toHaveBeenCalledExactlyOnceWith(id, agreement);
    track.mockClear();
    await discover(db, evaluator, agreement, new Set([worker]));
    await discover(db, evaluator, { ...agreement, brief: "different agreement" }, new Set([requester]));
    expect(track).not.toHaveBeenCalled();
  });
});
