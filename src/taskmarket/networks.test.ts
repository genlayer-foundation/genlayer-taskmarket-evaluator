import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { keccak256, zeroHash } from "viem";

const fixture = (name: string) => JSON.parse(readFileSync("examples/taskmarket/" + name + ".json", "utf8"));
afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });
describe("Bradbury rulings for Tempo mainnet", () => {
  it("shares verified contract schemas and retries rate limits without accepting a missing method", async () => {
    const {createSchemaVerifier} = await import("./bradbury.js");
    const ok = {methods:Object.fromEntries(["get_input","get_result","get_web_evidence"].map(name => [name,{readonly:true}]))};
    const lookup = vi.fn().mockRejectedValueOnce(new Error("rate limit exceeded for method: gen_getContractSchema"))
      .mockResolvedValueOnce(ok).mockResolvedValueOnce({methods:{}}).mockResolvedValueOnce(ok);
    const wait = vi.fn().mockResolvedValue(undefined);
    const verify = createSchemaVerifier(lookup, wait);
    const program = Uint8Array.of(1), other = Uint8Array.of(2);
    await Promise.all([verify(program),verify(program.slice())]);
    await verify(program);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(wait).toHaveBeenCalledOnce();
    await expect(verify(other)).rejects.toThrow("could not verify");
    await verify(other);
    expect(lookup).toHaveBeenCalledTimes(4);
  });
  it("releases a held nonce only for the original envelope in a canonical finalized block", async () => {
    const {envelopeFinalized} = await import("./bradbury.js");
    const signed = "0x1234" as const, evmTx = keccak256(signed), blockHash = keccak256(evmTx);
    const judgment = {milestone:"work",signed,evmTx};
    const getTransactionReceipt = vi.fn().mockResolvedValue({transactionHash:evmTx,blockNumber:10n,blockHash,status:"reverted"});
    const getBlock = vi.fn();
    const io = {getTransactionReceipt,getBlock} as unknown as Parameters<typeof envelopeFinalized>[1];
    expect(await envelopeFinalized({...judgment,evmTx:zeroHash},io)).toBe(false);
    expect(getTransactionReceipt).not.toHaveBeenCalled();
    getBlock.mockResolvedValueOnce({number:9n});
    expect(await envelopeFinalized(judgment,io)).toBe(false);
    getBlock.mockResolvedValueOnce({number:12n}).mockResolvedValueOnce({hash:zeroHash});
    expect(await envelopeFinalized(judgment,io)).toBe(false);
    getBlock.mockResolvedValueOnce({number:12n}).mockResolvedValueOnce({hash:blockHash});
    expect(await envelopeFinalized(judgment,io)).toBe(true);
    expect(getBlock).toHaveBeenLastCalledWith({blockNumber:10n});
  });
  it("binds new rulings to Phase 3 and preserves the published Phase 2 evidence hash", async () => {
    const { bindRulingDeployment, inputs, publicRulingId } = await import("./bradbury.js");
    const { decide } = await import("./model.js");
    const job = fixture("settled-pilot");
    const original = job.judgments[0];
    expect(decide(job).evidenceHash).toBe(job.decision.evidenceHash);
    expect(() => bindRulingDeployment(original)).toThrow("earlier Bradbury deployment");
    for (const field of ["signed", "evmTx", "tx", "contract", "result"]) {
      const persisted = { milestone: original.milestone, [field]: original[field] ?? original.tx };
      expect(() => bindRulingDeployment(persisted)).toThrow("earlier Bradbury deployment");
    }
    await expect(publicRulingId({milestone: original.milestone, evmTx: original.evmTx})).resolves.toBeUndefined();
    const fresh = { milestone: original.milestone };
    bindRulingDeployment(fresh);
    expect(fresh).toHaveProperty("bradburyPhase", 3);
    expect(JSON.parse(inputs(job, fresh)[3]).bradburyConsensus).toBe("0x0f4f0e05475723790e4a2ed0598370783c300926");
    expect(decide({...job, judgments:[{...original, ...fresh}]}).evidenceHash).not.toBe(job.decision.evidenceHash);
  });
  it("pins proposal review across a whole new case and keeps existing juries on their original terms", async () => {
    vi.stubEnv("TASKMARKET_SETTLEMENT_NETWORK", "tempo-testnet");
    const {inputs,pinJuryPolicy} = await import("./bradbury.js");
    const fresh = fixture("settled-pilot");
    fresh.agreement.version = "genlayer-taskmarket/v2";
    delete fresh.decision;
    fresh.judgments = [{milestone:fresh.agreement.milestones[0].id}];
    const save = vi.fn();
    expect(await pinJuryPolicy(fresh,save,async () => 5n)).toBe(5n);
    expect(JSON.parse(inputs(fresh,fresh.judgments[0])[3]).comparison_policy).toBe("proposal-review/v3");
    expect(await pinJuryPolicy(fresh,save,async () => 5n)).toBe(5n);
    expect(save).toHaveBeenCalledTimes(1);
    const previouslyQueued = {...fresh, juryPolicy:"proposal-review/v1" as const, fundedJuryRotations:undefined};
    expect(await pinJuryPolicy(previouslyQueued,save,async () => 10n)).toBe(10n);
    expect(previouslyQueued.juryPolicy).toBe("proposal-review/v1");
    const pinnedScorecard = {...fresh, juryPolicy:"proposal-review/v2" as const};
    expect(await pinJuryPolicy(pinnedScorecard,save,async () => { throw new Error("Unexpected rotation update"); })).toBe(5n);
    expect(JSON.parse(inputs(pinnedScorecard,pinnedScorecard.judgments[0])[3]).comparison_policy).toBe("proposal-review/v2");
    const alreadySigned = {...fresh, fundedJuryRotations:undefined, judgments:[{milestone:"old",tx:zeroHash}]};
    expect(await pinJuryPolicy(alreadySigned,save)).toBe(0n);
    const oldBounty = {...alreadySigned, agreement:{...fresh.agreement,mode:"bounty"}, fundedBountyRotations:5};
    expect(await pinJuryPolicy(oldBounty,save)).toBe(5n);
    const bounty = {...fresh,juryPolicy:undefined,agreement:{...fresh.agreement,mode:"bounty"}};
    const limit = vi.fn().mockResolvedValueOnce(5n).mockResolvedValue(10n);
    expect(await pinJuryPolicy(bounty,save,limit)).toBe(5n);
    expect(await pinJuryPolicy(bounty,save,limit)).toBe(5n);
    expect(limit).toHaveBeenCalledTimes(1);
    expect(await pinJuryPolicy({...bounty,juryPolicy:undefined},save,limit)).toBe(10n);
    expect(JSON.parse(inputs(bounty,bounty.judgments[0])[3]).ranked_bounty).toBe(true);
    for (const field of ["signed","evmTx","tx","contract","result","finalJuryIssue"]) {
      const old = {...bounty,juryPolicy:undefined,judgments:[{milestone:"first",[field]:"existing"},...bounty.judgments]};
      expect(await pinJuryPolicy(old,save,limit)).toBe(0n);
      expect(old.juryPolicy).toBeUndefined();
      expect(JSON.parse(inputs(old,old.judgments[1])[3]).comparison_policy).toBeUndefined();
    }
  });
  it.each(["tempo-testnet", "tempo-mainnet"])("ranks only numbered files-only bounty checklists on %s", async network => {
    vi.stubEnv("TASKMARKET_SETTLEMENT_NETWORK", network);
    const fallback = network === "tempo-mainnet" ? "proposal-review/v1" : "proposal-review/v3";
    const {pinJuryPolicy} = await import("./bradbury.js");
    const base = fixture("settled-pilot");
    const brief = "Deliver a reference.\n\nAcceptance criteria:\n1. Name the networks.\n2. Give the chain IDs.\n\nEnd.";
    const agreement = {...base.agreement, version:"genlayer-taskmarket/v2", mode:"bounty", brief,
      milestones:[{id:"prize",rubric:"Use the posted brief.",awardUnits:"1"}]};
    async function policy(terms:typeof agreement) {
      const job = {...base, agreement:terms, decision:undefined, judgments:[{milestone:"first"}]};
      await pinJuryPolicy(job, vi.fn(), async () => 5n);
      return job.juryPolicy;
    }
    const claim = {...agreement, mode:"claim"};
    expect(await policy(claim)).toBe("proposal-review/v4");
    const existing = {...base, agreement:claim, decision:undefined, juryPolicy:"proposal-review/v3",
      fundedJuryRotations:5, judgments:[{milestone:"prize",tx:zeroHash}]};
    const save = vi.fn();
    await pinJuryPolicy(existing,save,async () => { throw new Error("Cannot replace pinned terms"); });
    expect(existing.juryPolicy).toBe("proposal-review/v3");
    expect(save).not.toHaveBeenCalled();
    expect(await policy({...claim, milestones:[{...claim.milestones[0],webDomains:["example.org"]}]})).toBe("proposal-review/v3");
    expect(await policy({...claim, milestones:[...claim.milestones,{...claim.milestones[0],id:"part"}]})).toBe("proposal-review/v3");
    expect(await policy({...claim, brief:"Write a short report."})).toBe("proposal-review/v3");
    expect(await policy(agreement)).toBe("document-ranking/v1");
    expect(await policy({...agreement, brief:brief.replace("2. Give", "3. Give")})).toBe(fallback);
    expect(await policy({...agreement, milestones:[{...agreement.milestones[0],webDomains:["example.org"]}]})).toBe(fallback);
  });
  it("uses the verified scorecard for new mainnet claims and preserves the mainnet bounty policy", async () => {
    vi.stubEnv("TASKMARKET_SETTLEMENT_NETWORK", "tempo-mainnet");
    const {pinJuryPolicy} = await import("./bradbury.js");
    const job = fixture("settled-pilot");
    job.agreement.version = "genlayer-taskmarket/v2";
    delete job.decision;
    job.judgments = [{milestone:job.agreement.milestones[0].id}];
    await pinJuryPolicy(job, vi.fn(), async () => 5n);
    expect(job.juryPolicy).toBe("proposal-review/v3");
    const bounty = {...job, juryPolicy:undefined, agreement:{...job.agreement, mode:"bounty"}};
    await pinJuryPolicy(bounty, vi.fn(), async () => 5n);
    expect(bounty.juryPolicy).toBe("proposal-review/v1");
  });
  it("requires explicit payment and ruling networks and a zero evaluator fee", async () => {
    vi.stubEnv("TASKMARKET_SETTLEMENT_NETWORK", "tempo-mainnet");
    vi.resetModules();
    const { agreementSchema, chainId, cliNetwork } = await import("./model.js");
    const { operationId } = await import("./tempo.js");
    expect([chainId, cliNetwork]).toEqual([4217, "tempo"]);
    expect(agreementSchema.safeParse(fixture("fixed")).success).toBe(false);
    const agreement = fixture("hybrid");
    expect(agreementSchema.safeParse(agreement).success).toBe(true);
    expect(agreementSchema.safeParse({ ...agreement, rulingNetwork: undefined }).success).toBe(false);
    const key = operationId("evaluate-same-task");
    vi.stubEnv("TASKMARKET_SETTLEMENT_NETWORK", "tempo-testnet");
    vi.resetModules();
    expect((await import("./tempo.js")).operationId("evaluate-same-task")).not.toBe(key);
    expect((await import("./model.js")).agreementSchema.safeParse(agreement).success).toBe(false);
  });
  it("rejects a legacy testnet journal and keeps a mainnet journal isolated", async () => {
    const folder = mkdtempSync(join(tmpdir(), "hybrid-network-"));
    try {
      const legacy = join(folder, "legacy.sqlite"), fresh = join(folder, "fresh.sqlite");
      const db = new DatabaseSync(legacy);
      db.exec("CREATE TABLE jobs (id TEXT PRIMARY KEY, record TEXT NOT NULL); INSERT INTO jobs VALUES ('id','{}')");
      db.close();
      vi.stubEnv("TASKMARKET_SETTLEMENT_NETWORK", "tempo-mainnet");
      vi.resetModules();
      const { Journal } = await import("./store.js");
      expect(() => new Journal(legacy)).toThrow("Legacy jobs");
      new Journal(fresh).close();
      vi.stubEnv("TASKMARKET_SETTLEMENT_NETWORK", "tempo-testnet");
      vi.resetModules();
      const other = await import("./store.js");
      expect(() => new other.Journal(fresh)).toThrow("different Tempo network");
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
