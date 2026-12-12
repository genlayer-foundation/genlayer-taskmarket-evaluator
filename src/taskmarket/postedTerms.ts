import {parseUnits} from "viem";
import {type Agreement, newAgreementSchema, settlementNetwork} from "./model.js";
import {UnsupportedPosting} from "./eligibility.js";
import {losslessDescription, taskDescription} from "./description.js";
import {webDomains, webSources} from "./webSources.js";

export type Posting = {mode: string; description: string; reward: bigint; feeBps: number};

function formattedTerms(post: Posting): Agreement | undefined {
  const {description} = post;
  const first = description.indexOf("\n\nMilestone · ");
  const footer = description.lastIndexOf("\n\nEscrow: ");
  const version = description.slice(footer).match(/\nRubric: ([^\n]+)\nAgreement reference: 0x[0-9a-f]{64}$/);
  if (first < 0 || footer < first || !version) return;
  const milestones = [];
  for (const section of description.slice(first + 2, footer).split("\n\nMilestone · ")) {
    const header = section.replace(/^Milestone · /, "").match(/^([a-z][a-z0-9-]*) · (\d+(?:\.\d{1,6})?) (?:test )?OUSD\n([\s\S]+)$/);
    if (!header) return;
    const [,id,price,body] = header;
    const web = body.match(/\nWeb evidence: cite 1–3 public HTTPS pages from ([^\n]+?) in this rubric or your submission\.[^\n]+$/);
    milestones.push({id, rubric:web ? body.slice(0,web.index) : body, awardUnits:String(parseUnits(price,6)),
      ...(web && {webDomains:web[1].split(", ")})});
  }
  const opening = description.slice(0,first).replace(/\n\nBounty rules: [^\n]+$/, "");
  const split = opening.indexOf("\n\n");
  const title = split < 0 ? opening : opening.slice(0,split);
  const body = split < 0 ? "" : opening.slice(split+2);
  const briefs = body ? [body, ...[" ", "\n", "\n\n", "\r\n", "\r\n\r\n"].map(s => title+s+body)] : [title];
  // Older testnet descriptions omit one or both network fields. Verify against the entire original text and its commitment.
  for (const brief of briefs) for (const settlement of [settlementNetwork, undefined]) for (const ruling of ["bradbury-testnet", undefined]) {
    const candidate = newAgreementSchema.safeParse({version:"genlayer-taskmarket/v2", settlementNetwork:settlement,
      rulingNetwork:ruling, ...(post.mode === "bounty" && {mode:"bounty"}), brief, rubricVersion:version[1],
      rewardUnits:String(post.reward), evaluatorFeeBps:post.feeBps, milestones});
    if (candidate.success && taskDescription(candidate.data) === description) return candidate.data;
  }
}

export function descriptionForPosting(agreement: Agreement): string {
  const description = taskDescription(agreement);
  const post = {description, mode:agreement.mode ?? "claim", reward:BigInt(agreement.rewardUnits), feeBps:agreement.evaluatorFeeBps};
  return formattedTerms(post) ? description : losslessDescription(agreement);
}

function plainMilestones(post: Posting): Agreement["milestones"] {
  const declarations = [...post.description.matchAll(/^[ \t]*Web evidence[ \t]*:[ \t]*([^\r\n]*)/gim)];
  if (declarations.length === 1 && declarations[0][1].trim().toLowerCase() === "none") declarations.pop();
  const hosts = declarations.flatMap(match => match[1].split(",").map(s => s.trim().toLowerCase()));
  const domains = webDomains.safeParse(hosts);
  if (declarations.length && (!domains.success || webSources(domains.data,[post.description]).urls.length > 3))
    throw new UnsupportedPosting("web");
  const web = declarations.length && domains.success ? {webDomains:domains.data} : {};
  const lines = [...post.description.matchAll(/^Milestone:[ \t]*([^\r\n]*)/gim)].map(match => match[1]);
  if (lines.some(line => /^\d+(?:\.\d+)?\s+(?:test\s+)?OUSD\b/i.test(line) || line.includes("|"))) {
    if (post.mode !== "claim") throw new UnsupportedPosting("milestones");
    return lines.map((line,i) => {
      const price = line.match(/^(\d{1,25}(?:\.\d{1,6})?) (?:test )?OUSD[ \t]*\|[ \t]*(.+)$/i);
      if (!price) throw new UnsupportedPosting("milestones");
      return {id:"milestone-"+(i+1), awardUnits:String(parseUnits(price[1],6)), rubric:price[2].trim(), ...web};
    });
  }
  return [{id:post.mode === "claim" ? "delivery" : "prize", awardUnits:String(post.reward),
    rubric:"Evaluate the submission against the requirements and acceptance criteria in the posted task brief. Score the full deliverable on a scale of 0 to 100. A score of 70 or higher passes. Require evidence for claims the brief asks the worker to substantiate.", ...web}];
}

export function postedTerms(post: Posting): Agreement {
  const {description, mode, reward, feeBps} = post;
  if (!["claim","bounty"].includes(mode)) throw new UnsupportedPosting("mode");
  if (reward <= 0n || String(reward).length > 31) throw new UnsupportedPosting("reward");
  if (feeBps !== 0) throw new UnsupportedPosting("fees");
  let terms: Agreement | undefined;
  const marker = "\n\nComplete Internet Court agreement\n";
  const tail = description.lastIndexOf(marker);
  if (tail >= 0) {
    try {
      const decoded = newAgreementSchema.parse(JSON.parse(description.slice(tail+marker.length)));
      if (losslessDescription(decoded) === description) terms = decoded;
    } catch { /* invalid embedded agreement */ }
  } else if (/^\s*\{/.test(description) && /"version"\s*:\s*"genlayer-taskmarket\//.test(description)) {
    try { terms = newAgreementSchema.parse(JSON.parse(description)); } catch { /* refuse incomplete or legacy payment terms */ }
  } else if (/^(?:Agreement reference:|Milestone · |Rulings: GenLayer Bradbury|Escrow: .* on Tempo )/m.test(description)) {
    terms = formattedTerms(post);
  } else {
    if (!description.trim() || description.trim().length > 12000) throw new UnsupportedPosting("brief");
    const milestones = plainMilestones(post);
    if (milestones.length > 8 || milestones.some(m => !m.rubric || m.rubric.length > 4000 || BigInt(m.awardUnits) <= 0n))
      throw new UnsupportedPosting("milestones");
    if (milestones.reduce((sum, m) => sum + BigInt(m.awardUnits), 0n) !== reward)
      throw new UnsupportedPosting("total");
    const parsed = newAgreementSchema.safeParse({version:"genlayer-taskmarket/v2", settlementNetwork,
      rulingNetwork:"bradbury-testnet", ...(mode === "bounty" && {mode}), brief:description,
      rubricVersion:"taskmarket-posted-brief-v1", rewardUnits:String(reward), evaluatorFeeBps:feeBps,
      milestones});
    if (parsed.success) terms = parsed.data;
  }
  if (!terms || (terms.mode ?? "claim") !== mode || BigInt(terms.rewardUnits) !== reward || terms.evaluatorFeeBps !== feeBps)
    throw new UnsupportedPosting("agreement");
  return terms;
}
