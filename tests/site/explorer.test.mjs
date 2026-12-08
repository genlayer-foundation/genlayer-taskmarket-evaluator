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
