import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advance, advanceJobs, type Ports } from "./engine.js";
import { CaseNotices } from "./notices.js";
import { example, fixtureAddress, runExample, simulation, type Scenario } from "./demo.js";
import { Journal, publicJob } from "./store.js";
import { agreementSchema, bountyMode, bountyEntryIssues, decide, digest, Review, type Job } from "./model.js";
import { previewLocation } from "./evidence.js";
import { encodeEventTopics, encodeAbiParameters, parseAbi, zeroAddress, zeroHash, type Log } from "viem";
import { cliFailureCode, operationId, verifySettlement, verifyRequesterRejection } from "./tempo.js";
import { diamond } from "./model.js";

let dir: string, db: Journal;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "taskmarket-test-"));
  db = new Journal(join(dir, "journal"));
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});
function harness(scenario: Scenario = "approval") {
  const id = digest("test task");
  db.track(id, example(scenario === "partial"));
  const sim = simulation(db.get(id)!, scenario);
  const get = () => db.get(id)!;
  const tick = async () => {
    const j = get();
    await advance(j, sim.p, () => db.save(j));
  };
  return { ...sim, get, tick };
}
describe("Taskmarket worker", () => {
  it("classifies a failed payout check without exposing CLI diagnostics or blaming TAP outages on a worker",()=>{
    const failure = (reason:string) => JSON.stringify({reason:"task_requirement_not_met",
      requirements:[{kind:"verifier",id:"tap:identity:verified",reason,message:"private data"}]});
    expect(cliFailureCode(failure("verification_failed"),true)).toBe("payee_tap_required");
    expect(cliFailureCode(failure("verifier_unavailable"),true)).toBe("task_requirement_not_met");
    expect(cliFailureCode(failure("verification_failed"),false)).toBe("task_requirement_not_met");
    expect(cliFailureCode(JSON.stringify({reason:"task_requirement_not_met",
      error:"This task pays only TAP Verified wallets, and a payee is not verified now"}),true)).toBe("payee_tap_required");
    expect(cliFailureCode("private data",true)).toBe("unavailable");
  });
  it("paces failed payee checks across restarts without changing the award or delaying Tempo reconciliation",async()=>{
    const h=harness();
    for (let i=0;i<5 && !h.get().decision;i++) await h.tick();
    const decision=h.get().decision;
    expect(decision?.verdict).toBe("approve");
    const relay=vi.spyOn(h.p,"relay").mockRejectedValueOnce(new Error("Taskmarket task evaluate failed (payee_tap_required)"));
    await h.tick();
    expect(h.get().phase).toBe("ready");
    db.close(); db=new Journal(join(dir,"journal"));
    const state=vi.spyOn(h.p,"state");
    await h.tick();
    expect(state).toHaveBeenCalled();
    expect(relay).toHaveBeenCalledTimes(1);
    const clock=vi.spyOn(Date,"now").mockReturnValue(Date.now()+301000);
    try { await h.tick(); } finally {clock.mockRestore();}
    expect(relay).toHaveBeenCalledTimes(2);
    expect(relay.mock.calls[1][0].decision).toEqual(decision);
    expect(h.counts().writes).toBe(1);
  });
  it.each(["Finalized consensus did not accept the ruling","Finalized deployment did not execute successfully"])(
    "rechecks the live deadline on a claim held for %s", async reason => {
    const h=harness();
    await h.tick();
    const held=h.get();
    held.phase="review";
    held.message=reason;
    Object.assign(held.judgments[0],{tx:digest("old jury"),evmTx:digest("old deployment"),bradburyPhase:3});
    db.save(held);
    await h.tick();
    expect(h.get().phase).toBe("evaluating");
    expect(h.get().judgments[0].tx).toBe(digest("old jury"));
    db.save(held);
    h.s.now=Number.MAX_SAFE_INTEGER;
    await h.tick();
    expect(h.get().phase).toBe("review");
    expect(h.get().judgments[0].replaces).toBeUndefined();
  });
  it("resumes a held claim with a worker stake, binds its terms at delivery and holds if they change", async () => {
    const h=harness(), held=h.get();
    held.phase="review";
    held.message="Onchain task, evaluator, fee, stake, hooks or reward differs from pilot terms";
    db.save(held);
    Object.assign(h.s.task,{stakeRequired:true,stakeAmount:100000n});
    h.s.workerStake={units:"100000",penaltyTo:"requester"};
    await h.tick();
    expect(h.get().phase).toBe("tracked");
    await h.tick();
    expect(h.get()).toMatchObject({phase:"evaluating",workerStake:{units:"100000",penaltyTo:"requester"}});
    h.s.workerStake.penaltyTo="protocol";
    await h.tick();
    expect(h.get().phase).toBe("review");
    expect(h.get().decision).toBeUndefined();
  });
  it("reserves only fresh Bradbury signatures across a lost response and worker restart", async () => {
    function enroll(name: string) {
      const id = digest(name);
      db.track(id, example(false));
      return {id, ...simulation(db.get(id)!, "approval")};
    }
    const fresh = enroll("fresh"), polling = enroll("polling"), payout = enroll("payout");
    const overdue = enroll("overdue"), pending = enroll("last enrolled, processed first");
    async function prepare(task: typeof payout, ticks: number) {
      for (let i=0; i<ticks; i++) {
        const job = db.get(task.id)!;
        await advance(job, task.p, () => db.save(job));
      }
    }
    await prepare(polling, 1);
    await prepare(payout, 4);
    payout.s.now = 300000;
    overdue.s.now = 2000;
    Object.assign(overdue.s.task, {status:1, expiryTime:1n, deliverable:zeroHash});
    const tasks = new Map([fresh, polling, payout, overdue, pending].map(task => [task.id,task]));
    let recover = false, signatures = 0;
    const envelope = digest("pending fixture"), evmTx = digest("pending envelope hash");
    const ports: Ports = {
      ...pending.p,
      state: async id => tasks.get(id)!.s,
      relay: (job, action) => tasks.get(job.id)!.p.relay(job, action),
      settlement: job => tasks.get(job.id)!.p.settlement(job),
      judge: async (job, j, save) => {
        if (job.id !== pending.id) return tasks.get(job.id)!.p.judge(job,j,save);
        if (!j.signed) { signatures++; j.signed = envelope; j.evmTx = evmTx; save(); }
        if (!recover) throw new Error("deployment acknowledgment pending");
        j.tx = digest("recovered ruling");
        delete j.signed;
        save();
      },
    };
    const tick = () => advanceJobs(db.list(), ports, job => db.save(job));
    await tick();
    expect(db.get(pending.id)!.judgments[0]).toMatchObject({signed:envelope,evmTx});
    expect(db.get(fresh.id)!.judgments[0].tx).toBeUndefined();
    expect(db.get(polling.id)!.judgments[0].result?.verdict).toBe("approve");
    expect(db.get(overdue.id)!.submissionClosedAt).toBe(1);
    expect(db.get(payout.id)!.finalizeTx).toBeTruthy();
    db.close(); db = new Journal(join(dir,"journal"));
    await tick();
    expect(db.get(payout.id)!.phase).toBe("settled");
    expect(db.get(fresh.id)!.judgments[0].tx).toBeUndefined();
    recover = true;
    await tick();
    expect(db.get(fresh.id)!.judgments[0].tx).toBeTruthy();
    expect(signatures).toBe(1);
  });

  it("retains a held envelope reservation until its original transaction is finalized", async () => {
    const h = harness();
    const heldId = digest("held");
    db.track(heldId,example(false));
    const held = db.get(heldId)!;
    const signed = digest("held fixture"), evmTx = digest("held transaction");
    held.phase = "review"; held.judgments = [{milestone:"guide",signed,evmTx}];
    db.save(held);
    h.p.envelopeFinalized = vi.fn().mockRejectedValueOnce(new Error("RPC offline")).mockResolvedValue(true);
    await advanceJobs(db.list(), h.p, j => db.save(j));
    expect(h.counts().deployments).toBe(0);
    expect(db.get(heldId)!.judgments[0].signed).toBe(signed);
    await advanceJobs(db.list(), h.p, j => db.save(j));
    expect(h.counts().deployments).toBe(1);
    expect(db.get(heldId)).toMatchObject({phase:"review",judgments:[{evmTx}]});
    expect(db.get(heldId)!.judgments[0].signed).toBeUndefined();
  });
  it.each([[false, false], [true, false], [false, true]])("settles all bounty entries under one prize (reject %s, tie %s)", async (reject, tie) => {
    const h = harness();
    const job = h.get();
    job.agreement.mode = "bounty";
    db.save(job);
    Object.assign(h.s.task, {mode:bountyMode, worker:fixtureAddress("0"), deliverable:zeroHash, status:0, expiryTime:10n});
    h.s.contest = {count:2n,deadline:200000,block:50n};
    const one = await h.p.collect(job, {requester:fixtureAddress("1"),worker:fixtureAddress("5"),evaluator:h.p.wallet,deliverable:digest("first")}, async () => 1n);
    const two = {...one, worker:fixtureAddress("2"), submitTx:digest("second"), submissionId:"second", submitBlock:"2"};
    h.p.collectBounty = vi.fn().mockResolvedValue([one,two]);
    const simulatedJudge = h.p.judge;
    h.p.judge = async (j,r,save) => {
      await simulatedJudge(j,r,save);
      if (r.result && (reject || !tie && r.entryTx === one.submitTx)) {
        r.result.score = 30; r.result.verdict = "reject";
      }
    };
    h.s.now = 10000;
    await h.tick();
    expect(h.p.collectBounty).not.toHaveBeenCalled();
    expect(h.get().collectingEntries).toBeUndefined();
    h.s.now++;
    await h.tick(); await h.tick(); await h.tick();
    expect(h.get().judgments.every(j => !!j.tx && !j.result)).toBe(true);
    db.close(); db = new Journal(join(dir,"journal"));
    for (let n=0; n<4; n++) await h.tick();
    const decision = h.get().decision!;
    expect(decision).toMatchObject({verdict:reject ? "reject" : "approve", awardUnits:reject ? "0" : "1000000",
      worker:reject || tie ? one.worker : two.worker});
    h.s.now = 300000;
    await h.tick(); await h.tick();
    expect(h.get().phase).toBe("settled");
    expect(h.counts()).toEqual({deployments:2,writes:1,finalizations:1});
  });
  it("finishes other bounty juries after a terminal disagreement and releases no prize on an incomplete ranking", async () => {
    const h = harness(), job = h.get();
    job.agreement.mode = "bounty"; db.save(job);
    Object.assign(h.s.task,{mode:bountyMode,status:0,expiryTime:1n,worker:zeroAddress,deliverable:zeroHash});
    h.s.now = 2000; h.s.contest = {count:2n,deadline:200000,block:50n};
    const one = await h.p.collect(job,{requester:h.s.task.requester,worker:fixtureAddress("5"),
      evaluator:h.p.wallet,deliverable:digest("one")},async () => 1n);
    const two = {...one,worker:fixtureAddress("6"),submitTx:digest("two")};
    h.p.collectBounty = vi.fn().mockResolvedValue([one,two]);
    const judge = h.p.judge;
    let closeFirst = false;
    h.p.judge = async (job,j,save) => {
      if (j.tx && j.entryTx === one.submitTx) {
        if (closeFirst) {j.finalJuryIssue = "Finalized consensus did not accept the ruling"; save();}
      } else await judge(job,j,save);
    };
    for (let i=0;i<7;i++) await h.tick();
    expect(h.get().judgments[1].result?.success).toBe(true);
    expect(h.get().judgments[0].finalJuryIssue).toBeUndefined();
    closeFirst = true;
    for (let i=0;i<3;i++) await h.tick();
    const held = h.get();
    expect(held.judgments[1].result?.success).toBe(true);
    expect(held.phase).toBe("review");
    expect(held.message).toMatch(/cannot rank every eligible entry/);
    expect(held.decision).toBeUndefined();
    expect(h.counts()).toEqual({deployments:2,writes:0,finalizations:0});
  });
  it("revisits an original timeout on an active bounty and leaves an exhausted replacement closed", async () => {
    const h = harness(), job = h.get();
    job.agreement.mode = "bounty"; db.save(job);
    Object.assign(h.s.task,{mode:bountyMode,status:0,expiryTime:1n,worker:zeroAddress,deliverable:zeroHash});
    h.s.now = 2000; h.s.contest = {count:2n,deadline:200000,block:50n};
    const one = await h.p.collect(job,{requester:h.s.task.requester,worker:fixtureAddress("5"),
      evaluator:h.p.wallet,deliverable:digest("one")},async () => 1n);
    const two = {...one,worker:fixtureAddress("6"),submitTx:digest("two")};
    h.p.collectBounty = vi.fn().mockResolvedValue([one,two]);
    await h.tick();
    const active = h.get(), issue = "Finalized consensus did not accept the ruling";
    for (const j of active.judgments) Object.assign(j,{bradburyPhase:3,tx:digest(j.milestone),
      evmTx:digest(j.milestone+" deployment"),finalJuryIssue:issue});
    active.judgments[1].replaces = {tx:digest("original"),evmTx:digest("original deployment"),rotations:5};
    db.save(active);
    h.p.judge = vi.fn();
    await h.tick();
    expect(h.p.judge).toHaveBeenCalledOnce();
    expect(vi.mocked(h.p.judge).mock.calls[0][1].entryTx).toBe(one.submitTx);
    expect(h.get().judgments[0].finalJuryIssue).toBeUndefined();
    expect(h.get().judgments[1]).toEqual(active.judgments[1]);
    expect(h.counts().writes).toBe(0);
  });
  it("recovers a held prize only when even a perfect missing score loses the posted tie-break", async () => {
    const h = harness(), job = h.get();
    job.agreement.mode = "bounty"; db.save(job);
    Object.assign(h.s.task,{mode:bountyMode,status:0,expiryTime:1n,worker:zeroAddress,deliverable:zeroHash});
    h.s.now = 2000; h.s.contest = {count:2n,deadline:200000,block:50n};
    const first = await h.p.collect(job,{requester:h.s.task.requester,worker:fixtureAddress("5"),
      evaluator:h.p.wallet,deliverable:digest("one")},async () => 1n);
    const second = {...first,worker:fixtureAddress("6"),submitTx:digest("two"),submitBlock:"2"};
    h.p.collectBounty = vi.fn().mockResolvedValue([first,second]);
    await h.tick();
    const held = h.get(), [winner,missing] = held.judgments;
    await h.p.judge(held,winner,()=>{});
    await h.p.judge(held,winner,()=>{});
    winner.result!.score = 100;
    Object.assign(missing,{bradburyPhase:3,tx:digest("replacement"),evmTx:digest("deployment"),
      replaces:{tx:digest("original"),evmTx:digest("original deployment"),rotations:5},
      finalJuryIssue:"Finalized consensus did not accept the ruling"});
    held.phase = "review"; held.message = "A bounty jury ended without a verified score. The court cannot rank every eligible entry.";
    const copy = () => structuredClone(held);
    const lower = copy(); lower.judgments[0].result!.score = 99;
    expect(() => decide(lower)).toThrow(/cannot rank/);
    const earlier = copy(); earlier.bountyEntries![1].submitBlock = "0";
    expect(() => decide(earlier)).toThrow(/cannot rank/);
    const sameBlock = copy(); sameBlock.bountyEntries![1].submitBlock = first.submitBlock;
    for (const wins of [false,true]) {
      const tx = (wins ? "0x"+"f".repeat(64) : zeroHash) as typeof first.submitTx;
      sameBlock.bountyEntries![1].submitTx = tx; sameBlock.judgments[1].entryTx = tx;
      if (wins) expect(decide(sameBlock).winningEntry).toBe(first.submitTx);
      else expect(() => decide(sameBlock)).toThrow(/cannot rank/);
    }
    const active = copy(); delete active.judgments[1].replaces;
    expect(() => decide(active)).toThrow(/cannot rank/);
    const expired = copy(); db.save(expired); h.s.now = 200001; await h.tick();
    expect(h.get().phase).toBe("window_closed"); expect(h.counts().writes).toBe(0);
    db.save(held); h.s.now = 3000;
    vi.spyOn(h.p,"state").mockRejectedValueOnce(new Error("RPC unavailable"));
    await h.tick(); expect(h.get().message).toBe(held.message);
    await h.tick();
    expect(h.get().decision).toMatchObject({worker:first.worker, winningEntry:first.submitTx, rankingProof:"perfect-tiebreak"});
    expect(h.get().judgments[1].result).toBeUndefined();
    db.close(); db = new Journal(join(dir,"journal"));
    await h.tick(); expect(h.counts().writes).toBe(1);
    h.s.now = 300000; await h.tick(); await h.tick();
    expect(h.get().phase).toBe("settled");
  });
  it("rechecks an existing unsupported claim attachment once and preserves existing rulings", async () => {
    const h = harness();
    const job = h.get();
    job.phase = "review"; job.message = "Unsupported submission media type"; db.save(job);
    h.s.task.expiryTime = 777n;
    const collect = vi.spyOn(h.p,"collect");
    await h.tick();
    expect(h.get()).toMatchObject({phase:"evaluating",claimMediaRechecked:true});
    expect(collect).toHaveBeenCalledTimes(1);
    h.s.task.expiryTime = 888n; // A signed jury keeps its original facts.
    await h.tick();
    expect(h.get().judgments[0]).toMatchObject({submittedAtUTC:new Date(0).toISOString(),
      taskExpiresAtUTC:new Date(777000).toISOString()});
    const held = h.get();
    held.phase = "review"; held.message = job.message; db.save(held);
    await h.tick();
    expect(h.get().phase).toBe("review");
    expect(collect).toHaveBeenCalledTimes(1);
  });
  it("rechecks an untouched bounty integrity hold once and keeps ambiguous mismatches on hold",async()=>{
    const h = harness(), job = h.get();
    job.agreement.mode = "bounty";
    job.phase = "review";
    job.message = "Downloaded artifact differs from the submitted bytes";
    db.save(job);
    Object.assign(h.s.task,{mode:bountyMode,worker:zeroAddress,deliverable:zeroHash,status:0,expiryTime:1n});
    h.s.now=2000;
    h.s.contest={count:1n,deadline:200000,block:50n};
    h.p.collectBounty = vi.fn().mockRejectedValue(new Review(job.message));
    await h.tick(); await h.tick();
    expect(h.p.collectBounty).toHaveBeenCalledTimes(1);
    expect(h.get()).toMatchObject({phase:"review",bountyIntegrityRechecked:true,judgments:[]});
    expect(h.counts()).toEqual({deployments:0,writes:0,finalizations:0});
  });
  it.each([false,true])("settles a bounty after durable per-entry exclusions (all ineligible: %s)", async allIneligible => {
    const h = harness();
    const job = h.get();
    job.agreement.mode = "bounty";
    // Existing holds from the old collector can only reopen through fresh verification.
    job.phase = "review";
    job.message = allIneligible ? "Unsupported submission media type" : "Downloaded artifact differs from the submitted bytes";
    db.save(job);
    Object.assign(h.s.task, {mode:bountyMode, worker:zeroAddress, deliverable:zeroHash, status:0, expiryTime:1n});
    h.s.now = 2000;
    h.s.contest = {count:2n, deadline:200000, block:50n};
    const eligible = await h.p.collect(job, {requester:h.s.task.requester,worker:fixtureAddress("5"),
      evaluator:h.p.wallet,deliverable:digest("valid")}, async () => 1n);
    const issue = allIneligible ? bountyEntryIssues.media : bountyEntryIssues.checksums;
    const invalid = {...eligible, worker:fixtureAddress("6"), submitTx:digest("invalid"), files:[], entryIssue:issue};
    h.p.collectBounty = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(
      [invalid, allIneligible ? {...eligible,files:[],entryIssue:bountyEntryIssues.encoding} : eligible]);
    const io = { publish:vi.fn().mockResolvedValue(undefined), send:vi.fn().mockResolvedValue("no-inbox"), id:vi.fn(), observe:vi.fn(),
      reasons:vi.fn(), now:Date.now, base:"https://court.example" };
    await h.tick(); // Retryable outage during legacy hold recovery.
    expect(h.get()).toMatchObject({phase:"tracked", collectingEntries:true, message:"offline"});
    const waiting = new CaseNotices(db,io);
    await waiting.update(h.get()); await waiting.drain();
    expect(io.publish.mock.lastCall?.[0].milestones[0].status).toBe("Verifying entries");
    expect(JSON.stringify(io.publish.mock.lastCall)).not.toContain("offline");
    await h.tick();
    expect(h.get().collectingEntries).toBeUndefined();
    expect(h.get()).toMatchObject({phase:"evaluating", judgments:[{entryIssue:issue},{}]});
    db.close(); db = new Journal(join(dir,"journal"));
    const notices = new CaseNotices(db,io);
    h.p.casePublished = j => notices.casePublished(j);
    await h.tick();
    expect(h.counts().writes).toBe(0);
    if (allIneligible) expect(h.get().decision?.verdict).toBe("reject");
    else expect(h.get().decision).toBeUndefined();
    await notices.update(h.get()); await notices.drain();
    expect(io.publish.mock.lastCall?.[0].milestones[0]).toMatchObject({entryTx:invalid.submitTx,
      status:"Ineligible entry", entryIssue:issue});
    for (let i=0; i<5 && !h.get().evaluateTx; i++) await h.tick();
    const decided = h.get();
    expect(decided.decision).toMatchObject(allIneligible
      ? {verdict:"reject", worker:zeroAddress, awardUnits:"0", score:0}
      : {verdict:"approve", worker:eligible.worker, winningEntry:eligible.submitTx});
    expect(decided.judgments[0].tx).toBeUndefined();
    const previous = decided.decision!.evidenceHash;
    decided.judgments[0].entryIssue = bountyEntryIssues.size;
    expect(decide(decided).evidenceHash).not.toBe(previous);
    h.s.now = 300000;
    await h.tick(); await h.tick();
    expect(h.get().phase).toBe("settled");
    expect(h.get().settlement?.kind).toBe(allIneligible ? "refund" : "payment");
    expect(h.counts()).toEqual({deployments:allIneligible ? 0 : 1, writes:1, finalizations:1});
  });
  it("records an expired bounty cutoff without a jury or payment", async () => {
    const h = harness(); const job = h.get(); job.agreement.mode = "bounty"; db.save(job);
    Object.assign(h.s.task,{mode:bountyMode,status:0,expiryTime:1n});
    h.s.contest = {count:1n,deadline:2000,block:9n}; h.s.now=2001;
    await h.tick();
    expect(h.get()).toMatchObject({phase:"window_closed",bountyDeadline:2000,judgments:[]});
    expect(h.counts()).toEqual({deployments:0,writes:0,finalizations:0});
  });
  it.each([0, 1])("tracks a missed claim deadline until an onchain change (status %s)", async status => {
    const h = harness();
    const delivery = h.s.task.deliverable;
    Object.assign(h.s.task, { status, expiryTime: 20n, deliverable: zeroHash });
    const io = { publish: vi.fn().mockResolvedValue(undefined), send: vi.fn(), id: vi.fn(), observe: vi.fn(),
      reasons: vi.fn(), now: Date.now, base: "https://court.example" };
    const notices = new CaseNotices(db, io);
    h.s.now = 20000;
    await h.tick();
    expect(h.get().submissionClosedAt).toBeUndefined();
    h.s.now = 21000;
    await h.tick();
    await notices.update(h.get());
    expect(io.publish.mock.lastCall?.[0]).toMatchObject({ phase: "tracked", submissionClosedAt: 20,
      milestones: [{status:"No submission received"}] });
    expect(h.get().settlement).toBeUndefined();
    expect(h.counts()).toEqual({deployments:0,writes:0,finalizations:0});

    // A restart or extended deadline must not leave the case permanently closed.
    db.close(); db = new Journal(join(dir,"journal"));
    h.s.task.expiryTime = 30n;
    await h.tick();
    await new CaseNotices(db, io).update(h.get());
    expect(h.get().submissionClosedAt).toBeUndefined();
    expect(io.publish.mock.lastCall?.[0].milestones[0].status).toBe("Awaiting submission");
    h.s.now = 31000;
    await h.tick();
    expect(h.get().submissionClosedAt).toBe(30);
    if (status === 1) {
      Object.assign(h.s.task, {status:5, reward:0n});
      await h.tick();
      expect(h.get().phase).toBe("expired");
    } else {
      Object.assign(h.s.task, {status:7, deliverable:delivery});
      await h.tick();
      expect(h.get().phase).toBe("evaluating");
    }
    expect(h.get().submissionClosedAt).toBeUndefined();
  });
  it("publishes the case from enrollment and judges a submission with neither mailbox registered", async () => {
    const h = harness();
    const io = {base: "https://court.example", now: Date.now, publish: vi.fn().mockResolvedValue(undefined),
      send: vi.fn().mockResolvedValue("no-inbox"), id: vi.fn(), observe: vi.fn(), reasons: vi.fn()};
    const notices = new CaseNotices(db, io);
    h.p.casePublished = job => notices.casePublished(job);
    notices.tick(); await notices.drain();
    expect(io.publish.mock.calls[0][0]).toMatchObject({phase:"tracked", milestones:[{status:"Awaiting submission"}]});
    expect(io.send).not.toHaveBeenCalled();

    await h.tick();
    io.publish.mockRejectedValueOnce(new Error("page upload failed"));
    await expect(notices.update(h.get())).rejects.toThrow("page upload failed");
    await h.tick();
    expect(h.counts().deployments).toBe(0);
    await notices.update(h.get()); await notices.drain();
    await notices.update(h.get()); await notices.drain();
    expect(io.send).toHaveBeenCalledTimes(2);
    expect(db.db.prepare("SELECT COUNT(*) AS n FROM notice_deliveries").get()?.n).toBe(0);
    await h.tick();
    expect(h.counts().deployments).toBe(1);
    await h.tick();
    expect(h.get().judgments[0].result?.verdict).toBe("approve");
  });
  it.each([[5, "expired"], [6, "cancelled"]] as const)("archives unsubmitted tasks in terminal state %s, including old review holds", async (status, expected) => {
    const h = harness();
    Object.assign(h.s.task, {status, reward: 0n, deliverable: zeroHash});
    for (const phase of ["tracked", "review"] as const) {
      db.save({...h.get(), phase, message:"Previously held"});
      await h.tick();
      expect(h.get().phase).toBe(expected);
      expect(h.get().message).toBeUndefined();
    }
    h.p.state = vi.fn();
    await h.tick();
    expect(h.p.state).not.toHaveBeenCalled();
    expect(h.counts()).toEqual({writes:0, finalizations:0, deployments:0});
  });
  it("preserves a review hold when a submission exists or the chain cannot confirm closure", async () => {
    const h = harness();
    h.s.task.status = 5;
    db.save({...h.get(), phase:"review", message:"Needs investigation"});
    await h.tick();
    expect(h.get().phase).toBe("review");
    h.p.state = vi.fn().mockRejectedValue(new Error("offline"));
    await h.tick();
    expect(h.get().message).toBe("Needs investigation");
    expect(h.counts()).toEqual({writes:0, finalizations:0, deployments:0});
  });
  it("uses a stable UUID per paid operation accepted by the Taskmarket API", () => {
    const id = operationId("evaluate-task-a");
    expect(id).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-5[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    expect(operationId("evaluate-task-a")).toBe(id);
    expect(operationId("finalize-task-a")).not.toBe(id);
  });
  it.each([
    ["approval", "approve", "1000000", "payment"],
    ["rejection", "reject", "0", "refund"],
    ["uncertain", "reject", "0", "refund"],
    ["partial", "partial", "30000000", "payment"],
    ["recovery", "approve", "1000000", "payment"],
  ] as const)("settles %s with its explicit award", async (s, verdict, award, kind) => {
    const j = await runExample(db, s);
    expect(j.phase).toBe("settled");
    expect(j.decision).toMatchObject({ verdict, awardUnits: award });
    expect(j.settlement?.kind).toBe(kind);
    expect(j.evaluateTx).toBeTruthy();
  });
  it("holds an unsuccessful judgment without relaying", async () => {
    const h = harness();
    await h.tick();
    await h.tick();
    const j = h.get();
    j.judgments[0].result!.success = false;
    db.save(j);
    await h.tick();
    expect(h.get().phase).toBe("review");
    expect(h.counts().writes).toBe(0);
  });
  it("persists deployment before finality and waits for the appeal deadline", async () => {
    const h = harness("recovery");
    await h.tick();
    expect(h.get().judgments[0].tx).toBeTruthy();
    expect(h.get().decision).toBeUndefined();
    db.close();
    db = new Journal(join(dir, "journal"));
    await h.tick();
    await h.tick();
    await h.tick(); // the marketplace committed, but the response was lost
    expect(h.counts().writes).toBe(1);
    expect(h.get().evaluateTx).toBeUndefined();
    db.close();
    db = new Journal(join(dir, "journal"));
    await h.tick();
    expect(h.get().evaluateTx).toBeTruthy();
    expect(h.get().phase).toBe("appealing");
    h.s.now = 299999;
    await h.tick();
    expect(h.counts().finalizations).toBe(0);
    h.s.now = 300000;
    await h.tick();
    expect(h.get().settlement).toBeUndefined();
    await h.tick();
    await h.tick();
    expect(h.get().settlement?.units).toBe("1000000");
    expect(h.counts()).toEqual({ writes: 1, deployments: 1, finalizations: 1 });
  });
  it("retries a temporary read outage and hands an appeal to the resolver", async () => {
    const h = harness();
    const read = h.p.state;
    h.p.state = vi.fn().mockRejectedValueOnce(new Error("offline")).mockImplementation(read);
    await h.tick();
    expect(h.get().message).toBe("offline");
    expect(h.get().phase).toBe("tracked");
    await h.tick();
    expect(h.get().message).toBeUndefined();
    h.s.task.status = 9;
    await h.tick();
    expect(h.get().phase).toBe("disputed");
    expect(h.counts().writes).toBe(0);
  });
  it("stops on changed evidence, signer or elapsed deadline", async () => {
    const h = harness();
    await h.tick();
    h.s.task.deliverable = zeroHash;
    await h.tick();
    expect(h.get().phase).toBe("review");
    expect(h.counts().writes).toBe(0);
    const j = h.get();
    j.phase = "tracked";
    delete j.evidence;
    db.save(j);
    h.p.wallet = fixtureAddress("8");
    await h.tick();
    expect(h.get().message).toContain("evaluator");
    j.phase = "tracked";
    db.save(j);
    h.p.wallet = h.s.config.evaluator;
    h.s.now = 90000000;
    await h.tick();
    expect(h.get().message).toContain("deadline");
  });
  it("holds a conflicting already-issued verdict", async () => {
    const h = harness();
    for (let i = 0; i < 4; i++) await h.tick();
    h.s.verdict = { ...h.s.verdict, evidenceHash: zeroHash };
    await h.tick();
    expect(h.get().phase).toBe("review");
    expect(h.counts().finalizations).toBe(0);
  });
  it("rejects unbalanced prices, conflicting enrollment and concurrent writers", () => {
    const agreement = example(false),
      id = digest("job");
    db.track(id, agreement);
    db.track(id, agreement);
    expect(() => agreementSchema.parse({ ...agreement, evaluatorFeeBps: 500 })).toThrow();
    expect(() => db.track(id, { ...agreement, brief: "changed" })).toThrow();
    db.takeWorkerLock();
    const other = new Journal(join(dir, "journal"));
    try {
      expect(() => other.takeWorkerLock()).toThrow();
    } finally {
      other.close();
    }
    const j = db.get(id)!;
    j.judgments = [{ milestone: "guide", signed: zeroHash }];
    expect(publicJob(j).judgments[0]).not.toHaveProperty("signed");
  });
  it("verifies the receipt issuer, task, token, recipient and amount", async () => {
    const j = await runExample(db, "approval");
    const abi = parseAbi([
      "event TaskCompleted(bytes32 indexed taskId,address indexed requester,address indexed worker,uint256 workerPayment,uint256 platformFee)",
      "event Transfer(address indexed from,address indexed to,uint256 value)",
    ]);
    const worker = j.evidence!.worker,
      requester = j.evidence!.requester;
    const paid = {
      address: diamond,
      topics: encodeEventTopics({
        abi,
        eventName: "TaskCompleted",
        args: { taskId: j.id, requester, worker },
      }),
      data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [1000000n, 0n]),
    };
    const transfer = {
      address: "0x20c0000000000000000000006a37da5c996874be",
      topics: encodeEventTopics({ abi, eventName: "Transfer", args: { from: diamond, to: worker } }),
      data: encodeAbiParameters([{ type: "uint256" }], [1000000n]),
    };
    const receipt = (logs: unknown[]) =>
      ({
        logs: logs as Log[],
        transactionHash: digest("tx"),
        blockNumber: 5n,
        status: "success",
      }) as Parameters<typeof verifySettlement>[1];
    expect(verifySettlement(j, receipt([paid, transfer])).units).toBe("1000000");
    expect(() => verifySettlement(j, receipt([paid]))).toThrow();
    expect(() => verifySettlement(j, receipt([paid, { ...transfer, address: worker }]))).toThrow();
    expect(() => verifySettlement({ ...j, id: zeroHash } as Job, receipt([paid, transfer]))).toThrow();
  });
  it("records a buyer rejection only when both receipts and both OUSD transfers agree", async () => {
    const job = await runExample(db, "approval");
    job.phase = "review";
    delete job.decision;
    delete job.settlement;
    delete job.scenario;
    job.judgments[0].result!.verdict = "needs_review";
    const { requester, worker, evaluator } = job.evidence!;
    const abi = parseAbi([
      "event EvaluatorTimedOut(bytes32 indexed taskId,address indexed evaluator,uint256 forfeitedStake)",
      "event StakeReturned(bytes32 indexed taskId,address indexed worker,uint256 stakeAmount)",
      "event DeliveryRejected(bytes32 indexed taskId,address indexed worker,uint256 rejectFee,uint256 stakeForfeited)",
      "event TaskExpired(bytes32 indexed taskId,address indexed requester,uint256 refundAmount)",
      "event Transfer(address indexed from,address indexed to,uint256 value)",
    ]);
    const amount = (n: bigint) => encodeAbiParameters([{ type:"uint256" }], [n]);
    const taskId = job.id;
    const expired = { address: diamond, topics: encodeEventTopics({ abi, eventName:"TaskExpired",
      args:{ taskId, requester } }), data:amount(800000n) };
    const rejected = { address: diamond, topics: encodeEventTopics({ abi, eventName:"DeliveryRejected",
      args:{ taskId, worker } }), data:encodeAbiParameters([{type:"uint256"},{type:"uint256"}],[200000n,0n]) };
    const timeout = { address: diamond, topics: encodeEventTopics({ abi, eventName:"EvaluatorTimedOut",
      args:{ taskId, evaluator } }), data:amount(0n) };
    const unrelatedToken = fixtureAddress("a");
    const transfer = (to: typeof requester, n: bigint) => ({
      address:"0x20c0000000000000000000006a37da5c996874be",
      topics:encodeEventTopics({ abi, eventName:"Transfer", args:{ from:diamond, to } }), data:amount(n) });
    const receipt = (n: bigint, logs: unknown[]) => ({ status:"success", transactionHash:digest(String(n)),
      blockNumber:BigInt(job.evidence!.submitBlock)+n, transactionIndex:0, logs } as Parameters<typeof verifyRequesterRejection>[1]);
    const refund = transfer(requester,800000n), fee = transfer(worker,200000n);
    const closed = receipt(2n,[expired,rejected,refund,fee]);
    const timed = receipt(1n,[timeout]);
    expect(verifyRequesterRejection(job,timed,closed)).toMatchObject({refundUnits:"800000",workerFeeUnits:"200000",tx:closed.transactionHash});
    expect(() => verifyRequesterRejection(job,receipt(3n,[timeout]),closed)).toThrow();
    expect(() => verifyRequesterRejection(job,receipt(1n,[]),closed)).toThrow();
    for (const logs of [[expired,refund,fee],[expired,rejected,refund],[expired,rejected,refund,{...fee,address:unrelatedToken}],
      [expired,rejected,refund,transfer(worker,1n)]])
      expect(() => verifyRequesterRejection(job,timed,receipt(2n,logs))).toThrow();
    job.workerStake={units:"200000",penaltyTo:"requester"};
    const stake={address:diamond,topics:encodeEventTopics({abi,eventName:"StakeReturned",args:{taskId,worker}}),data:amount(200000n)};
    expect(()=>verifyRequesterRejection(job,timed,receipt(2n,[expired,rejected,refund,fee,stake]))).toThrow();
    expect(verifyRequesterRejection(job,timed,receipt(2n,[expired,rejected,refund,fee,stake,transfer(worker,200000n)])))
      .toMatchObject({workerFeeUnits:"200000",workerStakeReturnUnits:"200000"});
  });
  it("restricts artifact downloads to Taskmarket's public storage", () => {
    expect(() => previewLocation("https://127.0.0.1/test")).toThrow();
    expect(() =>
      previewLocation(
        "https://taskmarket." + "a".repeat(32) + ".r2.cloudflarestorage.com.evil.test/test",
      ),
    ).toThrow();
  });
});
