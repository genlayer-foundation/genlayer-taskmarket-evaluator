import { readFileSync } from "node:fs";
import { bindRulingDeployment, inputs } from "./bradbury.js";
import { taskDescription, matchesTaskDescription } from "./description.js";
import { agreementSchema, newAgreementSchema, type Job } from "./model.js";
import { describe, expect, it } from "vitest";
import { webDomains, webSources } from "./webSources.js";

const host = "docs.genlayer.com";
describe("milestone web evidence", () => {
  it("collects distinct approved pages from Markdown and plain text", () => {
    const { urls } = webSources([host], [
      "[Receipt](https://docs.genlayer.com/a_(b)). Another https://DOCS.genlayer.com/a_(b)#paid",
      "https://other.org/links https://docs.genlayer.com:8443/page https://me@docs.genlayer.com/hidden",
      "| https://docs.genlayer.com/b |",
    ]);
    expect(urls).toEqual(["https://docs.genlayer.com/a_(b)", "https://docs.genlayer.com/b"]);
  });
  it("preserves an overflow signal so no subset can release funds", () => {
    expect(webSources([host], [Array.from({length: 10}, (_, n) => `https://${host}/${n}`).join(" ")]).urls).toHaveLength(4);
  });
  it("skips transaction link templates while retaining already signed inputs", () => {
    const templates = ["/transactions/HASH","/tx/{txHash}","/tx/TX_HASH"].map(path => "https://"+host+path);
    const concrete = "https://"+host+"/tx/0x"+"ab".repeat(32);
    expect(webSources([host],[...templates,concrete]).urls).toEqual([concrete]);
    expect(webSources([host],[...templates,concrete],false).urls).toHaveLength(4);
  });
  it("requires exact public hostnames", () => {
    for (const name of ["localhost", "127.0.0.1", "*.org", "foo.internal", "https://docs.genlayer.com"])
      expect(webDomains.safeParse([name]).success).toBe(false);
    expect(webDomains.parse([host])).toEqual([host]);
  });
});

it("keeps historic jury inputs intact and binds new citations to the posted agreement", () => {
  const job: Job = JSON.parse(readFileSync("examples/taskmarket/settled-pilot.json", "utf8"));
  const judgment = job.judgments[0];
  const oldDescription = taskDescription(job.agreement);
  expect(JSON.parse(inputs(job, judgment)[3])).not.toHaveProperty("web");
  const milestone = job.agreement.milestones[0];
  milestone.webDomains = [host];
  milestone.rubric += " See https://docs.genlayer.com/receipt.";
  job.evidence!.files[0].text += " [Source](https://docs.genlayer.com/file).";
  const approved = agreementSchema.parse(job.agreement);
  expect(matchesTaskDescription(oldDescription, approved)).toBe(false);
  expect(taskDescription(approved)).toContain(host);
  expect(matchesTaskDescription(taskDescription(approved), approved)).toBe(true);
  expect(JSON.parse(inputs(job, judgment)[3]).web).toEqual({
    domains: [host], urls: ["https://docs.genlayer.com/receipt", "https://docs.genlayer.com/file"],
  });
});

it("keeps signed Phase 3 source lists intact and applies the published prefix on new structured rulings", () => {
  const job: Job = JSON.parse(readFileSync("examples/taskmarket/settled-pilot.json","utf8"));
  const m = job.agreement.milestones[0];
  m.webDomains = [host];
  m.rubric = "Read https://docs.genlayer.com/transactions/HASH and the submitted receipt";
  job.evidence!.description = taskDescription(job.agreement);
  job.evidence!.files[0].text = "https://docs.genlayer.com/receipt";
  const signed = {...job.judgments[0], bradburyPhase:3 as const};
  const prior = inputs(job,signed);
  bindRulingDeployment(signed);
  expect(inputs(job,signed)).toEqual(prior);
  expect(JSON.parse(prior[3]).web.urls).toHaveLength(2);
  const fresh = {milestone:m.id};
  bindRulingDeployment(fresh);
  expect(JSON.parse(inputs(job,fresh)[3]).web).toEqual({domains:[host],urls:["https://"+host+"/receipt"],prefixOnly:true});
});

it("pins binary rulings only in new agreements and keeps funded v1 inputs byte-compatible", () => {
  const job: Job = JSON.parse(readFileSync("examples/taskmarket/settled-pilot.json", "utf8"));
  expect(JSON.parse(inputs(job, job.judgments[0])[3])).not.toHaveProperty("decision_policy");
  expect(newAgreementSchema.safeParse(job.agreement).success).toBe(false);
  expect(agreementSchema.safeParse({ ...job.agreement, version: "genlayer-taskmarket/v2" }).success).toBe(false);
  job.agreement = newAgreementSchema.parse(JSON.parse(readFileSync("examples/taskmarket/fixed.json", "utf8")));
  expect(JSON.parse(inputs(job, job.judgments[0])[3]).decision_policy).toBe("pass-fail");
  expect(taskDescription(job.agreement)).toContain("fails at 0–69");
});

it("refuses a new rubric whose own citations already exceed the submission limit", () => {
  const agreement = JSON.parse(readFileSync("examples/taskmarket/web-evidence.json", "utf8"));
  const milestone = agreement.milestones[0];
  milestone.rubric = Array.from({ length:4 }, (_, i) => "https://" + milestone.webDomains[0] + "/" + i).join(" ");
  expect(newAgreementSchema.safeParse(agreement).success).toBe(false);
});

it("binds fixed-price comparison only to newly signed v2 plain or structured web claims", () => {
  const job: Job = JSON.parse(readFileSync("examples/taskmarket/settled-pilot.json","utf8"));
  job.agreement = newAgreementSchema.parse(JSON.parse(readFileSync("examples/taskmarket/web-evidence.json","utf8")));
  const milestone = job.agreement.milestones[0];
  const fresh = {milestone:milestone.id};
  bindRulingDeployment(fresh);
  const policy = () => JSON.parse(inputs(job,fresh)[3]).comparison_policy;
  expect(policy()).toBe("fixed-web-claim/v1");
  const signed = {...job.judgments[0], milestone:milestone.id, passageEvidence:true as const, bradburyPhase:3 as const};
  const original = inputs(job,signed);
  bindRulingDeployment(signed);
  expect(inputs(job,signed)).toEqual(original);
  expect(JSON.parse(original[3]).comparison_policy).toBeUndefined();
  job.agreement.mode = "bounty";
  expect(policy()).toBeUndefined();
  delete job.agreement.mode;
  delete milestone.webDomains;
  expect(policy()).toBeUndefined();
});
