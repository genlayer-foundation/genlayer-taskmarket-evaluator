import {Review} from "./model.js";
import {eligibilityReasons, type EligibilityCode} from "./eligibilityReason.js";

export class UnsupportedPosting extends Review {
  constructor(readonly code: EligibilityCode) { super(eligibilityReasons[code].join(". ")); }
}

export type PostingSettings = {
  mode: string; publicEvidence: boolean; workerStake: boolean; evaluatorStake: boolean; hasFees: boolean;
  transformingHook: boolean; selfAssigned: boolean;
};

export function checkSettings(settings: PostingSettings) {
  if (!settings.publicEvidence) throw new UnsupportedPosting("visibility");
  if (settings.mode !== "claim" && settings.mode !== "bounty") throw new UnsupportedPosting("mode");
  if (settings.evaluatorStake || (settings.workerStake && settings.mode !== "claim")) throw new UnsupportedPosting("stake");
  if (settings.hasFees) throw new UnsupportedPosting("fees");
  if (settings.transformingHook) throw new UnsupportedPosting("hook");
  if (settings.selfAssigned) throw new UnsupportedPosting("requester");
}
