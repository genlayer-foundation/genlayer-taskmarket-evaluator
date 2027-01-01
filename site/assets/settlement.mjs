const roles = {worker:"Worker payment",buyer_refund:"Buyer refund",project_refund:"Project pool refund",
  evaluator_fee:"Evaluator fee",returned_evaluator_fee:"Returned evaluator fee",worker_rejection_fee:"Worker rejection fee",
  worker_stake_return:"Worker stake returned",worker_stake_forfeit:"Worker stake forfeited"};
const stages = {open:"Waiting for the designated resolver",upheld:"Resolver upheld the jury verdict",changed:"Resolver changed the award",
  lapsed:"Dispute lapsed and the original verdict settled",settled_unclassified:"Settlement confirmed; the resolution route could not be verified"};
const tx = /^0x[0-9a-f]{64}$/;
function el(tag,text) {const node=document.createElement(tag);node.textContent=text;return node;}
function receiptLink(root,label,url) {const node=el("a",label);node.className="text-link";node.href=url;root.append(node);}
function time(seconds) {return new Date(seconds*1000).toUTCString();}
export function renderSettlement(root, data, txBase, token, pendingVerdictRoot = root) {
  const project=data.projectFunding;
  if (project && /^[1-9][0-9]{0,77}$/.test(project.projectId) && tx.test(project.tx)) {
    const section=el("section","");
    section.append(el("h3","Taskmarket project "+project.projectId));
    receiptLink(section,"Verify project funding",txBase+project.tx);
    root.append(section);
  }
  const d=data.nativeDispute;
  const closed=data.phase==="settled" || !!data.settlement || !!data.settlementTx || (d && d.status!=="open");
  const window=data.marketAppeal;
  if (window && tx.test(window.evaluatedTx)) {
    const section=el("section","");
    section.append(el("h3","Taskmarket evaluator verdict"));
    receiptLink(section,"View the evaluator transaction",txBase+window.evaluatedTx);
    if (/^0x0{40}$/.test(window.resolver)) section.append(el("p","This task has no designated Taskmarket dispute resolver. Earliest settlement time · "+time(window.deadline)+"."));
    else if (!closed && !d && Date.now()<window.deadline*1000)
      section.append(el("p","Eligible workers may appeal on Taskmarket before "+time(window.deadline)+". Designated resolver · "+window.resolver));
    else section.append(el("p","Taskmarket appeal deadline · "+time(window.deadline)+". Designated resolver · "+window.resolver));
    // Keep the pending verdict and its Taskmarket deadline visible before expanding payment details.
    (closed || d ? root : pendingVerdictRoot).append(section);
  }
  if (d && Object.hasOwn(stages,d.status) && tx.test(d.appealTx)) {
    const section=el("section","");
    section.append(el("h3","Taskmarket dispute"),el("p",stages[d.status]),el("p","Appealed by "+d.appellant+" · "+time(d.appealedAt)),
      el("p","Designated resolver · "+d.resolver));
    receiptLink(section,"View appeal transaction",txBase+d.appealTx);
    section.append(el("p","Resolver deadline · "+time(d.resolverDeadline)+"."));
    if (d.status==="open") section.append(el("p","The original verdict can settle through expiry from "+time(d.lapseEligibleAt)+"."));
    else if (d.status==="lapsed") section.append(el("p","Earliest settlement through expiry · "+time(d.lapseEligibleAt)+"."));
    if (tx.test(d.resolutionTx)) {
      section.append(el("p","Final Taskmarket verdict · "+d.verdict+" · "+time(d.resolutionAt)));
      receiptLink(section,"View dispute settlement",txBase+d.resolutionTx);
    }
    root.append(section);
  }
  const r=data.settlement;
  if (!r || !tx.test(r.tx) || !Array.isArray(r.transfers) || !r.transfers.length) return false;
  const section=el("section",""),list=el("ul","");
  for (const leg of r.transfers) {
    if (!Object.hasOwn(roles,leg.role) || !/^[1-9]\d{0,77}$/.test(leg.units) || !/^0x[0-9a-f]{40}$/.test(leg.recipient)) return false;
    const n=BigInt(leg.units), frac=(n%1000000n).toString().padStart(6,"0").replace(/0+$/,"");
    list.append(el("li",roles[leg.role]+" · "+(n/1000000n).toString()+(frac?"."+frac:"")+" "+token+" · "+leg.recipient));
  }
  section.append(el("h3","Verified transfers"),list);
  receiptLink(section,"View settlement transaction",txBase+r.tx);
  root.append(section);
  return true;
}
