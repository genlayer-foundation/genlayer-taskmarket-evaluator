import {webDomains} from "./webSources.js";
import {filesOnly} from "./research.js";
import type {Agreement} from "./model.js";
import {UnsupportedPosting} from "./eligibility.js";

// Only an explicit buyer declaration selects a source for the jury.
export function faucetReport(brief: string): string | undefined {
  const declarations = [...brief.matchAll(/^Faucet evidence:[ \t]*([^\r\n]*)/gim)];
  if (!declarations.length) return;
  const match = /^observed-24h\/v1 (https:\/\/[^\s]+)$/.exec(declarations[0][1].trim());
  const url = match && URL.canParse(match[1]) ? new URL(match[1]) : undefined;
  if (declarations.length !== 1 || !url || declarations[0][0] !== "Faucet evidence: observed-24h/v1 " + url.href || url.href.length > 4096 ||
      !webDomains.safeParse([url.hostname]).success || url.port || url.username || url.password || url.href.includes("#"))
    throw new UnsupportedPosting("faucet");
  return url.href;
}

export function checkFaucetPosting(terms: Agreement) {
  const source = faucetReport(terms.brief);
  if (source) {
    if (terms.version !== "genlayer-taskmarket/v2" || terms.mode !== "bounty" ||
        terms.milestones.length !== 1 || terms.milestones[0].webDomains || filesOnly(terms.brief))
      throw new UnsupportedPosting("faucet");
    return source;
  }
  const text = [terms.brief, ...terms.milestones.map(m => m.rubric)].join("\n");
  if (terms.mode !== "bounty" || !/\bfaucets?\b/i.test(text)) return;
  const requiresAvailability = [
    /\b(?:working|active|live|operational|functioning)\s+(?:[a-z0-9-]+\s+){0,3}faucets?\b/i,
    /\bfaucets?\s+(?:(?:that|which|must|still|are|be|currently|successfully)\s+){1,5}(?:work|working|active|live|operational|dispense|dispensing)\b/i,
    /\bworking link to the faucet\b|\bno dead or closed faucets\b/i,
  ];
  if (requiresAvailability.some(pattern => pattern.test(text))) throw new UnsupportedPosting("faucet");
}
