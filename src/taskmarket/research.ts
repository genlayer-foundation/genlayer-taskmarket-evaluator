import type {Agreement} from "./model.js";

export function filesOnly(brief:string) {
  const text = brief.replaceAll("’", "'").replace(/[ \t]+/g, " ");
  return /^ *Web evidence *: *none *$/im.test(text) ||
    /\b(?:do not|don't|never) (?:browse|(?:use|access|consult|search) (?:any |the )?(?:internet|web|external sources|outside sources))\b/i.test(text) ||
    /\b(?:files-only|offline only|no (?:web access|browsing|external sources|internet access))\b/i.test(text) ||
    /\b(?:use|consult|judge from|rely on|evaluate using) only (?:the )?(?:attached|submitted|provided|supplied) (?:files?|documents?|materials?)\b/i.test(text) ||
    /^ *(?:files only|(?:judge|review|evaluate) (?:the )?(?:submitted )?files only)[.! ]*$/im.test(text);
}

// Opt in at enrollment, never when resuming an old journal or replacing a jury.
// Only the unstructured posting itself can select the automatic reader. Generated
// agreements have their own committed evidence terms, even with this rubric name.
export function supportsStillImages(agreement: Agreement, description: string, faucet?: string) {
  return !faucet && agreement.version === "genlayer-taskmarket/v2" &&
    agreement.rubricVersion === "taskmarket-posted-brief-v1" && agreement.brief === description.trim();
}

export function automaticResearch(agreement: Agreement, description: string, faucet?: string) {
  return supportsStillImages(agreement,description,faucet) &&
    agreement.milestones.every(m => !m.webDomains) && !filesOnly(description);
}
