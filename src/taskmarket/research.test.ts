import {readFileSync} from "node:fs";
import {describe, expect, it} from "vitest";
import {Journal} from "./store.js";
import {digest, type Job} from "./model.js";
import {inputs, pinJuryPolicy} from "./bradbury.js";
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
      expect(previewPosting({...settings,mode},brief,"1")).toMatchObject({eligible:true,automaticResearch:automatic});
      const id=digest(brief);
      db.track(id,terms(brief,mode),id,undefined,brief);
      const job=db.get(id)!;
      await pinJuryPolicy(job,()=>db.save(job),async()=>5n);
      expect(db.get(id)?.juryPolicy==="public-research/v1").toBe(automatic);
      expect(job.fundedJuryRotations).toBe(5);
    } finally {db.close();}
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
      expect(old.juryPolicy).not.toBe("public-research/v1");
      const structured=JSON.stringify(agreement);
      db.track(digest("structured"),agreement,digest(structured),undefined,structured);
      expect(db.get(digest("structured"))?.researchPolicy).toBeUndefined();
      const j={milestone:"delivery",tx:digest("pending")};
      const pilot: Job=JSON.parse(readFileSync("examples/taskmarket/settled-pilot.json","utf8"));
      const pinned={...old,judgments:[j],evidence:{...pilot.evidence!,taskReference:"TSK-ABCDEF12"}};
      const before=inputs(pinned,j);
      await pinJuryPolicy(pinned,()=>{throw Error("unexpected rewrite");},async()=>10n);
      expect(inputs(pinned,j)).toEqual(before);
      expect(JSON.parse(before[3])).not.toHaveProperty("taskReference");
      expect(JSON.parse(inputs({...pinned,juryPolicy:"public-research/v1"},j)[3]).taskReference).toBe("TSK-ABCDEF12");
    } finally {db.close();}
  });
});

describe("evidence limits before funding",()=>{
  it.each([
    ["Supply a JPEG illustration.", "cannot inspect images"],
    ["Write an operator checklist in Markdown or PDF.", "PDFs"],
    ["Design a logo system and a standalone brand mark.", "cannot inspect images"],
    ["Deliver the vector artwork as SVG exports.", "cannot inspect images"],
    ["Run the tests and include the revision.", "cannot sign in or run programs"],
    ["Cite ten distinct sources.", "at most six pages"],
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
  it.each(["campaign","pitch","auction","benchmark"])("does not grant settlement authority for %s",mode=>{
    expect(previewPosting({...settings,mode},"Research the public data.","1")).toEqual({eligible:false,code:"mode"});
  });
});
