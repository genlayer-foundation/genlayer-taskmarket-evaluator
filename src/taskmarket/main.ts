import "dotenv/config";
import express from "express";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { z } from "zod";
import { Journal, publicJob } from "./store.js";
import { address, agreementSchema, newAgreementSchema, hash, mainnet, operatorHome, settlementNetwork } from "./model.js";
import { Assignments } from "./assignments.js";
import { discover } from "./inbox.js";
import { preparePilot } from "./pilot.js";
import { advanceJobs } from "./engine.js";
import { bradbury, bradburyPreflight, envelopeFinalized } from "./bradbury.js";
import * as tempo from "./tempo.js";
import { collectEvidence, taskDetail } from "./evidence.js";
import { runExample, scenarios } from "./demo.js";
import { CaseNotices, noticeIO } from "./notices.js";
import { descriptionForPosting } from "./postedTerms.js";

const [command = "serve", ...args] = process.argv.slice(2);
const demo = command === "demo";
async function serve(db: Journal) {
  const app = express();
  app.use(express.json({ limit: "2kb" }));
  app.get("/evaluations", (_req, res) =>
    res.json({ mode: demo ? "simulation" : settlementNetwork, rulingNetwork: "bradbury-testnet", jobs: db.list().map(publicJob) }),
  );
  app.get("/evaluations/:id", (req, res) => {
    const job = db.get(req.params.id);
    if (!job) return res.status(404).json({ error: "Unknown task" });
    res.json(publicJob(job));
  });
  if (demo) {
    app.post("/demo/jobs", async (req, res) => {
      const scenario = z.enum(scenarios).safeParse(req.body?.scenario);
      if (!scenario.success) return res.status(400).json({ error: "Unknown scenario" });
      try {
        res.status(201).json(publicJob(await runExample(db, scenario.data)));
      } catch {
        res.status(500).json({ error: "Local demonstration failed" });
      }
    });
    for (const scenario of ["approval", "rejection", "partial", "recovery"] as const) {
      const existing = db.list().find((j) => j.scenario === scenario);
      if (!existing || existing.phase === "tracked") await runExample(db, scenario, existing?.id);
    }
  }
  const assets = new URL(
    "../../dashboard/dist/",
    new URL(import.meta.url.replace("/dist/src/", "/src/")),
  );
  app.use(express.static(decodeURIComponent(assets.pathname)));
  const host = demo ? "127.0.0.1" : (process.env.HOST ?? "127.0.0.1");
  const port = Number(process.env.PORT ?? (demo ? 4731 : 3000));
  app.listen(port, host, () =>
    console.log(
      (demo ? "Local simulation" : "Taskmarket evaluator") + " at http://" + host + ":" + port,
    ),
  );
}
async function main() {
  if (command === "describe" && args.length === 1) {
    const terms = newAgreementSchema.parse(JSON.parse(readFileSync(args[0], "utf8")));
    process.stdout.write(descriptionForPosting(terms));
    return;
  }
  if (mainnet && (command === "pilot" || demo)) throw new Error("The automated demo and funded pilot commands run only on Tempo testnet");
  const keyFile = resolve(operatorHome, "bradbury.key");
  if (command === "preflight") {
    const key =
      process.env.GENLAYER_PRIVATE_KEY ??
      (existsSync(keyFile) ? readFileSync(keyFile, "utf8").trim() : undefined);
    const wallet = key ? privateKeyToAccount(hash.parse(key)).address : undefined;
    const [market, judge] = await Promise.all([tempo.preflight(), bradburyPreflight(wallet)]);
    console.log(JSON.stringify({ tempo: market, bradbury: judge }, null, 2));
    return;
  }
  if (command === "prepare-signer") {
    mkdirSync(resolve(operatorHome), { recursive: true, mode: 0o700 });
    if (!existsSync(keyFile)) writeFileSync(keyFile, generatePrivateKey(), { flag: "wx", mode: 0o600 });
    const signer = privateKeyToAccount(hash.parse(readFileSync(keyFile, "utf8").trim()));
    console.log("Bradbury test GEN funding address", signer.address);
    return;
  }
  const db = new Journal(
    demo ? resolve(process.env.TASKMARKET_DEMO_DB ?? "data/demo.sqlite") : undefined,
  );
  if (command === "serve" || demo) {
    await serve(db);
    return;
  }
  let noticeTimer: ReturnType<typeof setInterval> | undefined;
  let deploymentTimer: ReturnType<typeof setInterval> | undefined;
  let notices: CaseNotices | undefined;
  let assignmentPoll: Promise<void> | undefined;
  try {
    if (command === "record-closed-bounty" && args.length === 1) {
      const id = hash.parse(args[0]);
      const [s,t,wallet] = await Promise.all([tempo.state(id),taskDetail(id),tempo.wallet(resolve(operatorHome,"evaluator"))]);
      if (!s.contest || s.task.id !== id || ![0,3].includes(s.task.status) || s.verdict.issued ||
          !s.contest.count || s.now <= s.contest.deadline || address.parse(s.config.evaluator) !== wallet ||
          t.evaluator !== wallet || t.mode !== "bounty" || t.taskVisibility !== "public" || t.requester !== address.parse(s.task.requester))
        throw new Error("Expected a public, assigned bounty with entries and a closed evaluator window");
      // An archival record cannot enter the signing queue, even if the process stops after insertion.
      const agreement = {version:"genlayer-taskmarket/v2", mode:"bounty", settlementNetwork, rulingNetwork:"bradbury-testnet",
        brief:t.description, rubricVersion:"archived-taskmarket-brief", rewardUnits:String(s.task.reward), evaluatorFeeBps:s.config.evaluatorFeeBps,
        milestones:[{id:"bounty", rubric:t.description, awardUnits:String(s.task.reward - s.task.reward * BigInt(s.config.evaluatorFeeBps) / 10000n)}]};
      const record = {id, phase:"window_closed", agreement, bountyDeadline:s.contest.deadline, judgments:[], updated:new Date().toISOString()};
      db.db.prepare("INSERT OR IGNORE INTO jobs VALUES (?,?)").run(id,JSON.stringify(record));
      if (db.get(id)?.phase !== "window_closed") throw new Error("Existing enrollment retained");
      console.log("Recorded closed evaluator window", id, new Date(s.contest.deadline).toISOString());
      return;
    }
    if (command === "track" && args.length === 2) {
      const id = hash.parse(args[0]);
      const schema = db.get(id) ? agreementSchema : newAgreementSchema;
      db.track(id, schema.parse(JSON.parse(readFileSync(args[1], "utf8"))));
      console.log("Tracking", id);
      return;
    }
    if (command === "record-requester-rejection" && args.length === 3) {
      const [id, timeoutTx, rejectionTx] = args.map(v => hash.parse(v));
      const job = db.get(id);
      if (!job) throw new Error("Unknown task");
      if (job.requesterResolution) {
        if (job.requesterResolution.tx !== rejectionTx || job.requesterResolution.timeoutTx !== timeoutTx)
          throw new Error("Different requester settlement already recorded");
      } else {
        const outcome = await tempo.requesterRejection(job, timeoutTx, rejectionTx);
        const changed = db.db.prepare(
          "UPDATE jobs SET record=json_set(json_remove(record, '$.message'), '$.requesterResolution', json(?), '$.phase', 'settled', '$.updated', ?) " +
          "WHERE id=? AND json_extract(record, '$.phase')='review' AND json_extract(record, '$.requesterResolution') IS NULL"
        ).run(JSON.stringify(outcome), new Date().toISOString(), id);
        if (!changed.changes && db.get(id)?.requesterResolution?.tx !== rejectionTx)
          throw new Error("Job changed while verifying the requester settlement");
      }
      console.log(JSON.stringify(db.get(id)?.requesterResolution));
      return;
    }
    if (command === "show" && args.length === 1) {
      const job = db.get(hash.parse(args[0]));
      if (!job) throw new Error("Unknown task");
      console.log(JSON.stringify(publicJob(job), null, 2));
      return;
    }
    if (!["work", "once", "pilot"].includes(command))
      throw new Error(
        "Usage: serve | demo | preflight | prepare-signer | record-closed-bounty TASK_ID | describe BRIEF.json | track TASK_ID BRIEF.json | show TASK_ID | record-requester-rejection TASK_ID TIMEOUT_TX REJECTION_TX | pilot | work | once",
      );
    db.takeWorkerLock();
    const reportStartup = (state: string) => {
      if (command === "work" && process.env.TASKMARKET_WORKER_STATUS)
        writeFileSync(process.env.TASKMARKET_WORKER_STATUS, state);
    };
    reportStartup("starting");
    for (;;) {
      try {
        await tempo.preflight();
        break;
      } catch (error) {
        if (command !== "work" || !(error instanceof tempo.DiscoveryUnavailable)) throw error;
        reportStartup("waiting-for-taskmarket");
        console.error(error.message + ". Retrying in 30 seconds.");
        await delay(30_000);
      }
    }
    process.env.TASKMARKET_HOME ??= resolve(operatorHome, "evaluator");
    const key = hash.parse(process.env.GENLAYER_PRIVATE_KEY ?? readFileSync(keyFile, "utf8").trim());
    if (command === "pilot") process.env.TASKMARKET_HOME = resolve("data/pilot/evaluator");
    const wallet = await tempo.wallet();
    if (command === "pilot" && !existsSync(process.env.TASKMARKET_PUBLISH_SOCKET ?? "/run/taskmarket-live/publish.sock")) {
      throw new Error("Start the live case publisher before posting a pilot task. See deploy/aws/README.md for the local publisher command.");
    }
    const pilotId =
      command === "pilot" ? await preparePilot(db, privateKeyToAccount(key).address) : undefined;
    const judge = await bradbury(key);
    notices = new CaseNotices(db, noticeIO());
    const ports = { ...tempo, wallet, judge, envelopeFinalized, collect: collectEvidence, casePublished: notices.casePublished.bind(notices) };
    if (command !== "once") {
      notices.tick();
      noticeTimer = setInterval(notices.tick.bind(notices), 10_000);
    }
    const offerPath = command === "work" || command === "once" ? process.env.TASKMARKET_ACCEPT_BRIEF : undefined;
    const offer = offerPath
      ? newAgreementSchema.parse(JSON.parse(readFileSync(offerPath, "utf8")))
      : undefined;
    const buyers = new Set(
      (process.env.TASKMARKET_ACCEPT_REQUESTERS ?? "")
        .split(",")
        .filter(Boolean)
        .map((v) => address.parse(v.trim())),
    );
    if (offer && !buyers.size)
      throw new Error("Specify the requester addresses eligible for automatic enrollment");
    const assignments = !offer && (command === "work" || command === "once") ? new Assignments(db,wallet) : undefined;
    reportStartup("ready");
    if (command === "work" && process.env.TASKMARKET_WORKER_STATUS) {
      const check = tempo.watchEvaluatorDeployment(reportStartup);
      let checking = false;
      deploymentTimer = setInterval(() => {
        if (checking) return;
        checking = true;
        check().catch(() => console.error("Taskmarket deployment health check unavailable"))
          .finally(() => { checking = false; });
      }, 60_000);
    }
    let cursor: string | undefined;
    do {
      if (assignments && !assignmentPoll) {
        assignmentPoll = assignments.tick().catch(err => console.error("Assignment discovery pending",err.message))
          .finally(() => { assignmentPoll = undefined; });
        if (command === "once") await assignmentPoll;
      }
      if (offer) {
        try {
          cursor = await discover(db, wallet, offer, buyers, cursor);
        } catch (err) {
          console.error("Inbox retry:", err instanceof Error ? err.message : "unavailable");
        }
      }
      await advanceJobs(db.list(), ports, job => db.save(job));
      if (command === "once") for (const job of db.list()) await notices.update(job);
      if (pilotId) {
        const job = db.get(pilotId)!;
        if (job.phase === "settled") {
          console.log(JSON.stringify(publicJob(job), null, 2));
          return;
        }
        if (["expired", "cancelled"].includes(job.phase))
          throw new Error("Pilot task " + job.phase + " before evaluation");
        if (["disputed", "review"].includes(job.phase))
          throw new Error("Pilot needs attention: " + (job.message ?? job.phase));
      }
      if (command !== "once") await delay(10000);
    } while (command !== "once");
  } finally {
    clearInterval(noticeTimer);
    clearInterval(deploymentTimer);
    await assignmentPoll;
    await notices?.drain();
    db.close();
  }
}
main().catch((err) => {
  console.error(err instanceof Error ? err.message : "Startup failed");
  process.exitCode = 1;
});
