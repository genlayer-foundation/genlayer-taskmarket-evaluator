import {afterEach, expect, it, vi} from "vitest";

function element(tag) {
  return {tag, dataset:{}, children:[], elements:[], addEventListener() {},
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children=children; },
    get childElementCount() { return this.children.length; },
    querySelectorAll(tag) { return this.children.flatMap(n=>[...(n.tag===tag ? [n] : []),...n.querySelectorAll(tag)]); },
    querySelector(tag) { return this.querySelectorAll(tag)[0]; }};
}
afterEach(()=>{ vi.unstubAllGlobals(); vi.resetModules(); });

it.each(["index", "live"])("dates and orders an undelivered claim by its deadline from the %s", async source=>{
  const hash=n=>"0x"+n.repeat(64);
  const deadline="2026-12-05T16:36:05.000Z", closed=Date.parse(deadline)/1000;
  const claim={network:"tempo-mainnet",venue:"taskmarket",rulingNetwork:"bradbury-testnet",id:hash("1"),
    phase:"tracked",brief:"Earlier claim",updatedAt:"2026-12-24T20:42:46.089Z",rewardUnits:"10",
    rulings:[{milestone:"Delivery",rubric:"Read the guide",priceUnits:"10"}]};
  if(source==="index")claim.submissionClosedAt=closed;
  const live={network:claim.network,id:claim.id,phase:"tracked",submissionClosedAt:closed,
    milestones:[{milestone:"Delivery",status:"No submission received"}]};
  const paid={network:claim.network,venue:claim.venue,rulingNetwork:claim.rulingNetwork,id:hash("2"),
    completedAt:"2026-12-23T11:49:52.000Z",brief:"Recent payment",settlementTx:hash("3"),
    settlementKind:"payment",amountUnits:"10",verdict:"approve",
    rulings:[{...claim.rulings[0],tx:hash("4"),result:"approve",reason:"Passed"}]};
  const roots=new Map(["#filters","#status","#records","#retry","#clear"].map(id=>[id,element("div")]));
  vi.stubGlobal("document",{querySelector:id=>roots.get(id),createElement:element,addEventListener() {}});
  vi.stubGlobal("location",{search:""});
  const interval=vi.fn();
  vi.stubGlobal("setInterval",interval);
  vi.stubGlobal("fetch",async url=>url==="/completed.json"
    ? {ok:true,json:async()=>({version:1,evaluations:[paid],inProgress:[claim]})}
    : {ok:source==="live",json:async()=>live});
  await import("../../site/assets/explorer.mjs");
  const cards=roots.get("#records");
  await vi.waitFor(()=>expect(JSON.stringify(cards)).toContain("awaiting buyer action"));
  const dates=()=>cards.querySelectorAll("time").map(t=>t.dateTime);
  expect(dates()).toEqual([paid.completedAt,deadline]);
  expect(cards.children[1].querySelector("time").textContent).toBe("December 5, 2026");
  if(source==="live"){
    delete live.submissionClosedAt;
    live.milestones[0].status="Awaiting submission";
    await interval.mock.calls[0][0]();
    expect(dates()).toEqual([claim.updatedAt,paid.completedAt]);
    expect(cards.children[0].querySelector("h2").textContent).toBe("Awaiting submission");
  }
});

it("shows a verified claim file limit before any jury and links to the escrow",async()=>{
  const row={network:"tempo-mainnet",venue:"taskmarket",rulingNetwork:"bradbury-testnet",
    id:"0x"+"1".repeat(64),brief:"Deliver Markdown or PDF",phase:"review",rewardUnits:"1000000",updatedAt:"2026-12-15T10:00:00Z",
    rulings:[{milestone:"delivery",rubric:"Checklist",priceUnits:"1000000"}]};
  const live={network:row.network,id:row.id,phase:"review",milestones:[{milestone:"delivery",status:"Submission exceeds 48 KiB"}]};
  const roots=new Map(["#filters","#status","#records","#retry","#clear"].map(id=>[id,element("div")]));
  vi.stubGlobal("document",{querySelector:id=>roots.get(id),createElement:element,addEventListener() {}});
  vi.stubGlobal("location",{search:"?verdict=no_verdict"});
  vi.stubGlobal("setInterval",vi.fn());
  vi.stubGlobal("fetch",async url=>({ok:true,json:async()=>url==="/completed.json" ?
    {version:1,evaluations:[],inProgress:[row]} : live}));
  await import("../../site/assets/explorer.mjs");
  await vi.waitFor(()=>expect(roots.get("#status").textContent).toBe("1 record"));
  const card=JSON.stringify(roots.get("#records"));
  expect(card).toContain("48 KiB");
  expect(card).toContain("Check escrow status");
  expect(card).toContain("No payment verdict");
  expect(card).toContain("View case details");
  expect(card).not.toContain("jury record");
  expect(card).not.toMatch(/Awaiting jury|Jury review complete|Final jury decision|Rejected/);
});

it("distinguishes a failed jury's placeholder zero from a verified zero on a rejected entry",async()=>{
  const hash=n=>"0x"+n.repeat(64);
  const row={network:"tempo-mainnet",venue:"taskmarket",rulingNetwork:"bradbury-testnet",mode:"bounty",
    id:hash("1"),brief:"Summary",phase:"review",rewardUnits:"1000000",updatedAt:"2026-12-12T00:00:00Z",
    rulings:["error","reject","error","approve"].map((result,i)=>({
      milestone:"Entry "+i,rubric:"Write a summary",priceUnits:"1000000",entryTx:hash(String(i+2)),tx:hash(String(i+6)),
      result,reason:"Recorded reasoning",score:[0,0,undefined,95][i]
    }))};
  const roots=new Map(["#filters","#status","#records","#retry","#clear"].map(id=>[id,element("div")]));
  vi.stubGlobal("document",{querySelector:id=>roots.get(id),createElement:element,addEventListener() {}});
  vi.stubGlobal("location",{search:""});
  vi.stubGlobal("setInterval",vi.fn());
  vi.stubGlobal("fetch",async url=>({ok:url==="/completed.json",json:async()=>({version:1,evaluations:[],inProgress:[row]})}));
  await import("../../site/assets/explorer.mjs");
  await vi.waitFor(()=>expect(roots.get("#status").textContent).toBe("1 record"));
  const entries=roots.get("#records").querySelectorAll("li").map(item=>JSON.stringify(item));
  for (const i of [0,2]) {
    expect(entries[i]).not.toContain("Final jury score");
    expect(entries[i]).toContain("No verified score");
  }
  expect(entries[1]).toContain("Final jury score · 0/100");
  expect(entries[3]).toContain("Final jury score · 95/100");
});

it.each(["error","needs_review"])("keeps an entry's %s off an externally paid bounty's verdict and filter",async result=>{
  const h=n=>"0x"+n.repeat(64),recipient="0x"+"7".repeat(40);
  const prize={rubric:"Write a summary",priceUnits:"1000000"};
  const row={network:"tempo-mainnet",venue:"taskmarket",rulingNetwork:"bradbury-testnet",mode:"bounty",
    id:h("1"),brief:"Summary",completedAt:"2026-12-18T10:25:35Z",settledBy:"taskmarket",verdict:result,
    settlementKind:"payment",settlementTx:h("4"),amountUnits:"1000000",
    settlement:{tx:h("4"),transfers:[{role:"worker",recipient,units:"1000000"}]},
    rulings:[{...prize,milestone:"Entry 1 · "+recipient,entryTx:h("2"),tx:h("3"),result:"approve",reason:"Passed",score:90},
      {...prize,milestone:"Entry 2",entryTx:h("6"),tx:h("7"),result,reason:"Page unavailable"},
      {...prize,milestone:"Entry 3",entryTx:h("8"),tx:h("9")}]};
  const roots=new Map(["#filters","#status","#records","#retry","#clear"].map(id=>[id,element("div")]));
  vi.stubGlobal("document",{querySelector:id=>roots.get(id),createElement:element,addEventListener() {}});
  vi.stubGlobal("location",{search:"?verdict=no_verdict"});
  vi.stubGlobal("setInterval",vi.fn());
  vi.stubGlobal("fetch",async()=>({ok:true,json:async()=>({version:1,evaluations:[row]})}));
  await import("../../site/assets/explorer.mjs");
  await vi.waitFor(()=>expect(roots.get("#status").textContent).toBe("1 record"));
  const cards=roots.get("#records");
  expect(cards.querySelector("h2").textContent).toBe("No payment verdict");
  const card=JSON.stringify(cards);
  expect(card).toContain("Worker payment · 1 OUSD · "+recipient);
  expect(card).toContain("Page unavailable");
  expect(card).toContain("Final jury score · 90/100");
  expect(card).not.toContain("Jury selection");
});

it("keeps the original unscored jury alongside a verified expiry refund",async()=>{
  const hash=n=>"0x"+n.repeat(64);
  const row={network:"tempo-mainnet",venue:"taskmarket",rulingNetwork:"bradbury-testnet",mode:"bounty",
    id:hash("1"),brief:"Summary",completedAt:"2026-12-12T13:41:57Z",settledBy:"taskmarket",verdict:"error",
    settlementKind:"refund",settlementTx:hash("4"),amountUnits:"2000000",
    settlement:{tx:hash("4"),transfers:[{role:"buyer_refund",recipient:"0x"+"5".repeat(40),units:"2000000"}]},
    rulings:[{milestone:"Entry 1",entryTx:hash("2"),tx:hash("3"),bradburyPhase:3,rubric:"Summarize",priceUnits:"2000000"},
      {milestone:"Entry 2",entryTx:hash("6"),tx:hash("7"),result:"error",reason:"Page unavailable",rubric:"Summarize",priceUnits:"2000000"}]};
  const roots=new Map(["#filters","#status","#records","#retry","#clear"].map(id=>[id,element("div")]));
  vi.stubGlobal("document",{querySelector:id=>roots.get(id),createElement:element,addEventListener() {}});
  vi.stubGlobal("location",{search:""});
  vi.stubGlobal("setInterval",vi.fn());
  vi.stubGlobal("fetch",async()=>({ok:true,json:async()=>({version:1,evaluations:[row]})}));
  await import("../../site/assets/explorer.mjs");
  await vi.waitFor(()=>expect(roots.get("#status").textContent).toBe("1 record"));
  const card=JSON.stringify(roots.get("#records"));
  expect(card).toContain("Buyer refunded on Taskmarket");
  expect(card).toContain("No payment verdict");
  expect(card).toContain("Page unavailable");
  expect(card).toContain("Buyer refund · 2 OUSD");
  expect(card).toContain(hash("3"));expect(card).toContain(hash("4"));
  expect(card).not.toMatch(/Worker paid|paid the worker|rejected the delivery|Final jury score/);
});

it.each([false,true])("keeps the unpaid jury selection on a verified expiry refund (tie-break %s)",async tie=>{
  const h=n=>"0x"+n.repeat(64), winner="0x"+"7".repeat(40);
  const prize={rubric:"Write a checklist",priceUnits:"1500000"};
  const row={network:"tempo-mainnet",venue:"taskmarket",rulingNetwork:"bradbury-testnet",mode:"bounty",
    id:h("1"),brief:"Checklist",completedAt:"2026-12-17T02:29:31Z",settledBy:"taskmarket",verdict:"no_verdict",
    winner,winningEntry:h("2"),settlementKind:"refund",settlementTx:h("4"),amountUnits:"1500000",
    settlement:{tx:h("4"),transfers:[{role:"buyer_refund",recipient:"0x"+"5".repeat(40),units:"1500000"}]},
    rulings:[{...prize,milestone:"Entry 1 · "+winner,entryTx:h("2"),tx:h("3"),result:"approve",reason:"Passed",score:100}]};
  if(tie){
    row.rankingProof="perfect-tiebreak";
    row.rulings.push({...prize,milestone:"Entry 2",entryTx:h("6"),tx:h("7"),unscored:true});
  }
  const roots=new Map(["#filters","#status","#records","#retry","#clear"].map(id=>[id,element("div")]));
  vi.stubGlobal("document",{querySelector:id=>roots.get(id),createElement:element,addEventListener() {}});
  vi.stubGlobal("location",{search:"?verdict=no_verdict"});
  vi.stubGlobal("setInterval",vi.fn());
  const mismatch={...row,id:h("8"),winningEntry:h("9")};
  vi.stubGlobal("fetch",async()=>({ok:true,json:async()=>({version:1,evaluations:[row,mismatch]})}));
  await import("../../site/assets/explorer.mjs");
  await vi.waitFor(()=>expect(roots.get("#records").childElementCount).toBe(1));
  const card=JSON.stringify(roots.get("#records"));
  expect(card).toContain("Buyer refunded on Taskmarket");
  expect(card).toContain("Jury selection · "+winner);
  expect(card).toContain("Selected entry · verify submission");
  expect(card).toContain("Buyer refund · 1.5 OUSD");
  expect(card).toContain(h("4"));
  expect(card).not.toContain(mismatch.id);
  expect(card).not.toMatch(/Worker paid|paid the worker|paid to the worker/);
});

it.each([false,true])("verifies the paid entrant independently of a closed jury ranking (same worker %s)",async same=>{
  const h=n=>"0x"+n.repeat(64), winner="0x"+"7".repeat(40), other="0x"+"8".repeat(40), recipient=same?winner:other;
  const prize={rubric:"Write a summary",priceUnits:"1000000"};
  const row={network:"tempo-mainnet",venue:"taskmarket",rulingNetwork:"bradbury-testnet",mode:"bounty",
    id:h("1"),brief:"Summary",completedAt:"2026-12-17T07:51:38Z",settledBy:"taskmarket",verdict:"no_verdict",
    winner,winningEntry:h("2"),rankingProof:"perfect-tiebreak",settlementKind:"payment",settlementTx:h("4"),amountUnits:"1000000",
    settlement:{tx:h("4"),transfers:[{role:"worker",recipient,units:"1000000"}]},
    rulings:[{...prize,milestone:"Entry 1 · "+winner,entryTx:h("2"),tx:h("3"),result:"approve",reason:"Passed",score:100},
      {...prize,milestone:"Entry 2",entryTx:h("6"),tx:h("7"),unscored:true},
      {...prize,milestone:"Entry 3 · "+other,entryTx:h("8"),tx:h("9"),result:"approve",reason:"Passed",score:100}]};
  const roots=new Map(["#filters","#status","#records","#retry","#clear"].map(id=>[id,element("div")]));
  vi.stubGlobal("document",{querySelector:id=>roots.get(id),createElement:element,addEventListener() {}});
  vi.stubGlobal("location",{search:"?verdict=no_verdict"});
  vi.stubGlobal("setInterval",vi.fn());
  const invalid=[{winningEntry:h("8")},{amountUnits:"500000"},{marketAppeal:{}},
    {settlement:{tx:h("4"),transfers:[{role:"worker",recipient:"0x"+"9".repeat(40),units:"1000000"}]}}]
    .map((changes,i)=>({...row,...changes,id:h(String(i+2))}));
  vi.stubGlobal("fetch",async()=>({ok:true,json:async()=>({version:1,evaluations:[row,...invalid]})}));
  await import("../../site/assets/explorer.mjs");
  await vi.waitFor(()=>expect(roots.get("#records").childElementCount).toBe(1));
  const card=JSON.stringify(roots.get("#records"));
  expect(card).toContain("Worker paid on Taskmarket");
  expect(card).toContain("Jury selection · "+winner);
  expect(card).toContain("Worker payment · 1 OUSD · "+recipient);
  expect(card).toContain("Internet Court issued no payment verdict");
  expect(card.includes("Taskmarket paid a different entrant")).toBe(!same);
});

it("handles the shared web and faucet notice without assuming a buyer declared web domains",async()=>{
  const row={network:"tempo-mainnet",venue:"taskmarket",id:"0x"+"7".repeat(64),
    reasonCode:"web",updatedAt:new Date().toISOString()};
  const roots=new Map(["#filters","#status","#records","#retry","#clear"].map(id=>[id,element("div")]));
  vi.stubGlobal("document",{querySelector:id=>roots.get(id),createElement:element,addEventListener() {}});
  vi.stubGlobal("location",{search:"?verdict=ineligible&q=faucet"});
  vi.stubGlobal("setInterval",vi.fn());
  const read=vi.fn(async()=>({ok:true,json:async()=>({version:1,evaluations:[],eligibility:[row]})}));
  vi.stubGlobal("fetch",read);
  await import("../../site/assets/explorer.mjs");
  await vi.waitFor(()=>expect(roots.get("#status").textContent).toBe("1 record"));
  const card=JSON.stringify(roots.get("#records"));
  expect(card).not.toContain("Unsupported web evidence declaration");
  expect(card).toContain("dispensing log");
  expect(card).toContain("faucets.json");
  expect(card).toContain("hostnames");
  expect(card).toContain("/assets/check-posting.html?network=tempo-mainnet#faucet-evidence");
  expect(read).toHaveBeenCalledTimes(1);
  expect(read.mock.calls[0][0]).toBe("/completed.json");
});

it("only recommends image uploads when the live case explicitly accepts them",async()=>{
  const row={network:"tempo-mainnet",venue:"taskmarket",rulingNetwork:"bradbury-testnet",mode:"bounty",
    id:"0x"+"1".repeat(64),brief:"Design a logo system. Supply SVG exports and PNG previews.",phase:"tracked",
    rewardUnits:"3000000",updatedAt:"2026-12-13T23:33:21Z",rulings:[{milestone:"prize",rubric:"Brief",priceUnits:"3000000"}]};
  const ordinary={...row,id:"0x"+"2".repeat(64),brief:"Write an explainer on hash-based signatures."};
  const visual={...row,id:"0x"+"3".repeat(64)};
  const pending={...row,id:"0x"+"4".repeat(64)};
  const roots=new Map(["#filters","#status","#records","#retry","#clear"].map(id=>[id,element("div")]));
  vi.stubGlobal("document",{querySelector:id=>roots.get(id),createElement:element,addEventListener() {}});
  vi.stubGlobal("location",{search:""});
  vi.stubGlobal("setInterval",vi.fn());
  vi.stubGlobal("fetch",async url=>{
    if(url==="/completed.json")return {ok:true,json:async()=>({version:1,evaluations:[],inProgress:[row,ordinary,visual,pending]})};
    const entry=[row,visual,ordinary].find(r=>url.endsWith(r.id+".json"));
    if(!entry)return {ok:false};
    return {ok:true,json:async()=>({id:entry.id,network:entry.network,phase:"tracked",milestones:[
      {milestone:"prize",status:entry===ordinary?"Verifying entries":"Awaiting close of entries"+(entry===visual?" · still images accepted":"")}
    ]})};
  });
  await import("../../site/assets/explorer.mjs");
  await vi.waitFor(()=>expect(roots.get("#status").textContent).toBe("4 records"));
  const card=id=>JSON.stringify(roots.get("#records").querySelectorAll("article").find(c=>c.dataset.key.endsWith(id)));
  await vi.waitFor(()=>expect(card(row.id)).toContain("text-only"));
  expect(card(row.id)).not.toContain("Attach up to two still images");
  expect(card(row.id)).toContain("Awaiting close of entries");
  expect(card(row.id)).not.toContain("Outside service terms");
  expect(card(ordinary.id)).not.toContain("PNG, JPEG or WebP");
  expect(card(ordinary.id)).toContain("Verifying entries");
  expect(card(visual.id)).toContain("PNG, JPEG or WebP");
  expect(card(visual.id)).not.toContain("text-only");
  expect(card(pending.id)).not.toMatch(/text-only|PNG, JPEG or WebP/);
  expect(card(pending.id)).toContain("Check the live case");
});

it.each(["tempo-mainnet","tempo-testnet"])("guides still image assignments on %s and warns for animation",async network=>{
  const result=element("section"),events={};
  const form={elements:{network:{}},addEventListener:(name,fn)=>{events[name]=fn;}};
  const draft=new Map([["network",network],["mode","bounty"],["reward","3"],["brief","Design a logo and supply a PNG preview."]]);
  const controls={posting:form,check:{},result};
  vi.stubGlobal("document",{getElementById:id=>controls[id],createElement:element});
  vi.stubGlobal("location",{search:"?network="+network,hash:""});
  vi.stubGlobal("FormData",class extends Map {constructor(){super(draft);}});
  await import("../../site/assets/check-posting.mjs");
  const submit=async()=>{await events.submit({preventDefault(){}});return JSON.stringify(result);};
  for (const project of [false,true]) {
    if (project) draft.set("project","on");
    const text=await submit();
    expect(text).toContain("PNG, JPEG or WebP");
    expect(text).toContain("whole bounty entry");
    expect(text).toMatch(/Select Internet Court|Choose Internet Court/);
    expect(text).toContain("8 MiB");
    expect(text).toContain("jury timeout");
    expect(text).toContain("GIFs");
  }
  draft.set("brief","Make an animated GIF meme.");
  events.input();
  const unsupported=await submit();
  expect(unsupported).toContain("Check file support before funding");
  expect(unsupported).not.toMatch(/Select Internet Court|Choose Internet Court/);
  draft.delete("project");
  draft.set("brief","At least 10 entries in the main fully funded list, each with a working official link.");
  events.input();
  const research=await submit();
  expect(research).toContain("Check the evidence before funding");
  expect(research).toContain("at most six pages");
  expect(research).not.toMatch(/Select Internet Court|Choose Internet Court|Eligible posting terms/);
  draft.set("mode","claim");
  draft.set("brief","Deliver one PDF file named report.pdf.");
  events.input();
  const pdf=await submit();
  expect(pdf).toContain("Check file support before funding");
  expect(pdf).toContain("choose another evaluator");
  expect(pdf).not.toMatch(/Select Internet Court|Choose Internet Court/);
  draft.set("brief","Write a two-paragraph summary in English.");
  events.input();
  const updated=await submit();
  expect(updated).toContain("Select Internet Court");
  expect(updated).not.toContain("PNG, JPEG or WebP");
});

it("flags a long list with a link per entry before delivery without disqualifying anyone",async()=>{
  const row={network:"tempo-mainnet",venue:"taskmarket",rulingNetwork:"bradbury-testnet",mode:"bounty",
    id:"0x"+"1".repeat(64),brief:"At least 10 entries in the main fully funded list, each with a working official link.",phase:"tracked",
    rewardUnits:"1000000",updatedAt:"2026-12-15T20:30:00Z",rulings:[{milestone:"prize",rubric:"Brief",priceUnits:"1000000"}]};
  const filesOnly={...row,id:"0x"+"2".repeat(64),brief:row.brief+"\nWeb evidence: none"};
  const roots=new Map(["#filters","#status","#records","#retry","#clear"].map(id=>[id,element("div")]));
  vi.stubGlobal("document",{querySelector:id=>roots.get(id),createElement:element,addEventListener() {}});
  vi.stubGlobal("location",{search:""});
  vi.stubGlobal("setInterval",vi.fn());
  vi.stubGlobal("fetch",async url=>({ok:url==="/completed.json",json:async()=>({version:1,evaluations:[],inProgress:[row,filesOnly]})}));
  await import("../../site/assets/explorer.mjs");
  await vi.waitFor(()=>expect(roots.get("#status").textContent).toBe("2 records"));
  const cards=roots.get("#records").querySelectorAll("article");
  const card=id=>JSON.stringify(cards.find(c=>c.dataset.key.endsWith(id)));
  expect(card(row.id)).toContain("six pages");
  expect(card(row.id)).toContain("Awaiting close of entries");
  expect(card(row.id)).not.toContain("Outside service terms");
  expect(card(filesOnly.id)).not.toContain("six pages");
});

it("opens the faucet guide and checks a bounty on the payment network the buyer followed",async()=>{
  const guide={open:false};
  const form={elements:{network:{value:"tempo-mainnet"},mode:{value:"claim"}},addEventListener(){}};
  const controls={posting:form,check:{},result:{},"faucet-evidence":guide};
  vi.stubGlobal("document",{getElementById:id=>controls[id]});
  vi.stubGlobal("location",{search:"?network=tempo-testnet",hash:"#faucet-evidence"});
  await import("../../site/assets/check-posting.mjs");
  expect(guide.open).toBe(true);
  expect(form.elements.network.value).toBe("tempo-testnet");
  expect(form.elements.mode.value).toBe("bounty");
});

it("filters fully exhausted jury attempts separately from work still in progress",async()=>{
  const h=n=>"0x"+n.repeat(64);
  const row={network:"tempo-mainnet",venue:"taskmarket",rulingNetwork:"bradbury-testnet",mode:"bounty",
    id:h("1"),brief:"Summary",phase:"review",rewardUnits:"1000000",updatedAt:"2026-12-12T00:00:00Z",
    rulings:[{milestone:"Entry 1",entryTx:h("2"),tx:h("3"),rubric:"Write a summary",priceUnits:"1000000"}]};
  const live={network:row.network,id:row.id,phase:"review",bounty:{},
    milestones:[{milestone:"Entry 1",tx:h("3"),originalJury:h("4"),status:"Finalized",rounds:[{result:2}]}]};
  const roots=new Map(["#filters","#status","#records","#retry","#clear"].map(id=>[id,element("div")]));
  vi.stubGlobal("document",{querySelector:id=>roots.get(id),createElement:element,addEventListener() {}});
  vi.stubGlobal("location",{search:"?verdict=no_verdict"});
  vi.stubGlobal("setInterval",vi.fn());
  vi.stubGlobal("fetch",async url=>({ok:true,json:async()=>url==="/completed.json" ?
    {version:1,evaluations:[],inProgress:[row]} : live}));
  await import("../../site/assets/explorer.mjs");
  await vi.waitFor(()=>expect(roots.get("#status").textContent).toBe("1 record"));
  const card=JSON.stringify(roots.get("#records"));
  expect(card).toContain("No payment verdict");
  expect(card).toContain("missing score");
  expect(card).toContain("Check escrow status");
  expect(card).not.toContain("Case in progress");
  expect(card).not.toContain("Final jury decision");
});

it("keeps a closed bounty with a proven ranking visible without announcing a payout",async()=>{
  const h=n=>"0x"+n.repeat(64);
  const prize={rubric:"Write a summary",priceUnits:"1000000"};
  const row={network:"tempo-mainnet",venue:"taskmarket",rulingNetwork:"bradbury-testnet",mode:"bounty",
    id:h("1"),brief:"Summary",phase:"window_closed",winningEntry:h("2"),winner:"0x"+"1".repeat(40),
    rankingProof:"perfect-tiebreak",rewardUnits:"1000000",updatedAt:"2026-12-12T00:00:00Z",
    rulings:[{...prize,milestone:"Entry 1",entryTx:h("2"),tx:h("3"),result:"approve",reason:"Passed",score:100},
      {...prize,milestone:"Entry 2",entryTx:h("4"),tx:h("5"),unscored:true}]};
  const roots=new Map(["#filters","#status","#records","#retry","#clear"].map(id=>[id,element("div")]));
  vi.stubGlobal("document",{querySelector:id=>roots.get(id),createElement:element,addEventListener() {}});
  vi.stubGlobal("location",{search:"?verdict=window_closed"});
  vi.stubGlobal("setInterval",vi.fn());
  vi.stubGlobal("fetch",async()=>({ok:true,json:async()=>({version:1,evaluations:[],closed:[row]})}));
  await import("../../site/assets/explorer.mjs");
  await vi.waitFor(()=>expect(roots.get("#status").textContent).toBe("1 record"));
  const card=JSON.stringify(roots.get("#records"));
  expect(card).toContain("Closed without a payment verdict");
  expect(card).toContain("Jury selection");
  expect(card).toContain("Check escrow status");
  expect(card).toContain("Selected entry · verify submission");
  expect(card).not.toMatch(/Winning entry|The winner earned/);
  expect(card).not.toContain("paid to the worker");
});

it.each(["approve","reject"])("distinguishes a later escrow check from the ruling date and shows the pending Taskmarket receipt (%s)",async verdict=>{
  const hash=n=>"0x"+n.repeat(64);
  const marketAppeal={evaluatedTx:hash("3"),resolver:"0x"+"0".repeat(40),deadline:1798847876};
  const row={network:"tempo-mainnet",venue:"taskmarket",rulingNetwork:"bradbury-testnet",id:hash("1"),
    brief:"Delivery",rewardUnits:"1000000",updatedAt:"2027-01-01T02:53:17Z",verdict,marketAppeal,
    rulings:[{milestone:"Delivery",rubric:"Review",priceUnits:"1000000",tx:hash("2"),result:verdict,reason:"Reviewed"}]};
  const roots=new Map(["#filters","#status","#records","#retry","#clear"].map(id=>[id,element("div")]));
  vi.stubGlobal("document",{querySelector:id=>roots.get(id),createElement:element,addEventListener() {}});
  vi.stubGlobal("location",{search:""});
  const interval=vi.fn();
  vi.stubGlobal("setInterval",interval);
  const feed={version:1,evaluations:[],unsettled:[row]};
  vi.stubGlobal("fetch",async()=>({ok:true,json:async()=>feed}));
  await import("../../site/assets/explorer.mjs");
  const card=()=>roots.get("#records").querySelector("article");
  await vi.waitFor(()=>expect(card()).toBeDefined());
  expect(card().querySelector("time").textContent).toBe("Updated January 1, 2027");
  expect(card().querySelector("time").dateTime).toBe(row.updatedAt);
  const visible=()=>JSON.stringify(card().children.filter(n=>n.tag!=="details"));
  const link="https://explore.tempo.xyz/tx/"+marketAppeal.evaluatedTx;
  expect(visible()).toContain("Earliest settlement time · Fri, 01 Jan 2027 23:57:56 GMT");
  expect(visible()).toContain(link);
  expect(JSON.stringify(card().querySelector("details"))).not.toContain(link);
  feed.unsettled=[];
  feed.evaluations=[{...row,settlementTx:hash("4"),settlementKind:verdict==="approve"?"payment":"refund",
    amountUnits:"1000000",completedAt:"2027-01-02T00:02:30Z"}];
  const clock=vi.spyOn(Date,"now").mockReturnValue(Date.now()+31000);
  try { await interval.mock.calls[0][0](); } finally { clock.mockRestore(); }
  expect(card().querySelector("time").textContent).toBe("January 2, 2027");
  expect(visible()).not.toContain("Earliest settlement time");
  expect(JSON.stringify(card().querySelector("details"))).toContain(link);
});

it("shows the payment blocker on a decided, unsettled bounty only for its actual winning entry",async()=>{
  const h=n=>"0x"+n.repeat(64);
  const row={network:"tempo-mainnet",venue:"taskmarket",rulingNetwork:"bradbury-testnet",mode:"bounty",
    id:h("1"),brief:"Summary",verdict:"approve",winningEntry:h("2"),rewardUnits:"1000000",updatedAt:"2026-12-12T00:00:00Z",
    rulings:[{milestone:"Entry 1",rubric:"Write a summary",priceUnits:"1000000",entryTx:h("2"),tx:h("3"),result:"approve",reason:"Passed"}]};
  const live={network:row.network,id:row.id,phase:"award_tap_required",evaluatorVerdict:"approve",
    bounty:{winningEntry:h("2")},milestones:[]};
  const roots=new Map(["#filters","#status","#records","#retry","#clear"].map(id=>[id,element("div")]));
  vi.stubGlobal("document",{querySelector:id=>roots.get(id),createElement:element,addEventListener() {}});
  vi.stubGlobal("location",{search:""});
  let refresh;
  vi.stubGlobal("setInterval",fn=>{refresh=fn;});
  vi.stubGlobal("fetch",async url=>({ok:true,json:async()=>url==="/completed.json" ?
    {version:1,evaluations:[],unsettled:[row]} : live}));
  await import("../../site/assets/explorer.mjs");
  const contents=()=>JSON.stringify(roots.get("#records"));
  await vi.waitFor(()=>expect(contents()).toContain("TAP Verified"));
  expect(contents()).toContain("Payment is unconfirmed");
  expect(contents()).toContain("Approved");
  live.bounty.winningEntry=h("4");
  await refresh();
  expect(contents()).not.toContain("TAP Verified");
});

it("links each completed, legacy, live and bounty card to exactly one network-specific jury record", async ()=>{
  const hash=n=>"0x"+n.repeat(64), stamp="2026-11-29T00:00:00Z";
  const ruling={milestone:"Delivery",rubric:"Read the guide",priceUnits:"10",tx:hash("1"),result:"approve",reason:"Passed"};
  const legacy={id:hash("2"),venue:"taskmarket",network:"tempo-testnet",brief:"Pilot",rulings:[ruling],
    completedAt:stamp,settlementTx:hash("3"),settlementKind:"payment",amountUnits:"10",verdict:"approve"};
  const mainnet={...legacy,id:hash("4"),network:"tempo-mainnet",rulingNetwork:"bradbury-testnet"};
  const active={id:hash("5"),venue:"taskmarket",network:"tempo-testnet",brief:"Open",rulings:[{milestone:"Work",rubric:"Rubric",priceUnits:"10"}],
    updatedAt:stamp,rewardUnits:"10",phase:"tracked"};
  const bounty={...active,id:hash("6"),mode:"bounty"};
  const resolved={...mainnet,id:hash("7"),mode:"bounty",rankingProof:"perfect-tiebreak",winningEntry:hash("8"),
    rulings:[{...ruling,entryTx:hash("8"),score:100},{milestone:"Entry 2",rubric:"Read the guide",priceUnits:"10",
      entryTx:hash("a"),tx:hash("9"),unscored:true}]};
  const feed={version:1,evaluations:[legacy,mainnet,resolved],inProgress:[active,bounty]};
  const roots=new Map(["#filters","#status","#records","#retry","#clear"].map(id=>[id,element("div")]));
  vi.stubGlobal("document",{querySelector:id=>roots.get(id),createElement:element,addEventListener() {}});
  vi.stubGlobal("location",{search:""});
  vi.stubGlobal("setInterval",vi.fn());
  vi.stubGlobal("fetch",async url=>url==="/completed.json" ? {ok:true,json:async()=>feed} : {ok:false});
  await import("../../site/assets/explorer.mjs");
  await vi.waitFor(()=>expect(roots.get("#records").children).toHaveLength(5));
  for (const card of roots.get("#records").children) {
    const [network,id]=card.dataset.key.split("/");
    const links=card.querySelectorAll("a").filter(a=>a.href.startsWith("/case?"));
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({href:"/case?network="+network+"&task="+id,textContent:expect.stringMatching(/jury record/i)});
  }
});

it("isolates misfiled settlements, keeps their jury links and restores summaries on refresh", async ()=>{
  const id="0x"+"9".repeat(64), other="0x"+"a".repeat(64);
  const good={id,venue:"taskmarket",network:"tempo-mainnet",rulingNetwork:"bradbury-testnet",mode:"bounty",
    brief:"Market research",updatedAt:"2026-12-12T00:00:00Z",phase:"tracked",rewardUnits:"10",
    rulings:[{milestone:"Work",rubric:"Rubric",priceUnits:"10"}]};
  const bad={...good,id:other,phase:"settled",winner:"unverified",settlement:{tx:id}};
  const feed={version:1,evaluations:[],inProgress:[bad,good,null,{...bad,id:"../bad"}]};
  const roots=new Map(["#filters","#status","#records","#retry","#clear"].map(id=>[id,element("div")]));
  vi.stubGlobal("document",{querySelector:id=>roots.get(id),createElement:element,addEventListener() {}});
  vi.stubGlobal("location",{search:""});
  let refresh;
  vi.stubGlobal("setInterval",fn=>{refresh=fn;});
  vi.stubGlobal("fetch",async url=>url==="/completed.json" ? {ok:true,json:async()=>feed} : {ok:false});
  await import("../../site/assets/explorer.mjs");
  const cards=roots.get("#records"),status=roots.get("#status");
  await vi.waitFor(()=>expect(cards.children).toHaveLength(2));
  expect(status.textContent).toContain("Some case summaries");
  const partial=cards.children.find(c=>c.dataset.key.endsWith(other));
  expect(partial.querySelectorAll("a").map(a=>a.href)).toEqual(["/case?network=tempo-mainnet&task="+other]);
  expect(JSON.stringify(partial)).not.toContain("unverified");
  await new Promise(resolve=>setTimeout(resolve,0));
  feed.inProgress=[good,{...good,id:other}];
  const clock=vi.spyOn(Date,"now").mockReturnValue(Date.now()+31000);
  try { await refresh(); } finally { clock.mockRestore(); }
  expect(status.textContent).toBe("2 records");
  expect(cards.children.every(c=>c.querySelector("details"))).toBe(true);
});

it("recovers a perfect-score settlement only when live rulings, winner, and payment match",async()=>{
  const {settledBounty}=await import("../../site/assets/settled-bounty.mjs");
  const h=n=>"0x"+n.repeat(64), winner="0x"+"a".repeat(40);
  const settlement={tx:h("1"),transfers:[{role:"worker",recipient:winner,units:"100"}]};
  const row={network:"tempo-mainnet",mode:"bounty",id:h("2"),phase:"settled",winner,winningEntry:h("3"),
    settlement,rewardUnits:"100",rulings:[{milestone:"A",entryTx:h("3"),tx:h("4"),score:100,result:"approve",reason:"Passed"},
      {milestone:"B",entryTx:h("5"),tx:h("6")}]};
  const live={network:row.network,id:row.id,phase:"settled",settlement,evaluatorVerdict:"approve",
    bounty:{winner,winningEntry:h("3"),verdict:"approve"},milestones:[
      {...row.rulings[0],status:"Finalized",result:{verdict:"approve",reasoning:"Passed"}},
      {...row.rulings[1],status:"Finalized",originalJury:h("7")}]};
  expect(settledBounty(row,live)).toMatchObject({rankingProof:"perfect-tiebreak",settlementTx:h("1"),amountUnits:"100"});
  for(const change of [r=>r.settlement.transfers[0].units="99",r=>r.milestones[0].score=99,
    r=>r.milestones[1].originalJury=undefined,r=>r.milestones[1].status="Accepted",
    r=>r.bounty.winner="unknown",r=>r.id=h("8"),r=>r.milestones[1].tx=h("9")]) {
    const other=structuredClone(live);change(other);
    expect(settledBounty(row,other)).toBeUndefined();
  }
  expect(settledBounty({...row,rulings:[...row.rulings].reverse()},{...live,milestones:[...live.milestones].reverse()})).toBeUndefined();
});
