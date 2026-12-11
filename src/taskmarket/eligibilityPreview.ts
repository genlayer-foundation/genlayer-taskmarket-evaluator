import {checkFaucetPosting} from "./faucetEvidence.js";
import {parseUnits} from "viem";
import {checkSettings, type PostingSettings, UnsupportedPosting} from "./eligibility.js";
import {postedTerms} from "./postedTerms.js";

// This is bundled for the static buyer site. A draft never leaves the browser.
export function previewPosting(settings: PostingSettings, description: string, amount: string) {
  try {
    checkSettings(settings);
    if (!/^\d{1,25}(?:\.\d{1,6})?$/.test(amount)) throw new UnsupportedPosting("reward");
    const agreement = postedTerms({mode:settings.mode, description, reward:parseUnits(amount, 6), feeBps:0});
    return {eligible:true as const, milestones:agreement.milestones, faucetReport:checkFaucetPosting(agreement)};
  } catch (error) {
    if (error instanceof UnsupportedPosting) return {eligible:false as const, code:error.code};
    throw error;
  }
}
