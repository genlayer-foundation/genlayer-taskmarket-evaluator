import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CaseNotices, casePayload, publicCasePhase, type CaseMilestone, type LiveCase } from "./notices.js";
import { Journal } from "./store.js";
import type { Job } from "./model.js";
import type { LiveRuling } from "./bradbury.js";

describe("large bounty publication", () => {
  const hash=(i:number)=>("0x"+i.toString(16).padStart(64,"0")) as Job["id"];
  const round={index:0,committed:5,revealed:5,result:1,jurors:Array.from({length:5},(_,i)=>({address:("0x"+(i+1).toString(16).padStart(40,"0")) as Job["id"],vote:1}))};
  function bounty(count:number, reason:string):LiveCase {
    const result={verdict:"approve",reasoning:reason};
    const decision={decision:"1",deadline:123,status:"Finalized",result};
    return {id:hash(1),network:"tempo-mainnet",phase:"evaluating",bounty:{deadline:1900000000000},
      milestones:Array.from({length:count},(_,i)=>({milestone:"Entry "+i,entryTx:hash(1000+i),tx:hash(2000+i),
        evmTx:hash(3000+i),bradburyPhase:3,score:87,...decision,history:[decision],rounds:[round]}))};
  }
  it("keeps ordinary records unchanged and first removes only exact duplicates of the current decision",()=>{
    const small=bounty(4,"OK");
    small.milestones[0].evidenceLimited=true;
    expect(casePayload(small)).toBe(JSON.stringify(small,(k,v)=>k==="evidenceLimited"?undefined:v));
    small.milestones[0].rounds=[];
    expect(JSON.parse(casePayload(small)).milestones[0].rounds).toBeUndefined();
    expect(small.milestones[0].rounds).toEqual([]);
    const record=bounty(190,"評".repeat(350));
    const m=record.milestones[0];
    m.history=[{...m.history![0],result:{verdict:"reject",reasoning:"Earlier finding"}}];
    expect(Buffer.byteLength(JSON.stringify(record))).toBeGreaterThan(512000);
    const payload=casePayload(record);
    expect(Buffer.byteLength(payload)).toBeLessThanOrEqual(512000);
    const published=JSON.parse(payload);
    expect(published.milestones[0]).toEqual(m);
    expect(published.milestones[1]).toEqual({...record.milestones[1],history:undefined});
  });
  it("keeps live appeals, original jury links, final reasons, scores, and the full local record",()=>{
    const record=bounty(260,"x".repeat(1250));
    const live:CaseMilestone={...record.milestones[0],status:"Accepted",decision:"2",deadline:1800000123,
      quote:{bond:"10",funding:"20"},originalJury:hash(99),score:undefined};
    record.milestones[0]=live;
    const prior={decision:"0",deadline:100,status:"Accepted",result:{verdict:"reject",reasoning:"Original ruling"}};
    record.milestones[1].history!.unshift(prior);
    record.milestones[1].originalJury=hash(100);
    record.milestones[2].juryStale=true;
    record.milestones[3].refreshPending=true;
    record.milestones[4].tx=undefined;
    record.milestones[5].rounds=[round,{...round,index:1}];
    const before=JSON.stringify(record);
    const payload=casePayload(record);
    expect(Buffer.byteLength(payload)).toBeLessThanOrEqual(512000);
    expect(JSON.stringify(record)).toBe(before);
    const ms:CaseMilestone[]=JSON.parse(payload).milestones;
    expect(ms).toHaveLength(record.milestones.length);
    expect(ms[0]).toEqual(live);
    expect(ms[1].history).toEqual([prior,{decision:"1",deadline:123,status:"Finalized"}]);
    expect(ms[1].result).toEqual(record.milestones[1].history![1].result);
    for (const i of [2,3,4]) expect(ms[i].rounds).toEqual(record.milestones[i].rounds);
    expect(ms[5].rounds).toEqual([]);
    expect(ms.some(m=>m.rounds?.length===0)).toBe(true);
    expect(ms.some(m=>m.status==="Finalized"&&m.rounds?.length)).toBe(true);
    for (const [i,m] of ms.entries()) {
      const source=record.milestones[i];
      expect({...m,history:source.history,rounds:source.rounds}).toEqual(source);
    }
  });
  it("keeps an oversized live publication pending rather than discarding appeal data",()=>{
    const record=bounty(190,"評".repeat(350));
    for (const m of record.milestones) m.status="Accepted";
    expect(()=>casePayload(record)).toThrow("publisher limit");
  });
});

describe("participant appeal notices", () => {
  function liveBounty(size: number) {
    const job: Job = JSON.parse(readFileSync("examples/taskmarket/settled-pilot.json","utf8"));
    job.phase="evaluating";
    job.agreement.mode="bounty";
    delete job.decision;
    delete job.settlement;
    job.judgments = Array.from({length:size}, (_,i) => ({
      milestone:"Entry "+i, bradburyPhase:3, tx:("0x"+(i+1).toString(16).padStart(64,"0")) as Job["id"],
    }));
    return job;
  }
  it("keeps all 40 live appeals available under a bounded RPC quota, including the reasons pass", async () => {
    const db = new Journal(":memory:");
    try {
      const job = liveBounty(40);
      let active=0, peak=0;
      const read = async () => {
        peak=Math.max(peak,++active);
        const limited=active>4;
        await Promise.resolve();
        active--;
        if (limited) throw Error("Rate Limit Exceeded");
      };
      const io = {base:"https://court.example", now:Date.now, id:vi.fn(), send:vi.fn(),
        observe:vi.fn(async ():Promise<LiveRuling> => {
          await read();
          return {status:"Accepted",decision:"1",deadline:1900000000,quote:{bond:"10",funding:"20"}};
        }),
        reasons:vi.fn(async (_job: Job, j: Job["judgments"][number]) => {
          await read();
          return {verdict:"approve" as const,reasoning:j.milestone};
        }),
        publish:vi.fn(async (_record:LiveCase) => {})};
      const service=new CaseNotices(db,io);
      await service.update(job);
      const first=io.publish.mock.lastCall![0].milestones;
      expect(first.map(m=>m.tx)).toEqual(job.judgments.map(j=>j.tx));
      expect(first.filter(m=>m.quote && !m.quoteStale)).toHaveLength(40);
      await service.update(job);
      expect(io.publish.mock.lastCall![0].milestones.map(m=>m.result?.reasoning)).toEqual(job.judgments.map(j=>j.milestone));
      expect(io.reasons).toHaveBeenCalledTimes(40);
      expect(peak).toBeGreaterThan(1);
      expect(peak).toBeLessThanOrEqual(4);
      await service.drain();
    } finally {db.close();}
  });
  it("keeps other appeals live while one jury ID lookup is rate limited", async () => {
    const db=new Journal(":memory:");
    try {
      const job=liveBounty(2);
      const tx=job.judgments[1].tx;
      delete job.judgments[1].tx;
      const io={base:"https://court.example",now:Date.now,send:vi.fn(),reasons:vi.fn(),
        id:vi.fn().mockRejectedValueOnce(Error("Rate Limit Exceeded")).mockResolvedValueOnce(tx),
        observe:vi.fn(async ()=>({status:"Undetermined",decision:"1",deadline:1900000000,quote:{bond:"10",funding:"20"}})),
        publish:vi.fn(async (_record:LiveCase)=>{})};
      const service=new CaseNotices(db,io);
      await service.update(job);
      const first=io.publish.mock.lastCall![0].milestones;
      expect(first[0].quote).toBeDefined();
      expect(first[1].tx).toBeUndefined();
      await service.update(job);
      expect(io.publish.mock.lastCall![0].milestones[1]).toMatchObject({tx,quote:{bond:"10",funding:"20"}});
      await service.drain();
    } finally {db.close();}
  });
  it("rotates slow reads without losing jury links or allowing unrefreshed appeal quotes", async () => {
    const db = new Journal(":memory:");
    try {
      const job=liveBounty(10);
      let now=0, slow=false;
      const io={base:"https://court.example",now:()=>now,id:vi.fn(),send:vi.fn(),reasons:vi.fn(),
        observe:vi.fn(async (_tx:string):Promise<LiveRuling> => {
          await Promise.resolve();
          if (slow) now+=10000;
          return {status:"Undetermined",decision:"1",deadline:1900000000,quote:{bond:"10",funding:"20"}};
        }),publish:vi.fn(async (_record:LiveCase)=>{})};
      const service=new CaseNotices(db,io);
      await service.update(job);
      slow=true;
      io.observe.mockClear();
      await service.update(job);
      const deferred=io.publish.mock.lastCall![0].milestones;
      expect(deferred.map(m=>m.tx)).toEqual(job.judgments.map(j=>j.tx));
      expect(io.observe).toHaveBeenCalledTimes(4);
      expect(deferred.slice(4).every(m=>m.quoteStale && m.refreshPending && m.quote?.bond==="10")).toBe(true);
      await service.update(job);
      await service.update(job);
      expect(io.observe.mock.calls.slice(0,10).map(([tx])=>tx)).toEqual(job.judgments.map(j=>j.tx));
      slow=false;
      await service.update(job);
      expect(io.publish.mock.lastCall![0].milestones.every(m=>m.quote && !m.refreshPending && !m.quoteStale)).toBe(true);
      await service.drain();
    } finally {db.close();}
  });
  it("keeps a verified final jury without a score across refreshes and a worker restart", async () => {
    const db = new Journal(":memory:");
    try {
      const job: Job = JSON.parse(readFileSync("examples/taskmarket/settled-pilot.json","utf8"));
      job.phase = "evaluating";
      delete job.decision;
      delete job.settlement;
      const {tx,evmTx,milestone,result} = job.judgments[0];
      job.judgments = [{tx,evmTx,milestone,bradburyPhase:3}];
      const round = {index:0,committed:1,revealed:1,result:2,jurors:[{address:job.evidence!.worker,vote:2}]};
      const io = {base:"https://court.example", now:Date.now, id:vi.fn(), reasons:vi.fn(), send:vi.fn(),
        observe:vi.fn(async ():Promise<LiveRuling> => ({status:"Finalized",decision:"1",deadline:123,rounds:[round]})),
        publish:vi.fn(async (_record:LiveCase) => {})};
      const first = new CaseNotices(db,io);
      await first.update(job); await first.drain();
      const afterRestart = new CaseNotices(db,io);
      io.observe.mockRejectedValueOnce(new Error("RPC unavailable"));
      await afterRestart.update(job); await afterRestart.drain();
      expect(io.observe).toHaveBeenCalledTimes(1);
      expect(io.publish).toHaveBeenCalledTimes(1);
      expect(io.publish.mock.lastCall![0].milestones[0].result).toBeUndefined();
      expect(job.judgments[0].result).toBeUndefined();
      // The next transaction must have its own observation and no inherited results.
      const replacement = ("0x"+"7".repeat(64)) as Job["id"];
      job.judgments[0] = {tx:replacement,milestone,bradburyPhase:3,replaces:{tx:tx!,evmTx:evmTx!,rotations:5}};
      await afterRestart.update(job);
      expect(io.publish.mock.lastCall![0].milestones[0]).toMatchObject({tx:replacement,status:"Checking Bradbury",originalJury:tx});
      io.observe.mockResolvedValue({status:"Finalized",decision:"1",deadline:321,rounds:[{...round,result:1}]});
      job.phase = "review";
      await afterRestart.update(job);
      expect(io.publish.mock.lastCall![0].milestones[0].result).toBeUndefined();
      job.judgments[0].result = result;
      await afterRestart.update(job); await afterRestart.drain();
      const published = io.publish.mock.lastCall![0].milestones[0];
      expect(published.result?.verdict).toBe(result!.verdict);
      expect(published.history?.at(-1)?.result?.verdict).toBe(result!.verdict);
      expect(published.score).toBe(result!.score);
      expect(io.observe).toHaveBeenCalledTimes(3);
    } finally {db.close();}
  });
  it("rotates stale final histories while live appeal deadlines keep updating", async () => {
    const db = new Journal(":memory:");
    try {
      const job: Job = JSON.parse(readFileSync("examples/taskmarket/settled-pilot.json","utf8"));
      job.phase="evaluating"; job.agreement.mode="bounty";
      delete job.decision;
      delete job.settlement;
      const hashes = ["1","2","3","4"].map(n=>("0x"+n.repeat(64)) as Job["id"]);
      job.judgments = hashes.map((tx,i)=>({tx, milestone:"Entry "+i, bradburyPhase:3}));
      const round = {index:0,committed:1,revealed:1,result:2,jurors:[{address:job.evidence!.worker,vote:2}]};
      let deadline=123;
      const io = {base:"https://court.example",now:Date.now,id:vi.fn(),reasons:vi.fn(),send:vi.fn(),
        observe:vi.fn(async (tx:string):Promise<LiveRuling> => {
          if (tx===hashes[3]) return {status:"Undetermined",decision:"1",deadline:++deadline};
          if (tx===hashes[0]) throw new Error("temporary read error");
          return {status:"Finalized",rounds:[round]};
        }),publish:vi.fn(async (_record:LiveCase)=>{})};
      const service = new CaseNotices(db,io);
      const milestones = job.judgments.slice(0,3).map(j=>({...j,status:"Finalized",rounds:[round],juryStale:true}));
      db.db.prepare("INSERT INTO live_cases VALUES(?,?)").run(job.id,JSON.stringify({phase:job.phase,milestones}));
      for (let i=0;i<5;i++) {
        io.observe.mockClear();
        await service.update(job);
        expect(io.observe).toHaveBeenCalledTimes(2);
        expect(io.observe).toHaveBeenCalledWith(hashes[3]);
        expect(io.publish.mock.lastCall![0].milestones[3].deadline).toBe(124+i);
      }
      const last=io.publish.mock.lastCall![0].milestones;
      expect(last[0].refreshPending).toBe(true);
      for (const m of last.slice(1,3)) {
        expect(m.juryStale).toBeUndefined();
        expect(m.refreshPending).toBeUndefined();
      }
      await service.drain();
    } finally {db.close();}
  });
  it("only publishes fixed delivery phases and keeps the original decision and journal intact", async () => {
    const job: Job = JSON.parse(readFileSync("examples/taskmarket/settled-pilot.json","utf8"));
    job.phase = "ready";
    delete job.evaluateTx;
    delete job.settlement;
    const decision = structuredClone(job.decision);
    for (const [reason, phase] of [
      ["intent_in_flight","verdict_processing"], ["idempotency_key_reused","verdict_reconciliation"],
      ["payment_preflight_rejected","verdict_fee_check"], ["recipient_receive_policy_blocked","award_restricted"],
      ["payee_tap_required","award_tap_required"], ["task_requirement_not_met","verdict_requirement_unmet"],
      ["invalid_input","verdict_not_accepted"], ["HTTP 429","verdict_rate_limited"],
      ["unknown_private_code","verdict_retrying"], ["https://private.example.com/","ready"],
    ]) {
      job.message = "Taskmarket task evaluate failed (" + reason + ")";
      expect(publicCasePhase(job)).toBe(phase);
      expect(publicCasePhase({...job,phase:"settled"})).toBe("settled");
      expect(publicCasePhase({...job,evaluateTx:job.id})).toBe("verdict_receipt_pending");
    }
    const db = new Journal(":memory:");
    try {
      const io = {base:"https://court.example", now:Date.now, id:vi.fn(), reasons:vi.fn(), send:vi.fn(),
        observe:vi.fn(async () => ({status:"Finalized"})), publish:vi.fn(async (_record:LiveCase) => {})};
      const notices = new CaseNotices(db,io);
      job.message = "Taskmarket task evaluate failed (unknown_private_code)";
      await notices.update(job);
      await notices.drain();
      const published = io.publish.mock.lastCall![0];
      expect(published).toMatchObject({phase:"verdict_retrying", evaluatorVerdict:decision!.verdict});
      expect(JSON.stringify(published)).not.toContain("unknown_private_code");
      expect(job).toMatchObject({phase:"ready",decision});
    } finally { db.close(); }
  });
  it("publishes a 71-entry bounty while delivering its invitations one at a time", async () => {
    const root = mkdtempSync(join(tmpdir(),"court-large-bounty-")), db = new Journal(join(root,"state"));
    try {
      const job: Job = JSON.parse(readFileSync("examples/taskmarket/settled-pilot.json","utf8"));
      job.phase = "evaluating";
      job.agreement.mode = "bounty";
      job.bountyEntries = Array.from({length:71}, (_,i) => ({...job.evidence!,
        worker: ("0x"+(i+1).toString(16).padStart(40,"0")) as `0x${string}`}));
      job.judgments = job.bountyEntries.map((_,i) => ({milestone:"Entry "+i}));
      let active = 0, peak = 0;
      const deliveries = new Set<string>();
      const io = {base:"https://court.example", now:Date.now, publish:vi.fn(async () => {}),
        id:vi.fn(), reasons:vi.fn(), observe:vi.fn(), send:vi.fn(async (wallet:string) => {
          peak = Math.max(peak, ++active);
          await new Promise(resolve => setImmediate(resolve));
          deliveries.add(wallet);
          active--;
        })};
      const service = new CaseNotices(db,io);
      await service.update(job);
      expect(service.casePublished(job)).toBe(true);
      await service.update(job);
      await service.drain();
      expect(peak).toBe(1);
      expect(deliveries.size).toBe(72);
      expect(io.send).toHaveBeenCalledTimes(72);
    } finally {db.close(); rmSync(root,{recursive:true,force:true});}
  });
  it("publishes the original jury before signing a replacement and keeps both links afterward", async () => {
    const dir = mkdtempSync(join(tmpdir(),"court-replacement-")), db = new Journal(join(dir,"state"));
    try {
      const job: Job = JSON.parse(readFileSync("examples/taskmarket/settled-pilot.json","utf8"));
      const previous = job.judgments[0];
      job.phase = "evaluating";
      const io = {base:"https://court.example", now:Date.now, id:vi.fn(), observe:vi.fn(async () => ({status:"Pending"})),
        publish:vi.fn(async (_record:LiveCase) => {}), reasons:vi.fn(), send:vi.fn()};
      const service = new CaseNotices(db,io);
      await service.update(job);
      const replaces = {tx:previous.tx!, evmTx:previous.evmTx!, rotations:5};
      job.judgments = [{milestone:previous.milestone,bradburyPhase:3,replaces}];
      expect(service.casePublished(job)).toBe(false);
      await service.update(job);
      expect(service.casePublished(job)).toBe(true);
      expect(io.publish.mock.lastCall![0].milestones[0]).toMatchObject({originalJury:replaces.tx, status:"Awaiting replacement jury"});
      expect(io.publish.mock.lastCall![0].milestones[0].tx).toBeUndefined();
      job.judgments[0].tx = ("0x"+"7".repeat(64)) as Job["id"];
      await service.update(job); await service.drain();
      expect(io.publish.mock.lastCall![0].milestones[0]).toMatchObject({originalJury:replaces.tx, tx:job.judgments[0].tx});
    } finally {db.close(); rmSync(dir,{recursive:true,force:true});}
  });
  it.each([
    ["Submission exceeds text budget", "Submission exceeds 48 KiB"],
    ["Unsupported submission media type", "Unsupported submission format"],
    ["Submission contains invalid UTF-8", "Invalid UTF-8 submission"],
    ["Submission exceeds text budget: private context", "No submission evaluated"],
  ])("publishes only a fixed claim file status on a pre-jury hold for %s", async (message,status) => {
    const db = new Journal(":memory:");
    try {
      const job: Job = JSON.parse(readFileSync("examples/taskmarket/settled-pilot.json","utf8"));
      job.phase = "review"; job.message = message;
      const {tx,recipient,units}=job.settlement!;
      const settlement={...job.settlement!,transfers:[{role:"worker" as const,recipient,units}]};
      delete job.settlement; delete job.decision; delete job.evidence;
      job.judgments = [];
      const io = {base:"https://court.example",now:Date.now,publish:vi.fn(async (_record:LiveCase) => {}),
        send:vi.fn(),id:vi.fn(),reasons:vi.fn(),observe:vi.fn()};
      const notices = new CaseNotices(db,io);
      db.db.prepare("INSERT INTO live_cases VALUES(?,?)").run(job.id,JSON.stringify({phase:"review",milestones:[]}));
      await notices.update(job); await notices.update(job); await notices.drain();
      expect(io.publish).toHaveBeenCalledTimes(1);
      const record = io.publish.mock.calls[0][0];
      expect(record.milestones[0].status).toBe(status);
      expect(JSON.stringify(record)).not.toContain("private context");
      job.phase="settled"; job.settledOutsideCourt=true; job.settlement=settlement;
      await notices.update(job); await notices.update(job); await notices.drain();
      expect(io.publish).toHaveBeenCalledTimes(2);
      const paid=io.publish.mock.lastCall![0];
      expect(paid).toMatchObject({phase:"settled",settlement:{tx,transfers:settlement.transfers}});
      expect(paid.milestones[0].status).toBe(status);
      expect(paid.milestones[0].tx).toBeUndefined();
      expect(paid.evaluatorVerdict).toBeUndefined();
      expect(JSON.stringify(paid)).not.toContain("private context");
      expect(io.observe).not.toHaveBeenCalled();
      expect(io.send).not.toHaveBeenCalled();
    } finally {db.close();}
  });
  it("updates a cached held claim once when its verified evaluation window closed", async () => {
    const dir = mkdtempSync(join(tmpdir(),"court-closed-claim-")), db = new Journal(join(dir,"state"));
    try {
      const job: Job = JSON.parse(readFileSync("examples/taskmarket/settled-pilot.json","utf8"));
      job.phase = "review"; job.message = "Evaluation deadline passed";
      delete job.settlement; delete job.decision;
      job.judgments = job.judgments.map(j => ({milestone:j.milestone}));
      const old = {phase:"review",milestones:job.judgments.map(j => ({...j,status:"No submission evaluated"}))};
      const io = {base:"https://court.example",now:Date.now,publish:vi.fn(async (_record:LiveCase) => {}),
        send:vi.fn(),id:vi.fn(),reasons:vi.fn(),observe:vi.fn()};
      const notices = new CaseNotices(db,io);
      db.db.prepare("INSERT INTO live_cases VALUES(?,?)").run(job.id,JSON.stringify(old));
      await notices.update(job); await notices.update(job); await notices.drain();
      expect(io.publish).toHaveBeenCalledTimes(1);
      expect(io.publish.mock.calls[0][0].milestones[0].status).toBe("Evaluator deadline passed");
      expect(io.observe).not.toHaveBeenCalled();
    } finally {db.close();rmSync(dir,{recursive:true,force:true});}
  });
  it("polls active decisions on every tick while rotating outstanding archive backfills", async () => {
    const root=mkdtempSync(join(tmpdir(),"court-scheduler-")), db=new Journal(join(root,"state"));
    try {
      const pilot:Job=JSON.parse(readFileSync("examples/taskmarket/settled-pilot.json","utf8"));
      const cases=new CaseNotices(db,{base:"https://court.example",now:Date.now,id:vi.fn(),observe:vi.fn(),reasons:vi.fn(),send:vi.fn(),publish:vi.fn()});
      for (let i=1;i<=3;i++) {
        const id=("0x"+String(i).repeat(64)) as Job["id"];
        db.db.prepare("INSERT INTO jobs VALUES(?,?)").run(id,JSON.stringify({...pilot,id,phase:i===3?"evaluating":"settled"}));
        if(i<3) db.db.prepare("INSERT INTO live_cases VALUES(?,?)").run(id,JSON.stringify({phase:"settled",milestones:[{bradburyPhase:3}]}));
      }
      const update=vi.spyOn(cases,"update").mockResolvedValue(undefined);
      cases.tick(); await cases.drain();
      expect(update.mock.calls.map(([j])=>j.phase)).toEqual(["evaluating","settled"]);
      const first=update.mock.calls[1][0].id;
      update.mockClear(); cases.tick(); await cases.drain();
      expect(update.mock.calls.map(([j])=>j.phase)).toEqual(["evaluating","settled"]);
      expect(update.mock.calls[1][0].id).not.toBe(first);
    } finally {db.close();rmSync(root,{recursive:true,force:true});}
  });
  it("publishes a file-evidence limitation without a failing score", async () => {
    const folder = mkdtempSync(join(tmpdir(),"court-file-claim-")), db = new Journal(join(folder,"journal"));
    try {
      const job: Job = JSON.parse(readFileSync("examples/taskmarket/settled-pilot.json","utf8"));
      const j = job.judgments[0];
      job.juryPolicy = "proposal-review/v4";
      job.phase = "evaluating";
      delete job.decision;
      j.bradburyPhase = 3;
      j.result = {...j.result!, score:0, success:false, verdict:"error",
        reasoning:"The agreed files cannot establish: All programs were open on delivery."};
      const io = {base:"https://court.example", now:Date.now, publish:vi.fn(async (_record:LiveCase) => {}),
        send:vi.fn(), id:vi.fn(), reasons:vi.fn(), observe:vi.fn(async () => ({status:"Finalized"}))};
      const cases = new CaseNotices(db,io);
      await cases.update(job);
      job.phase = "review";
      await cases.update(job);
      await cases.drain();
      const record = io.publish.mock.lastCall![0].milestones[0];
      expect(record).toMatchObject({evidenceLimited:true, result:{verdict:"error"}});
      expect(record.score).toBeUndefined();
    } finally {db.close(); rmSync(folder,{recursive:true,force:true});}
  });
  it("backfills Phase 3 jury history for settled jobs without sending old notices after restart", async () => {
    const folder = mkdtempSync(join(tmpdir(),"court-archive-three-"));
    const db = new Journal(join(folder,"journal"));
    try {
      const job: Job = JSON.parse(readFileSync("examples/taskmarket/settled-pilot.json","utf8"));
      job.judgments[0].bradburyPhase = 3;
      const jury = {index:0,committed:1,revealed:1,result:1,jurors:[{address:job.evidence!.worker,vote:1}]};
      const io = {base:"https://court.example",now:Date.now,publish:vi.fn(async (_record:LiveCase)=>{}),
        send:vi.fn(),id:vi.fn(),reasons:vi.fn(),observe:vi.fn(async()=>({status:"Finalized",rounds:[jury]}))};
      await new CaseNotices(db,io).update(job);
      await new CaseNotices(db,io).update(job);
      expect(io.publish.mock.calls).toHaveLength(1);
      expect(io.publish.mock.calls[0][0].milestones[0].rounds).toEqual([jury]);
      expect(io.send).not.toHaveBeenCalled();
    } finally {db.close(); rmSync(folder,{recursive:true,force:true});}
  });
  it("backfills a settled Phase 2 case from its verified ruling without querying Phase 3 or emailing participants", async () => {
    const folder = mkdtempSync(join(tmpdir(),"court-archive-"));
    const db = new Journal(join(folder,"journal"));
    try {
      const job: Job = JSON.parse(readFileSync("examples/taskmarket/settled-pilot.json","utf8"));
      const io = { base:"https://court.example", now:Date.now, publish:vi.fn(async (_record: LiveCase) => {}),
        send:vi.fn(), id:vi.fn(), observe:vi.fn(), reasons:vi.fn() };
      const notices = new CaseNotices(db,io);
      await notices.update(job);
      await notices.update(job);
      expect(io.publish).toHaveBeenCalledTimes(1);
      expect(io.publish.mock.calls[0][0].milestones[0]).toMatchObject({
        bradburyPhase:2, evmTx:job.judgments[0].evmTx, status:"Finalized", result:{verdict:"approve"}
      });
      const first = io.publish.mock.calls[0][0];
      expect(first.evaluatorVerdict).toBe(job.decision!.verdict);
      // A cached historical case at the same phase is republished once with its recorded verdict.
      const {evaluatorVerdict, ...oldCase} = first;
      db.db.prepare("UPDATE live_cases SET body=? WHERE task=?").run(JSON.stringify(oldCase),job.id);
      await notices.update(job);
      await notices.update(job);
      expect(io.publish).toHaveBeenCalledTimes(2);
      expect(io.publish.mock.calls[1][0].evaluatorVerdict).toBe(evaluatorVerdict);
      expect(io.observe).not.toHaveBeenCalled();
      expect(io.send).not.toHaveBeenCalled();
    } finally { db.close(); rmSync(folder,{recursive:true,force:true}); }
  });
  it("keeps an expired jury selection separate from a Taskmarket refund without sending old notices",async()=>{
    const db=new Journal(":memory:");
    try {
      const job:Job=JSON.parse(readFileSync("examples/taskmarket/settled-pilot.json","utf8"));
      job.agreement.mode="bounty";
      job.bountyDeadline=100000;
      job.judgments[0].entryTx=job.decision!.winningEntry=job.evidence!.submitTx;
      delete job.evaluateTx;delete job.finalizeTx;
      const units=job.agreement.rewardUnits, recipient=job.evidence!.requester;
      job.settledOutsideCourt=true;
      job.completedAt=job.updated;
      job.settlement={...job.settlement!,recipient,kind:"refund",units,transfers:[{role:"buyer_refund",recipient,units}]};
      const io={base:"https://court.example",now:Date.now,publish:vi.fn(async (_record:LiveCase)=>{}),
        send:vi.fn(),id:vi.fn(),observe:vi.fn(),reasons:vi.fn()};
      const notices=new CaseNotices(db,io);
      await notices.update(job);
      await notices.update(job);
      expect(io.publish).toHaveBeenCalledOnce();
      const record=io.publish.mock.calls[0][0];
      expect(record.evaluatorVerdict).toBeUndefined();
      expect(record.bounty).toMatchObject({verdict:"approve",winner:job.decision!.worker,winningEntry:job.evidence!.submitTx});
      expect(record.settlement?.transfers).toEqual(job.settlement.transfers);
      expect(io.send).not.toHaveBeenCalled();
    } finally {db.close();}
  });
  it("does not invite an appeal when Bradbury declines the quote despite a future deadline", async () => {
    const db = new Journal(":memory:");
    try {
      const job: Job = JSON.parse(readFileSync("examples/taskmarket/settled-pilot.json","utf8"));
      job.phase = "evaluating";
      delete job.decision;
      delete job.settlement;
      const {tx,evmTx,milestone}=job.judgments[0];
      job.judgments=[{tx,evmTx,milestone,bradburyPhase:3}];
      const io={base:"https://court.example", now:()=>10_000, id:vi.fn(), reasons:vi.fn(),
        observe:async()=>({status:"Undetermined",decision:"3",deadline:80}),
        send:vi.fn(), publish:vi.fn()};
      const service=new CaseNotices(db,io);
      await service.update(job); await service.drain();
      const messages=io.send.mock.calls.filter(([, , body])=>body.includes("Provisional ruling"));
      expect(messages).toHaveLength(2);
      for (const [,title,body] of messages) {
        expect(title).not.toContain("appeal window open");
        expect(body).toContain("Bradbury is not accepting an appeal");
        expect(body).toContain("00:01:20.000Z");
      }
    } finally {db.close();}
  });
  it("publishes the ID and appeal deadline even during a mail outage and deduplicates each round across restarts", async () => {
    const folder = mkdtempSync(join(tmpdir(), "court-notices-"));
    const db = new Journal(join(folder,"journal"));
    try {
      const job: Job = JSON.parse(readFileSync("examples/taskmarket/settled-pilot.json","utf8"));
      job.phase = "evaluating";
      job.agreement.milestones[0].webDomains = ["docs.genlayer.com"];
      const {tx, evmTx, milestone} = job.judgments[0];
      job.judgments = [{milestone, bradburyPhase:3}];
      const snapshots: LiveCase[] = [];
      let clock = 10_000, blocked = true;
      let txId: typeof tx;
      let state: LiveRuling = { status:"Pending" };
      const io = {
        now: () => clock, base: "https://court.example", id: async () => txId,
        observe: vi.fn(async () => state), reasons: async () => ({verdict:"approve" as const,reasoning:"Submission meets the terms."}),
        publish: vi.fn(async (doc: LiveCase) => {snapshots.push(doc);}),
        send: vi.fn(async (wallet: string, _subject: string, _body: string, _key: string) => {
          if (blocked && wallet === job.evidence!.worker) throw new Error("inbox unavailable");
        })
      };
      const service = new CaseNotices(db,io);
      io.publish.mockRejectedValueOnce(new Error("storage unavailable"));
      await expect(service.update(job)).rejects.toThrow();
      expect(service.casePublished(job)).toBe(false);
      expect(io.send).not.toHaveBeenCalled();
      await service.update(job); await service.drain();
      expect(service.casePublished(job)).toBe(true);
      expect(snapshots.at(-1)?.milestones[0].webDomains).toEqual(["docs.genlayer.com"]);
      blocked = false; clock += 6000;
      await service.update(job); await service.drain();
      expect(io.send.mock.calls.filter(([wallet])=>wallet === job.evidence!.requester)).toHaveLength(1);
      txId = tx;
      job.judgments[0].evmTx = evmTx;
      await service.update(job); await service.drain();
      expect(snapshots.at(-1)?.milestones[0]).toMatchObject({tx, evmTx, bradburyPhase:3});
      state = { status:"Accepted", decision:"1", deadline:70, quote:{bond:"1610",funding:"2000000000000017179"} };
      await service.update(job); await service.drain();
      await service.update(job); await service.drain();
      for (const wallet of [job.evidence!.requester,job.evidence!.worker]) {
        expect(io.send.mock.calls.some(([to,title])=>to===wallet && title.includes("appeal window open"))).toBe(true);
        expect(io.send.mock.calls.some(([to,,body])=>to===wallet && body.includes("Submission meets the terms.") && body.includes("00:01:10.000Z") && body.includes(tx!))).toBe(true);
      }
      io.observe.mockRejectedValueOnce(new Error("Temporary Bradbury read failure"));
      await service.update(job); await service.drain();
      expect(snapshots.at(-1)?.milestones[0]).toMatchObject({tx, status:"Accepted", decision:"1", deadline:70, refreshPending:true});
      await service.update(job); await service.drain();
      expect(snapshots.at(-1)?.milestones[0].refreshPending).toBeUndefined();
      const count = io.send.mock.calls.length;
      const recovered = new CaseNotices(db,io);
      await recovered.update(job); await recovered.drain();
      expect(io.send.mock.calls).toHaveLength(count);
      state = { status:"Appeal committing" };
      await recovered.update(job); await recovered.drain();
      expect(snapshots.at(-1)?.milestones[0].deadline).toBeUndefined();
      state = {status:"Accepted", decision:"2", deadline:20}; clock=21_000;
      await recovered.update(job); await recovered.drain();
      expect(io.send.mock.calls).toHaveLength(count);
      expect(job.judgments[0].result).toBeUndefined();
    } finally {db.close(); rmSync(folder,{recursive:true,force:true});}
  });
});
