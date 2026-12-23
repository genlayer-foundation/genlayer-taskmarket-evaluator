import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {describe, expect, it} from "vitest";
import {Journal} from "./store.js";
import {digest, type Job} from "./model.js";
import {inputs, juryProgram, pinJuryPolicy} from "./bradbury.js";
import {postedTerms} from "./postedTerms.js";
import {previewPosting} from "./eligibilityPreview.js";

const settings={mode:"claim",publicEvidence:true,workerStake:false,evaluatorStake:false,hasFees:false,transformingHook:false,selfAssigned:false};
const terms=(description:string,mode="claim")=>postedTerms({mode,description,reward:1000000n,feeBps:0});

describe("automatic evidence enrollment",()=>{
  it.each([
    ["Compare the five official sources and verify each URL.","bounty",true],
    ["Verify a contribution merged on GitHub.","claim",true],
    ["Write a poem.\nWeb evidence: none","bounty",false],
    ["Write a poem.\r\n  Web evidence : NONE  \r\n","claim",false],
    ["Write a poem. Do not browse.","claim",false],
    ["Don’t browse. Translate the attached text.","claim",false],
    ["Use only the supplied files to judge the submission.","claim",false],
    ["Check the two public sources. Submit Markdown files only.","claim",true],
    ["No external sources. Translate this paragraph.","claim",false],
    ["Verify a contribution.\nWeb evidence: api.github.com","claim",false],
    ["Verify a contribution.\n   Web evidence : api.github.com","claim",false],
    ["Find working faucets.\nFaucet evidence: observed-24h/v1 https://example.org/log","bounty",false],
    ["Milestone: 0.6 OUSD | Verify a merge.\nMilestone: 0.4 OUSD | Check credit.","claim",true],
  ] as const)("pins the same policy the buyer sees for %s", async (brief,mode,automatic)=>{
    const db=new Journal(":memory:");
    try {
      const preview = previewPosting({...settings,mode},brief,"1");
      expect(preview).toMatchObject({eligible:true,automaticResearch:automatic,stillImages:!brief.includes("Faucet evidence:")});
      const id=digest(brief);
      db.track(id,terms(brief,mode),id,undefined,brief);
      const job=db.get(id)!;
      expect(!!job.imagePolicy).toBe(preview.eligible && preview.stillImages);
      await pinJuryPolicy(job,()=>db.save(job),async()=>5n);
      expect(db.get(id)?.juryPolicy==="public-research/v4").toBe(automatic);
      expect(job.fundedJuryRotations).toBe(5);
    } finally {db.close();}
  });

  it.each([
    ["public-research/v1","7eaf5ef2eb603ef50ce02b544e7cfb35bad3538072948b3c317c197cf5d74562"],
    ["public-research/v2","87063b583e2e1d5305534b7d973b8bae995d7e5a31aaad3f50ab56fdc1e27849"],
    ["public-research/v3","62de2d391bf7e1af45c9228ecb945b1c18acdef323429067df81799188929b99"],
  ] as const)("keeps %s byte-identical for an existing bounty, including its later entries",async(policy,sha)=>{
    const brief="Includes 2-3 working links to official sources.", id=digest(brief);
    const previous:Job={id,agreement:terms(brief,"bounty"),phase:"tracked",judgments:[],
      researchPolicy:policy,updated:"2026-12-13T15:36:36.000Z"};
    await pinJuryPolicy(previous,()=>{},async()=>5n);
    expect(previous.juryPolicy).toBe(policy);
    const original = juryProgram(previous.juryPolicy);
    expect(createHash("sha256").update(original).digest("hex")).toBe(sha);
    expect(juryProgram("still-images/v1").equals(original)).toBe(false);
    const next:Job=JSON.parse(JSON.stringify(previous));
    next.judgments=[{milestone:"prize",tx:digest("started")},{milestone:"prize"}];
    await pinJuryPolicy(next,()=>{throw Error("unexpected rewrite");},async()=>10n);
    expect(juryProgram(next.juryPolicy)).toEqual(original);
  });

  it("preserves indented host limits and refuses a conflicting opt-out",()=>{
    const brief="Check public facts.\r\n  Web evidence : docs.tempo.xyz";
    expect(terms(brief).milestones[0].webDomains).toEqual(["docs.tempo.xyz"]);
    expect(previewPosting(settings,brief+"\nWeb evidence: none","1")).toEqual({eligible:false,code:"web"});
  });

  it("retains old enrollments, structured agreements, and a pending original without reinterpreting their inputs",async()=>{
    const db=new Journal(":memory:");
    try {
      const brief="Check the merge.",id=digest(brief),agreement=terms(brief);
      db.track(id,agreement,id);
      db.track(id,agreement,id,undefined,brief);
      const old=db.get(id)!;
      expect(old.researchPolicy).toBeUndefined();
      await pinJuryPolicy(old,()=>{},async()=>5n);
      expect(old.juryPolicy).not.toMatch(/^public-research\//);
      const structured=JSON.stringify(agreement);
      db.track(digest("structured"),agreement,digest(structured),undefined,structured);
      expect(db.get(digest("structured"))?.researchPolicy).toBeUndefined();
      expect(db.get(digest("structured"))?.imagePolicy).toBeUndefined();
      const j={milestone:"delivery",tx:digest("pending")};
      const pilot: Job=JSON.parse(readFileSync("examples/taskmarket/settled-pilot.json","utf8"));
      const pinned={...old,judgments:[j],evidence:{...pilot.evidence!,taskReference:"TSK-ABCDEF12"}};
      const before=inputs(pinned,j);
      await pinJuryPolicy(pinned,()=>{throw Error("unexpected rewrite");},async()=>10n);
      expect(inputs(pinned,j)).toEqual(before);
      expect(JSON.parse(before[3])).not.toHaveProperty("taskReference");
      for (const juryPolicy of ["public-research/v1","public-research/v2","public-research/v3","public-research/v4"] as const) {
        expect(JSON.parse(inputs({...pinned,juryPolicy},j)[3])).toMatchObject({taskReference:"TSK-ABCDEF12",comparison_policy:juryPolicy});
      }
    } finally {db.close();}
  });
});

describe("evidence limits before funding",()=>{
  it.each([
    ["Supply a JPEG illustration.", "PNG, JPEG or WebP"],
    ["Write an operator checklist in Markdown or PDF.", "PDFs"],
    ["Design a logo system and a standalone brand mark.", "PNG, JPEG or WebP"],
    ["Deliver the vector artwork as SVG exports.", "PNG, JPEG or WebP"],
    ["Run the tests and include the revision.", "cannot sign in or run programs"],
    ["Cite ten distinct sources.", "at most six pages"],
    ["At least 10 entries in the main fully funded list, each with a working official link.", "at most six pages"],
    ["List seven grants. Include an official URL for each.", "at most six pages"],
    ["Find 8 providers and cite one source per provider.", "at most six pages"],
    ["Check at least 7 working links.", "at most six pages"],
    ["Verify 1000 distinct sources.", "at most six pages"],
    ["Document a merged change.", "dated, direct evidence"],
    ["Show a merged PR with credit.", "match the GitHub author"],
    ["Verify an agent payout.", "dated transfer receipt"],
    ["Research current GenLayer Points opportunities for a new Portal user. Cite official URLs.", "JavaScript"],
    ["Verify the latest rewards on a public dashboard.", "JavaScript"],
  ])("warns about %s without inventing a disqualification", (description,warning)=>{
    const preview=previewPosting(settings,description,"1");
    expect(preview.eligible && preview.evidenceNotes.some(note=>note.includes(warning))).toBe(true);
  });
  it("keeps the dashboard warning off files-only and unrelated writing tasks",()=>{
    for (const brief of ["Compare the dashboard figures. Do not browse.","Write a story about a portal."]) {
      const preview=previewPosting(settings,brief,"1");
      expect(preview.eligible && preview.evidenceNotes.some(note=>note.includes("JavaScript"))).toBe(false);
    }
  });
  it.each([
    "List 6 entries, each with a working official link.",
    "List ten awards from the same official source.",
    "Write 500 words about 3 grants. Cite one source for each.",
    "Find scholarships in 2027, each with a link.",
    "List ten entries, each with an official link. Do not browse.",
    "List 10 entries, each with an official link.\nWeb evidence: example.org",
  ])("avoids six-page warnings for %s",brief=>{
    const preview=previewPosting(settings,brief,"1");
    expect(preview.eligible && !preview.evidenceNotes.some(note=>note.includes("six pages"))).toBe(true);
  });
  it.each(["campaign","pitch","auction","benchmark"])("does not grant settlement authority for %s",mode=>{
    expect(previewPosting({...settings,mode},"Research the public data.","1")).toEqual({eligible:false,code:"mode"});
  });
});
