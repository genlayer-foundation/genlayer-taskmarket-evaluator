import {automaticResearch, supportsStillImages} from "./research.js";
import {checkFaucetPosting} from "./faucetEvidence.js";
import {parseUnits} from "viem";
import {checkSettings, type PostingSettings, UnsupportedPosting} from "./eligibility.js";
import {postedTerms} from "./postedTerms.js";
import {mayNeedMoreReads, mentionsMedia, stillImageGuide} from "./eligibilityReason.js";

// These are buyer-facing suggestions, never financial eligibility tests.
function evidenceNotes(text:string, automatic:boolean, pageLimitWarning:boolean, stillImages:boolean) {
  const notes:string[]=[];
  if (mentionsMedia(text))
    notes.push(stillImages ? stillImageGuide + " Image links and filenames alone are insufficient. You can also include up to 48 KiB of text. Image review is experimental. A jury timeout can delay payment or leave a task without a verdict."
      : "This agreement accepts text files only. Use a new plain-language claim or bounty to request still images.");
  if (/\b(?:execute|run the tests?|playtest|sign in|log in|private repo(?:sitory)?|benchmark|reproduce|install)\b/i.test(text))
    notes.push("The judges cannot sign in or run programs. Require public test results that identify the exact version, author and date.");
  if (automatic && /\b(?:dashboards?|leaderboards?|genlayer (?:points|portal)|portal\.genlayer\.foundation|(?:points|rewards?) portal)\b/i.test(text))
    notes.push("A public dashboard may show the jury only a title. Ask for dated documentation or a direct public data link that shows the required facts with JavaScript disabled.");
  if (pageLimitWarning)
    notes.push("The jury can read at most six pages per entry or milestone. If each item needs its own page, narrow the request or allow a public source that covers several items.");
  if (automatic && /\b(?:pull request|merged? (?:a |the )?pr|pr (?:merge|credit)|github\.com\/[^/\s]+\/[^/\s]+\/pull\/)\b/i.test(text))
    notes.push("Require the pull request URL and dated, direct evidence of any required credit. Specify how to match the GitHub author to the worker. A closed pull request alone does not establish a merge.");
  else if (automatic && /\b(?:payout|paid (?:the|by|on)|proof of payment|payment receipt|refund(?:ed)?)\b/i.test(text))
    notes.push("Require a dated transfer receipt showing the network, asset, amount and recipient. Funding escrow or selecting a worker does not prove a payout.");
  else if (automatic && /\b(?:current(?:ly)? (?:open|available|working|active)|live (?:data|results|records|quotes)|as of|today|yesterday|at delivery|credited|merged)\b/i.test(text))
    notes.push("Ask for dated, direct evidence tied to the worker or event. A current webpage may not establish what happened before the deadline.");
  return notes;
}

// This is bundled for the static buyer site. A draft never leaves the browser.
export function previewPosting(settings: PostingSettings, description: string, amount: string) {
  try {
    checkSettings(settings);
    if (!/^\d{1,25}(?:\.\d{1,6})?$/.test(amount)) throw new UnsupportedPosting("reward");
    const agreement = postedTerms({mode:settings.mode, description, reward:parseUnits(amount, 6), feeBps:0});
    const faucetReport = checkFaucetPosting(agreement);
    const automatic = automaticResearch(agreement, description, faucetReport);
    const stillImages = supportsStillImages(agreement, description, faucetReport);
    const pageLimitWarning = automatic && mayNeedMoreReads(description);
    return {eligible:true as const, milestones:agreement.milestones, faucetReport, stillImages,
      automaticResearch:automatic, pageLimitWarning, evidenceNotes:evidenceNotes(description, automatic, pageLimitWarning, stillImages)};
  } catch (error) {
    if (error instanceof UnsupportedPosting) return {eligible:false as const, code:error.code};
    throw error;
  }
}
