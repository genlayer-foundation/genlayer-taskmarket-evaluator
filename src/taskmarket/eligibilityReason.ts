import {filesOnly} from "./research.js";

export const eligibilityReasons = {
  mode: ["Unsupported task mode", "Choose a single-worker claim or a winner-take-all bounty."],
  visibility: ["Public evidence required", "Choose public visibility for the brief and submissions, with password protection off, when creating the posting."],
  submissions: ["Public submissions required", "Choose public submissions when creating a new posting. Taskmarket fixes submission visibility at creation."],
  stake: ["Unsupported stake settings", "Worker stakes are supported on claims. Set the evaluator stake to zero."],
  fees: ["Fee changes the available award", "Set the platform and evaluator fee rates to zero. Taskmarket action fees are separate."],
  hook: ["A hook can change the award", "Remove hooks that change the jury’s award before posting."],
  requester: ["Evaluator is also the requester", "Post from a separate buyer wallet and choose Internet Court as evaluator."],
  reward: ["Invalid reward", "Enter a positive reward in OUSD with up to six decimal places."],
  brief: ["Brief is empty or too long", "Write a brief between 1 and 12,000 characters."],
  web: ["Unsupported web evidence declaration", "List one to eight distinct public domains after “Web evidence:” and cite up to three distinct HTTPS pages on those domains. For a live faucet bounty, use the dated dispensing log format in the posting checker."],
  faucet: ["Faucet availability needs dated evidence", "For a live faucet bounty, add “Faucet evidence: observed-24h/v1 https://monitor.example.org/report.json” with your trusted public dispensing log. Require faucets.json with a URL and checkedAt for each faucet."],
  milestones: ["Invalid milestone terms", "For a claim, use one to eight positive prices, each on its own line, for example “Milestone: 1 OUSD | Provide a dated receipt.” Each criterion can have up to 4,000 characters. A bounty uses one prize."],
  total: ["Milestone prices differ from the reward", "Set the reward to the sum of all priced milestones, or adjust the milestone prices before funding."],
  agreement: ["Published agreement could not be verified", "Use an ordinary brief, or regenerate the full v2 agreement for this network, mode and exact reward."],
} as const;
export type EligibilityCode = keyof typeof eligibilityReasons;

export const stillImageGuide = "Attach up to two still images directly as PNG, JPEG or WebP (8 MiB total, 16 megapixels and 8,192 pixels per side per image). Judges see resized previews on light gray. GIFs, animated files, SVGs, PDFs, audio and video are unsupported.";

// Advisory only. A brief may mention an image without requiring an image submission.
export function unsupportedMedia(text:string) {
  return /\b(?:gifs?|apng|animated|svgs?|mp4|mov|mp3|wav|blender|blend|glb|gltf|stl|zip|pdfs?|animations?|videos?|audio|vector artwork)\b/i.test(text);
}

export function mentionsMedia(text: string) {
  return unsupportedMedia(text) || /\b(?:pngs?|jpe?gs?|webp|screenshots?|illustrations?|images?|memes?|photos?|posters?|logos?|wordmarks?|brand marks?)\b/i.test(text);
}

// Advisory only. Multiple items can share a page, and the buyer can allow a
// consolidated record. Never use a count inferred from prose to deny a task.
export function mayNeedMoreReads(brief: string) {
  if (filesOnly(brief) || /^\s*(?:Web|Faucet) evidence\s*:/im.test(brief)) return false;
  if (new Set(brief.match(/https:\/\/[^\s]+/gi)).size > 6) return true;
  const text = brief.toLowerCase().replace(/\s+/g," ");
  for (const count of text.matchAll(/\b(?:[7-9]|[1-9]\d+|seven|eight|nine|ten|eleven|twelve)\b/g)) {
    const start = count.index + count[0].length;
    const tail = text.slice(start, start + 130);
    if (/^ (?:(?:distinct|different|working|verifiable|primary|official|public|https) ){0,5}(?:sources|pages|links|urls|references)\b/.test(tail))
      return true;
    // “10 entries in the list, each with a working official link” and
    // “seven grants. Cite one source per grant” both require checking coverage.
    if (/^(?:19|20)\d\d$/.test(count[0]) || !/^ [a-z]/.test(tail) ||
        /^ (?:words?|characters?|minutes?|hours?|days?|years?)\b/.test(tail)) continue;
    if (/\b(?:each|every)\b[^.!?]{0,50}\b(?:links?|urls?|sources?|references?|citations?)\b/.test(tail) ||
        /\b(?:links?|urls?|sources?|references?|citations?) (?:per|for (?:each|every))\b/.test(tail)) return true;
  }
  return false;
}
