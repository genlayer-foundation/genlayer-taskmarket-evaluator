import {afterEach, expect, it, vi} from "vitest";

const hash = n => "0x" + n.repeat(64);
const identity = {network:"tempo-mainnet", id:hash("1")};
const final = {milestone:"Delivery", tx:hash("2"), status:"Finalized", bradburyPhase:3,
  rounds:[{index:0, jurors:[], committed:0, revealed:0, result:2}]};
function element(tag) {
  return {tag, dataset:{}, children:[], append(...nodes) {this.children.push(...nodes);},
    replaceChildren() {this.children=[];}, querySelectorAll() {return [];},
    createTHead:()=>({insertRow:()=>element("tr")}), createTBody:()=>({})};
}

async function openCase(record) {
  vi.useFakeTimers();
  const roots = {"#status":element("p"), "#milestones":element("div"), "#task":element("a")};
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
  return {status:roots["#status"],list:roots["#milestones"],read};
}
afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();vi.resetModules();});

it("states file limits while awaiting bounty entries and clears the note when judging starts",async()=>{
  const record={phase:"tracked",bounty:{},milestones:[{milestone:"Prize",status:"Awaiting close of entries"}]};
  const {status,list}=await openCase(record);
  expect(status.textContent).toBe("Awaiting close of entries");
  expect(JSON.stringify(list)).toContain("48 KiB");
  expect(JSON.stringify(list)).toContain("cannot inspect images");
  record.phase="evaluating";
  record.milestones=[{...final,status:"Proposing"}];
  await vi.advanceTimersByTimeAsync(1000);
  expect(JSON.stringify(list)).not.toContain("48 KiB");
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
});

it("distinguishes a finalized evidence limitation from a rejection or an unpaid award",async()=>{
  const {status,list}=await openCase({phase:"review",milestones:[{...final,
    result:{verdict:"error",reasoning:"Evidence unavailable. Only the title was readable."}}]});
  expect(status.textContent).toContain("Insufficient evidence");
  expect(JSON.stringify(list)).toContain("Internet Court issued no payment verdict");
  expect(JSON.stringify(list)).not.toMatch(/Verified transfers|will retry/);
});

it("shows a verified external expiry refund without turning it into a jury rejection",async()=>{
  const record={phase:"settled",bounty:{deadline:Date.now()-1},milestones:[final],
    settlement:{tx:hash("3"),transfers:[{role:"buyer_refund",recipient:"0x"+"4".repeat(40),units:"2000000"}]}};
  const {status,list}=await openCase(record);
  expect(status.textContent).toBe("Buyer refunded on Taskmarket · No payment verdict");
  expect(JSON.stringify(list)).toContain("Buyer refund · 2 OUSD");
  expect(JSON.stringify(list)).not.toMatch(/worker payout|rejected the delivery|Check Taskmarket for/);
});

it("keeps polling immediately for incomplete jury history or a live decision",async()=>{
  const record={phase:"review",milestones:[{...final,juryStale:true}]};
  const {read}=await openCase(record);
  await vi.advanceTimersByTimeAsync(1000);
  record.milestones=[{...final,status:"Accepted",decision:"1"}];
  await vi.advanceTimersByTimeAsync(2000);
  expect(read).toHaveBeenCalledTimes(4);
});
