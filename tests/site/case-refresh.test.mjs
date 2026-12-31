import {afterEach, expect, it, vi} from "vitest";

const hash = n => "0x" + n.repeat(64);
const identity = {network:"tempo-mainnet", id:hash("1")};
const final = {milestone:"Delivery", tx:hash("2"), status:"Finalized", bradburyPhase:3,
  rounds:[{index:0, jurors:[], committed:0, revealed:0, result:2}]};
function element(tag) {
  return {tag, dataset:{}, children:[], setAttribute(name,value) {this[name]=value;}, append(...nodes) {this.children.push(...nodes);},
    replaceChildren() {this.children=[];}, querySelectorAll() {return [];},
    createTHead:()=>({insertRow:()=>element("tr")}), createTBody:()=>({})};
}

async function openCase(record) {
  vi.useFakeTimers();
  const roots = {"#status":element("p"), "#milestones":element("div"), "#task":element("a"), ".case-guide":element("section")};
  const doc = new EventTarget();
  doc.querySelector = selector => roots[selector];
  doc.createElement = element;
  doc.hidden = false;
  vi.stubGlobal("document",doc);
  vi.stubGlobal("location",{search:"?network=tempo-mainnet&task=" + identity.id});
  const read=vi.fn(async()=>({ok:true,headers:{get:()=>new Date().toUTCString()},
    json:async()=>({...identity,...record})}));
  vi.stubGlobal("fetch",read);
  await import("../../site/assets/case.mjs");
  await vi.advanceTimersByTimeAsync(0);
  return {status:roots["#status"],list:roots["#milestones"],guide:roots[".case-guide"],read};
}
afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();vi.resetModules();});

it("keeps the recorded deadline without offering commands when Bradbury declines an appeal",async()=>{
  const m={milestone:"Delivery",tx:hash("2"),status:"Accepted",bradburyPhase:3,decision:"3",deadline:Math.floor(Date.now()/1000)+600};
  const {list}=await openCase({phase:"evaluating",milestones:[m]});
  expect(JSON.stringify(list)).toContain("Bradbury is not accepting an appeal");
  expect(JSON.stringify(list)).toContain(new Date(m.deadline*1000).toISOString().slice(0,10));
  expect(JSON.stringify(list)).not.toContain("genlayer appeal ");
  m.quoteStale=true;
  await vi.advanceTimersByTimeAsync(1000);
  expect(JSON.stringify(list)).toContain("Waiting for a verified Bradbury appeal quote");
  expect(JSON.stringify(list)).not.toContain("Bradbury is not accepting an appeal");
  expect(JSON.stringify(list)).toContain("genlayer appeal ");
  vi.stubGlobal("window",{});
  delete m.quoteStale;
  m.quote={bond:"1610",funding:"2000000000000017179"};
  await vi.advanceTimersByTimeAsync(1000);
  expect(JSON.stringify(list)).toContain("Challenge decision 3");
  expect(JSON.stringify(list)).not.toContain("Waiting for a verified Bradbury appeal quote");
  delete m.quote;
  await vi.advanceTimersByTimeAsync(1000);
  expect(JSON.stringify(list)).not.toContain("Challenge decision 3");
  expect(JSON.stringify(list)).toContain("Bradbury is not accepting an appeal");
});

it("states file limits while awaiting bounty entries and clears the note when judging starts",async()=>{
  const record={phase:"tracked",bounty:{},milestones:[{milestone:"Prize",status:"Awaiting close of entries"}]};
  const {status,list}=await openCase(record);
  expect(status.textContent).toBe("Awaiting close of entries");
  expect(JSON.stringify(list)).toContain("48 KiB");
  expect(JSON.stringify(list)).toContain("cannot inspect images");
  expect(JSON.stringify(list)).toContain("six pages");
  record.milestones[0].status="Awaiting close of entries · still images accepted";
  await vi.advanceTimersByTimeAsync(1000);
  expect(status.textContent).toBe("Awaiting close of entries");
  expect(JSON.stringify(list)).toContain("PNG, JPEG or WebP");
  expect(JSON.stringify(list)).toContain("GIFs");
  expect(JSON.stringify(list)).not.toContain("cannot inspect images");
  record.milestones[0].status="Verifying entries";
  await vi.advanceTimersByTimeAsync(1000);
  expect(status.textContent).toBe("Verifying entries");
  expect(JSON.stringify(list)).not.toContain("48 KiB");
  record.phase="evaluating";
  record.milestones=[{...final,status:"Proposing"}];
  await vi.advanceTimersByTimeAsync(1000);
  expect(JSON.stringify(list)).not.toContain("48 KiB");
  expect(JSON.stringify(list)).not.toContain("six pages");
});

it("shows a later Taskmarket payment on the open claim without attributing it to the jury",async()=>{
  const record={phase:"review",milestones:[final]};
  const {status,list,read}=await openCase(record);
  expect(status.textContent).toBe("Evaluation paused");
  document.hidden=true;
  await vi.advanceTimersByTimeAsync(65_000);
  expect(read).toHaveBeenCalledTimes(1);
  record.phase="settled";
  record.settlement={tx:hash("3"),transfers:[{role:"worker",recipient:"0x"+"4".repeat(40),units:"1000000"}]};
  document.hidden=false;
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(0);
  expect(status.textContent).toBe("Worker paid on Taskmarket · No payment verdict");
  expect(JSON.stringify(list)).toContain("Worker payment · 1 OUSD");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(read).toHaveBeenCalledTimes(2);
});

it("offers no appeal or transaction for a file hold and restores the guide if judging starts",async()=>{
  const record={phase:"review",milestones:[{milestone:"Delivery",status:"Unsupported submission format"}]};
  const {status,list,guide,read}=await openCase(record);
  expect(status.textContent).toBe("No payment verdict");
  expect(guide.hidden).toBe(true);
  expect(JSON.stringify(list)).toContain("no ruling to appeal");
  read.mockRejectedValueOnce(new Error("offline"));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(status.textContent).toContain("Check Taskmarket");
  expect(status.textContent).not.toContain("Bradbury");
  expect(guide.hidden).toBe(true);
  record.phase="evaluating";
  record.milestones=[{...final,status:"Proposing"}];
  await vi.advanceTimersByTimeAsync(1000);
  expect(guide.hidden).toBe(false);
  expect(JSON.stringify(list)).not.toContain("no ruling to appeal");
});

it("updates a claim held before judging with its independent payment and keeps the file limit visible",async()=>{
  const record={phase:"review",milestones:[{milestone:"Delivery",status:"Submission exceeds 48 KiB"}]};
  const {status,list,read}=await openCase(record);
  expect(JSON.stringify(list)).toContain("No jury started");
  record.phase="settled";
  record.settlement={tx:hash("3"),transfers:[{role:"worker",recipient:"0x"+"4".repeat(40),units:"1000000"}]};
  await vi.advanceTimersByTimeAsync(30_000);
  expect(status.textContent).toBe("Worker paid on Taskmarket · No payment verdict");
  expect(JSON.stringify(list)).toContain("Worker payment · 1 OUSD");
  expect(JSON.stringify(list)).toContain("Submission exceeds 48 KiB");
  expect(JSON.stringify(list)).not.toContain("Check Taskmarket for available actions");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(read).toHaveBeenCalledTimes(2);
});

it("rechecks a held bounty across its cutoff and shows a later external payment without a jury verdict",async()=>{
  const record={phase:"review",bounty:{deadline:Date.now()+10_000},milestones:[{...final,originalJury:hash("5")}]};
  const {status,list,read}=await openCase(record);
  expect(status.textContent).toBe("No payment verdict");
  await vi.advanceTimersByTimeAsync(30_000);
  expect(status.textContent).toBe("Evaluator deadline passed");
  expect(JSON.stringify(list)).not.toContain("Verified transfers");
  expect(read).toHaveBeenCalledTimes(2);
  record.phase="settled";
  record.settlement={tx:hash("3"),transfers:[{role:"worker",recipient:"0x"+"4".repeat(40),units:"1000000"}]};
  await vi.advanceTimersByTimeAsync(30_000);
  expect(status.textContent).toBe("Worker paid on Taskmarket · No payment verdict");
  expect(JSON.stringify(list)).toContain("Worker payment · 1 OUSD");
  expect(JSON.stringify(list)).not.toContain("Jury selection");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(read).toHaveBeenCalledTimes(3);
});

it("keeps the jury selection visible when Taskmarket closes the verdict window before accepting the award",async()=>{
  const winner="0x"+"7".repeat(40), entryTx=hash("6");
  const record={phase:"award_tap_required",evaluatorVerdict:"approve",
    bounty:{deadline:Date.now()+10_000,verdict:"approve",winner,winningEntry:entryTx},
    milestones:[{...final,entryTx,score:100,result:{verdict:"approve",reasoning:"Meets the brief"}}]};
  const {status,list,read}=await openCase(record);
  expect(status.textContent).toContain("Approved");
  expect(JSON.stringify(list)).toContain("TAP Verified");
  record.phase="window_closed";
  await vi.advanceTimersByTimeAsync(15_000);
  expect(status.textContent).toBe("Evaluator deadline passed");
  const details=JSON.stringify(list);
  expect(details).toContain("Jury decision · Approved");
  expect(details).toContain("Jury selection · "+winner);
  expect(details).toContain("Selected entry · verify submission");
  expect(details).not.toMatch(/Winning worker|Winning entry|will retry|Verified transfers/);
  const calls=read.mock.calls.length;
  await vi.advanceTimersByTimeAsync(30_000);
  expect(read).toHaveBeenCalledTimes(calls);
  record.phase="settled";
  delete record.evaluatorVerdict;
  record.settlement={tx:hash("3"),transfers:[{role:"buyer_refund",recipient:"0x"+"4".repeat(40),units:"1500000"}]};
  await vi.advanceTimersByTimeAsync(300_000);
  expect(status.textContent).toBe("Buyer refunded on Taskmarket · No payment verdict");
  const updated=JSON.stringify(list);
  expect(updated).toContain("Jury decision · Approved");
  expect(updated).toContain("Jury selection · "+winner);
  expect(updated).toContain("Buyer refund · 1.5 OUSD");
  expect(updated).not.toMatch(/Worker payment|will retry|Check Taskmarket for the current escrow/);
  await vi.advanceTimersByTimeAsync(300_000);
  expect(read).toHaveBeenCalledTimes(calls+1);
});

it("distinguishes a finalized evidence limitation from a rejection or an unpaid award",async()=>{
  const {status,list}=await openCase({phase:"review",milestones:[{...final,
    result:{verdict:"error",reasoning:"Evidence unavailable. Only the title was readable."}}]});
  expect(status.textContent).toContain("Insufficient evidence");
  expect(JSON.stringify(list)).toContain("Internet Court issued no payment verdict");
  expect(JSON.stringify(list)).not.toMatch(/Verified transfers|will retry/);
});

it("identifies a different recipient when Taskmarket pays after a jury selection timed out",async()=>{
  const winner="0x"+"7".repeat(40), paid="0x"+"8".repeat(40);
  const record={phase:"settled",bounty:{verdict:"approve",winner,winningEntry:hash("6")},
    milestones:[{...final,entryTx:hash("6"),score:100,result:{verdict:"approve",reasoning:"Meets the brief"}}],
    settlement:{tx:hash("3"),transfers:[{role:"worker",recipient:paid,units:"1000000"}]}};
  const {status,list}=await openCase(record);
  expect(status.textContent).toBe("Worker paid on Taskmarket · No payment verdict");
  const text=JSON.stringify(list);
  expect(text).toContain("Jury decision · Approved");
  expect(text).toContain("Jury selection · "+winner);
  expect(text).toContain("Taskmarket paid a different entrant");
  expect(text).toContain("Worker payment · 1 OUSD · "+paid);
  expect(text).not.toMatch(/will retry|Check Taskmarket for the current escrow/);
});

it("shows a verified external expiry refund without turning it into a jury rejection",async()=>{
  const record={phase:"settled",bounty:{deadline:Date.now()-1},milestones:[final],
    settlement:{tx:hash("3"),transfers:[{role:"buyer_refund",recipient:"0x"+"4".repeat(40),units:"2000000"}]}};
  const {status,list}=await openCase(record);
  expect(status.textContent).toBe("Buyer refunded on Taskmarket · No payment verdict");
  expect(JSON.stringify(list)).toContain("Buyer refund · 2 OUSD");
  expect(JSON.stringify(list)).not.toMatch(/worker payout|rejected the delivery|Check Taskmarket for/);
});

it("links a large bounty's archived roster without losing decisions or polling a completed case",async()=>{
  const m={...final,entryTx:hash("7"),rounds:[],score:97,decision:"2",deadline:456,result:{verdict:"approve",reasoning:"Meets the brief"},
    history:[{decision:"1",status:"Undetermined",deadline:123},{decision:"2",status:"Finalized",deadline:456}]};
  const {list,read}=await openCase({phase:"settled",bounty:{verdict:"approve"},milestones:[m]});
  const text=JSON.stringify(list);
  expect(text).toContain("roster and votes");
  expect(text).toContain("https://scan.bradbury.genlayer.com/tx/"+m.tx);
  expect(text).toContain("Observed decisions (2)");
  expect(text).toContain("97/100");
  expect(text.match(/Meets the brief/g)).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(5000);
  expect(read).toHaveBeenCalledTimes(1);
});

it("keeps polling immediately for incomplete jury history or a live decision",async()=>{
  const record={phase:"review",milestones:[{...final,juryStale:true}]};
  const {read}=await openCase(record);
  await vi.advanceTimersByTimeAsync(1000);
  record.milestones=[{...final,status:"Accepted",decision:"1"}];
  await vi.advanceTimersByTimeAsync(2000);
  expect(read).toHaveBeenCalledTimes(4);
});
