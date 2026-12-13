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

it("rechecks a held bounty across the evaluator cutoff without inferring a payout",async()=>{
  const record={phase:"review",bounty:{deadline:Date.now()+10_000},milestones:[{...final,originalJury:hash("5")}]};
  const {status,list,read}=await openCase(record);
  expect(status.textContent).toBe("No payment verdict");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(status.textContent).toBe("Evaluator deadline passed");
  expect(JSON.stringify(list)).not.toContain("Verified transfers");
  expect(read).toHaveBeenCalledTimes(2);
});

it("keeps polling immediately for incomplete jury history or a live decision",async()=>{
  const record={phase:"review",milestones:[{...final,juryStale:true}]};
  const {read}=await openCase(record);
  await vi.advanceTimersByTimeAsync(1000);
  record.milestones=[{...final,status:"Accepted",decision:"1"}];
  await vi.advanceTimersByTimeAsync(2000);
  expect(read).toHaveBeenCalledTimes(4);
});
