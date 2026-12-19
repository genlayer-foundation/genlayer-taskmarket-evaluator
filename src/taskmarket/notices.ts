import {publicSettlement,type PublicLifecycle} from "./publicSettlement.js";
import { request } from "node:http";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Address, Hash } from "viem";
import { api, address, settlementNetwork, type BountyEntryIssue, type Decision, type Job, type Judgment } from "./model.js";
import { observeRuling, provisionalReasons, publicRulingId, type LiveRuling } from "./bradbury.js";
import { decisionHistory, type DecisionSnapshot } from "./juryRounds.js";
import { cli } from "./tempo.js";
import type { Journal } from "./store.js";

const appealGuide = "When Bradbury offers an appeal, either party can ask a larger GenLayer jury to review the provisional ruling. Have a Bradbury wallet funded with test GEN before judging starts. The quote covers the bond and extra jury work. Allow for gas too. A failed appeal can cost you the bond. The appeal must reach the chain before its deadline. A Taskmarket appeal is separate.";
export type CaseMilestone = LiveRuling & { originalJury?: Hash; history?: DecisionSnapshot[]; juryStale?: true; milestone: string; entryIssue?: BountyEntryIssue; entryTx?: Hash; score?: number; evidenceLimited?: true; refreshPending?: true; tx?: Hash; evmTx?: Hash; bradburyPhase?: 2 | 3; webDomains?: string[] };
export type LiveCase = PublicLifecycle & { submissionClosedAt?: number; evaluatorVerdict?: Decision["verdict"]; id: Hash; network: string; phase: string; bounty?: { deadline?: number; winner?: Address; winningEntry?: Hash; verdict?: string }; milestones: CaseMilestone[] };
type IO = {
  base: string;
  publish: (record: LiveCase) => Promise<void>;
  send: (recipient: Address, title: string, body: string, key: string) => Promise<void | "no-inbox">;
  id: typeof publicRulingId;
  observe: typeof observeRuling;
  reasons: typeof provisionalReasons;
  now: () => number;
};
function participants(job: Job) {
  return [...new Set([job.evidence!.requester, ...(job.bountyEntries ?? [job.evidence!]).map(e => e.worker)])];
}
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
function beforeJuryStatus(job: Job) {
  const bounty = job.agreement.mode === "bounty";
  if (job.phase === "tracked") {
    if (job.submissionClosedAt) return "No submission received";
    if (bounty && job.collectingEntries) return "Verifying entries";
    const waiting = bounty ? "Awaiting close of entries" : "Awaiting submission";
    return job.imagePolicy ? waiting + " · still images accepted" : waiting;
  }
  if (job.phase === "window_closed" || job.message === "Evaluation deadline passed") return "Evaluator deadline passed";
  // Only expose known collection failures. Journal messages can contain private details.
  if (!bounty && job.phase === "review" && !job.judgments.length && !job.decision && !job.settlement) {
    switch (job.message) {
      case "Submission exceeds text budget": return "Submission exceeds 48 KiB";
      case "Unsupported submission media type": return "Unsupported submission format";
      case "Submission contains invalid UTF-8": return "Invalid UTF-8 submission";
    }
  }
  return "No submission evaluated";
}
function needsHistory(m: CaseMilestone) {
  return m.bradburyPhase === 3 && m.status === "Finalized" &&
    (!m.rounds?.length || m.juryStale || m.refreshPending);
}

// Describe delivery separately from the jury decision. Only fixed public
// phases can leave the worker. Never publish journal messages or CLI output.
export function publicCasePhase(job: Pick<Job, "phase" | "decision" | "evaluateTx" | "message">) {
  if (job.phase !== "ready" || !job.decision) return job.phase;
  if (job.evaluateTx) return "verdict_receipt_pending";
  const reason = /^Taskmarket task evaluate failed \(([a-z_]+|HTTP \d{3})\)$/.exec(job.message ?? "")?.[1];
  if (!reason) return "ready";
  switch (reason) {
    case "intent_in_flight": case "intent_completion_deferred": return "verdict_processing";
    case "idempotency_key_reused": case "idempotency_key_conflict": case "idempotency_key_payload_mismatch":
      return "verdict_reconciliation";
    case "payment_rejected": case "payment_preflight_rejected": case "payment_landed_action_refused":
      return "verdict_fee_check";
    case "recipient_receive_policy_blocked": return "award_restricted";
    case "payee_tap_required": return "award_tap_required";
    case "task_requirement_not_met": return "verdict_requirement_unmet";
    case "invalid_input": case "HTTP 400": case "HTTP 422": return "verdict_not_accepted";
    case "rate_limited": case "HTTP 429": return "verdict_rate_limited";
    default: return "verdict_retrying";
  }
}

// deploy/aws/host.py limits each PUT to 512,000 bytes. Keep the full journal
// and only compact the public copy when a large bounty crosses that limit.
const caseByteLimit = 512_000;
export function casePayload(record: LiveCase): string {
  // Older publishers reject unknown keys. The site derives evidenceLimited
  // from the contract's fixed error prefix.
  const encode = (data: LiveCase) => JSON.stringify(data, (key, value) => key === "evidenceLimited" ? undefined : value);
  if (!record.bounty) return encode(record);
  // Reserve [] on finalized entries for the link below. A genuinely
  // missing roster must keep polling while the worker repairs it.
  const entries = record.milestones.map(m =>
    m.status === "Finalized" && m.bradburyPhase === 3 && m.entryTx && m.rounds?.length === 0
      ? {...m, rounds:undefined} : m);
  const full = encode({...record, milestones:entries});
  if (Buffer.byteLength(full) <= caseByteLimit) return full;

  // The last snapshot usually duplicates the current ruling. For multiple
  // decisions keep every step and share only the identical final result.
  const milestones = entries.map(m => {
    const history = m.history;
    const h = history?.at(-1);
    if (m.status !== "Finalized" || !history || !h || h.decision !== m.decision || h.status !== m.status ||
        h.deadline !== m.deadline || JSON.stringify(h.result) !== JSON.stringify(m.result)) return m;
    return {...m, history:history.length === 1 ? undefined : [...history.slice(0,-1), {...h, result:undefined}]};
  });
  const compact = encode({...record, milestones});
  let bytes = Buffer.byteLength(compact);
  if (bytes <= caseByteLimit) return compact;

  // An empty roster links to the full Phase 3 receipt. Prefer retaining
  // unscored jury details and replace the largest finalized rosters first.
  const candidates = milestones.flatMap((m, index) =>
    m.status === "Finalized" && m.bradburyPhase === 3 && m.entryTx && m.tx && /^0x[0-9a-f]{64}$/i.test(m.tx) &&
      !m.juryStale && !m.refreshPending && m.rounds?.length
      ? [{index, scored:m.score != null, saving:Buffer.byteLength(JSON.stringify(m.rounds)) - 2}] : []);
  candidates.sort((a,b) => Number(b.scored) - Number(a.scored) || b.saving - a.saving);
  for (const {index,saving} of candidates) {
    milestones[index] = {...milestones[index], rounds:[]};
    bytes -= saving;
    if (bytes <= caseByteLimit) return encode({...record, milestones});
  }
  // Leave the publication pending rather than dropping reasons or live data.
  throw new Error("Bounty case exceeds publisher limit after compaction");
}

export function noticeIO(): IO {
  const base = new URL(process.env.TASKMARKET_PUBLIC_URL ?? "https://taskmarket.internetcourt.org").origin;
  const mailboxes = new Map<Address, string>();
  return {
    base, id: publicRulingId, observe: observeRuling, reasons: provisionalReasons, now: Date.now,
    async publish(record) {
      const payload = casePayload(record);
      await new Promise<void>((resolve, reject) => {
        const req = request({ socketPath: process.env.TASKMARKET_PUBLISH_SOCKET ?? "/run/taskmarket-live/publish.sock",
          method: "PUT", path: "/" + record.id, headers: { "Content-Length": Buffer.byteLength(payload) } }, res => {
          res.resume();
          res.on("end", () => res.statusCode === 204 ? resolve() : reject(new Error("Case publication failed")));
          res.on("error", reject);
        });
        req.setTimeout(10000, () => req.destroy(new Error("Case publication timed out")));
        req.on("error", reject);
        req.end(payload);
      });
    },
    async send(recipient, title, body, key) {
      let mailbox = mailboxes.get(recipient);
      if (!mailbox) {
        const response = await fetch(api + "/api/agents/stats?address=" + recipient, { signal: AbortSignal.timeout(5000), redirect: "error" });
        if (!response.ok) throw new Error("Participant directory unavailable");
        const stats = z.object({ address, emailAddress: z.string().regex(/^[a-z0-9._+-]+@taskmarket\.dev$/i).nullish() }).parse(await response.json());
        if (stats.address !== recipient) throw new Error("Participant address mismatch");
        if (!stats.emailAddress) return "no-inbox";
        mailbox = stats.emailAddress;
        mailboxes.set(recipient, mailbox);
      }
      z.object({ sent: z.literal(true) }).parse(await cli(["email", "send", "--to", mailbox, "--subject", title, "--body", body], key));
    },
  };
}

export class CaseNotices {
  private working = new Map<string, Promise<void>>();
  private historyCursor = new Map<Hash, number>();
  private readCursor = new Map<string, number>();
  private nextBackfill = 0;
  private backfill?: Promise<void>;
  private sending = new Map<string, Promise<void>>();
  // Every delivery may spawn a Taskmarket CLI. Keep only one running across all jobs.
  private queued = new Map<string, { expires?: number; deliver: () => Promise<void> }>();
  private retryAfter = new Map<string, number>();
  private reasons = new Map<string, NonNullable<LiveRuling["result"]>>();
  constructor(private journal: Journal, private io: IO) {
    journal.db.exec(`CREATE TABLE IF NOT EXISTS live_cases (task TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pending_case_publications (task TEXT PRIMARY KEY, since_ms INTEGER NOT NULL);
      CREATE TRIGGER IF NOT EXISTS queue_first_case_publication AFTER INSERT ON jobs
        WHEN json_extract(NEW.record,'$.scenario') IS NULL AND json_extract(NEW.record,'$.phase') IN ('tracked','window_closed')
        BEGIN
          INSERT OR IGNORE INTO pending_case_publications VALUES(NEW.id, CAST(strftime('%s','now') AS INTEGER)*1000);
        END;
      CREATE TABLE IF NOT EXISTS archived_case_backfills (task TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS notice_deliveries (task TEXT, event TEXT, wallet TEXT, PRIMARY KEY(task,event,wallet));
      CREATE TABLE IF NOT EXISTS notice_skips (task TEXT, event TEXT, wallet TEXT, PRIMARY KEY(task,event,wallet));`);
    // Include cases enrolled before this worker version installed the trigger.
    journal.db.prepare(`INSERT OR IGNORE INTO pending_case_publications
      SELECT j.id, COALESCE(CAST(strftime('%s',json_extract(j.record,'$.updated')) AS INTEGER)*1000, ?)
      FROM jobs AS j LEFT JOIN live_cases AS l ON l.task=j.id
      WHERE l.task IS NULL AND json_extract(j.record,'$.scenario') IS NULL
        AND json_extract(j.record,'$.phase') IN ('tracked','evaluating','ready','appealing','window_closed')`).run(this.io.now());
  }
  private handled(task: string, event: string, wallet: string) {
    return !!this.journal.db.prepare(
      "SELECT 1 FROM notice_deliveries WHERE task=? AND event=? AND wallet=? UNION ALL " +
      "SELECT 1 FROM notice_skips WHERE task=? AND event=? AND wallet=? LIMIT 1"
    ).get(task,event,wallet,task,event,wallet);
  }
  casePublished(job: Job) {
    const row = this.journal.db.prepare("SELECT body FROM live_cases WHERE task=? AND json_extract(body,'$.phase')='evaluating'").get(job.id);
    if (!row) return false;
    const record = JSON.parse(String(row.body)) as LiveCase;
    return job.judgments.every(j => !j.replaces || record.milestones.some(m=>m.milestone===j.milestone && m.originalJury===j.replaces!.tx));
  }
  private sendNext() {
    if (this.sending.size) return;
    while (this.queued.size) {
      const entries = [...this.queued.entries()];
      const [key, next] = entries.reduce((a,b) => (b[1].expires ?? Infinity) < (a[1].expires ?? Infinity) ? b : a);
      this.queued.delete(key);
      if (next.expires && next.expires * 1000 <= this.io.now()) continue;
      const pending = next.deliver().finally(() => {
        this.sending.delete(key);
        this.sendNext();
      });
      this.sending.set(key, pending);
      return;
    }
  }
  private mail(job: Job, event: string, subject: string, body: string, expires?: number) {
    const task = job.id;
    for (const wallet of participants(job)) {
      const key = digest([settlementNetwork,task,event,wallet].join("/"));
      if (this.handled(task,event,wallet) || this.sending.has(key) || this.queued.has(key) || (this.retryAfter.get(key) ?? 0) > this.io.now()) continue;
      if (expires && expires * 1000 <= this.io.now()) continue;
      // Leave space for appeal notices. Subsequent ticks revisit work outside this bounded queue.
      if (this.queued.size >= (expires ? 256 : 128)) break;
      const deliver = async () => { try {
        const outcome = await this.io.send(wallet, subject, body, key);
        const table = outcome === "no-inbox" ? "notice_skips" : "notice_deliveries";
        this.journal.db.prepare(`INSERT OR IGNORE INTO ${table} VALUES(?,?,?)`).run(task,event,wallet);
        this.retryAfter.delete(key);
      } catch {
        this.retryAfter.set(key, this.io.now() + 5000);
        console.error("Participant notice pending", task, event, wallet);
      } };
      this.queued.set(key, {expires, deliver});
      this.sendNext();
    }
  }
  // Each live jury can fan out into simultaneous roster and appeal reads.
  // Limit each case independently so one big bounty cannot queue other cases.
  // Stop starting RPCs on a slow pass, finish rendering every entry in posted
  // order and start the next pass with the first deferred entry.
  private async caseReads<T>(task: Hash, pass: "rulings" | "reasons", count: number,
    visit: (index: number, read: boolean) => Promise<T>): Promise<T[]> {
    const key = task + ":" + pass;
    const start = this.readCursor.get(key) ?? 0;
    const until = this.io.now() + (pass === "rulings" ? 6000 : 2000);
    const results = new Array<T>(count);
    let next = 0, deferred: number | undefined;
    const worker = async () => {
      while (next < count) {
        const index = (start + next++) % count;
        if (this.io.now() >= until) deferred ??= index;
        results[index] = await visit(index, deferred === undefined);
      }
    };
    await Promise.all(Array.from({length:Math.min(count,4)}, worker));
    if (deferred === undefined) this.readCursor.delete(key);
    else this.readCursor.set(key,deferred);
    return results;
  }
  private async milestone(job: Job, j: Judgment, read: boolean, previous?: CaseMilestone, repairTx?: Hash): Promise<CaseMilestone> {
    if (j.entryIssue) return {milestone:j.milestone, status:"Ineligible entry", entryIssue:j.entryIssue};
    let tx = j.tx ?? (previous?.tx===j.replaces?.tx ? undefined : previous?.tx);
    if (!tx && read) {
      try { tx = await this.io.id(j); }
      catch { /* Retry this ID next tick without suppressing the other appeal links. */ }
    }
    if (!tx && j.replaces) return {milestone:j.milestone,status:"Awaiting replacement jury"};
    if (!tx) return { milestone:j.milestone, status:job.phase === "window_closed" || job.message === "Evaluation deadline passed"
      ? "Evaluator deadline passed" : "Awaiting jury" };
    if (j.bradburyPhase !== 3) {
      const archived = { milestone: j.milestone, tx, evmTx: j.evmTx, bradburyPhase: 2 as const };
      if (!j.result) return { ...archived, status: "Phase 2 ruling pending verification" };
      return { ...previous, ...archived, status: "Finalized", result: { verdict: j.result.verdict, reasoning: j.result.reasoning.slice(0,6000) } };
    }
    const identity = { milestone: j.milestone, tx, evmTx: j.evmTx, bradburyPhase: 3 as const };
    // A finalized round history is immutable even if consensus produced no score.
    // The evaluator may finish verifying its result after the public status changed.
    if (previous?.tx === tx && previous.bradburyPhase === 3 && previous.status === "Finalized" &&
        (!needsHistory(previous) || tx !== repairTx)) {
      const cached = { ...previous, ...identity };
      if (j.result) {
        cached.result = { verdict: j.result.verdict, reasoning: j.result.reasoning.slice(0,6000) };
        const history = decisionHistory(previous.history ?? [], cached);
        if (history.length) cached.history = history;
      }
      return cached;
    }
    const observation = read ? await this.io.observe(tx).catch(() => undefined) : undefined;
    if (!observation) {
      if (previous?.tx === tx) return {...previous, ...identity, ...(previous.quote && {quoteStale:true}), refreshPending:true};
      return { ...identity, status: "Checking Bradbury" };
    }
    const result = observation.decision && (this.reasons.get(tx + ":" + observation.decision) ??
      (previous?.tx === tx && previous.decision === observation.decision && previous.status === observation.status ? previous.result : undefined));
    const ruling = j.result ?? result;
    const state = { ...identity, ...observation,
      ...(ruling ? { result: { verdict: ruling.verdict, reasoning: ruling.reasoning.slice(0,6000) } } : {}) };
    const prior = previous?.tx === tx ? previous : undefined;
    const history = decisionHistory(prior?.history ?? (prior ? decisionHistory([],prior) : []), state);
    return {...state, ...(history.length && {history}),
      ...(observation.quoteStale && prior?.quote && prior.decision === state.decision && prior.deadline === state.deadline && {quote:prior.quote}),
      ...(observation.rounds === undefined && prior?.rounds && {rounds:prior.rounds, juryStale:true as const})};
  }
  private async loadReasons(job: Job, j: Judgment, m: CaseMilestone) {
    if (m.refreshPending || !m.tx || !m.decision || m.status !== "Accepted" || m.result) return;
    const result = await this.io.reasons(job,j,m.tx);
    if (!result) return;
    const latest = await this.io.observe(m.tx,true);
    if (latest.decision === m.decision && latest.status === m.status) this.reasons.set(m.tx + ":" + m.decision, result);
  }
  async update(job: Job) {
    if (job.scenario) return;
    const saved = this.journal.db.prepare("SELECT body FROM live_cases WHERE task=?").get(job.id);
    const pending = this.journal.db.prepare("SELECT 1 FROM pending_case_publications WHERE task=?").get(job.id);
    const previous: LiveCase | undefined = saved ? JSON.parse(String(saved.body)) : undefined;
    if (!job.evidence && job.phase !== "tracked" && job.phase !== "window_closed" && !previous && !pending) return;
    // Older settled jobs can predate live pages. Backfill the jury without messaging past participants.
    const legacy = job.phase === "settled" && job.judgments.length > 0 && job.judgments.every(j => j.entryIssue || (j.tx && j.result));
    if (legacy && !previous) this.journal.db.prepare("INSERT OR IGNORE INTO archived_case_backfills VALUES(?)").run(job.id);
    const archive = legacy && (job.judgments.every(j => !j.bradburyPhase) ||
      Boolean(this.journal.db.prepare("SELECT 1 FROM archived_case_backfills WHERE task=?").get(job.id)));
    const settlement=publicSettlement(job);
    // Keep an undelivered selection on the bounty, separate from the marketplace receipt.
    const evaluatorVerdict = job.settledOutsideCourt ? undefined : job.decision?.verdict;
    const projectFunding=job.project && {projectId:job.project.id,tx:job.project.fundingTx};
    if (job.evidence && ["settled","disputed","review"].includes(job.phase)) {
      if (!previous && !pending && !archive && !settlement && !job.nativeDispute) return;
      const recipients = participants(job);
      const complete = previous?.milestones.every((m,i) => {
        const j = job.judgments[i];
        if (j?.tx && (j.tx !== m.tx || (j.result && !m.result) || (j.result?.success && m.score !== j.result.score))) return false;
        if (!m.tx) return job.message !== "Evaluation deadline passed" || m.status === "Evaluator deadline passed";
        if (!m.bradburyPhase) return false;
        if (needsHistory(m)) return false;
        if (archive) return m.status === "Finalized";
        return m.status === "Canceled" || (m.status === "Finalized" &&
          (!m.result || recipients.every(w => this.handled(job.id, "final:" + m.tx, w))));
      });
      if (!pending && previous?.phase === job.phase && previous.evaluatorVerdict === evaluatorVerdict && complete && JSON.stringify(previous.settlement) === JSON.stringify(settlement) &&
          JSON.stringify(previous.nativeDispute) === JSON.stringify(job.nativeDispute) &&
          JSON.stringify(previous.marketAppeal) === JSON.stringify(job.marketAppeal) &&
          JSON.stringify(previous.projectFunding) === JSON.stringify(projectFunding)) return;
    }
    const submissionClosedAt = job.phase === "tracked" ? job.submissionClosedAt : undefined;
    const faucetDomains = job.faucetReportUrl ? [new URL(job.faucetReportUrl).hostname] : undefined;
    // Rotate one historical repair per case per tick. New transactions, live
    // decisions and appeal windows must never wait behind a large old bounty.
    const stale = previous?.milestones.filter(m => m.tx && needsHistory(m)) ?? [];
    const cursor = this.historyCursor.get(job.id) ?? 0;
    const repairTx = stale.length ? stale[cursor % stale.length].tx : undefined;
    if (repairTx) this.historyCursor.set(job.id, cursor + 1);
    else this.historyCursor.delete(job.id);
    const milestones: CaseMilestone[] = job.evidence ? await this.caseReads(job.id, "rulings", job.judgments.length, async (i,read) => {
      const j = job.judgments[i];
      const record = await this.milestone(job, j, read, previous?.milestones.find(m => m.milestone === j.milestone), repairTx);
      const domains = faucetDomains ?? (j.entryTx ? job.agreement.milestones[0] : job.agreement.milestones.find(m => m.id === j.milestone))?.webDomains;
      const evidenceLimited = job.juryPolicy === "proposal-review/v4" && record.result?.verdict === "error" &&
        record.result.reasoning.startsWith("The agreed files cannot establish: ");
      return { ...record, ...(j.replaces && {originalJury:j.replaces.tx}), ...(domains && {webDomains:domains}),
        ...(j.entryTx && {entryTx:j.entryTx}), score:j.result?.success ? j.result.score : undefined,
        evidenceLimited:evidenceLimited ? true as const : undefined };
    }) : job.agreement.milestones.map(m => ({
      milestone: m.id, webDomains: faucetDomains ?? m.webDomains,
      status: beforeJuryStatus(job),
    }));
    const record: LiveCase = { id: job.id, network: settlementNetwork, phase: publicCasePhase(job), submissionClosedAt, evaluatorVerdict, milestones, settlement, projectFunding, nativeDispute:job.nativeDispute, marketAppeal:job.marketAppeal,
      ...(job.agreement.mode === "bounty" && {bounty:{deadline:job.bountyDeadline, verdict:job.decision?.verdict,
        winningEntry:job.decision?.winningEntry, winner:job.decision?.verdict === "approve" ? job.decision.worker : undefined}}) };
    const body = JSON.stringify(record);
    if (body !== saved?.body || pending) {
      this.journal.db.prepare("INSERT OR IGNORE INTO pending_case_publications VALUES(?,?)").run(job.id,this.io.now());
      await this.io.publish(record);
      const db = this.journal.db;
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare("INSERT OR REPLACE INTO live_cases VALUES(?,?)").run(job.id,body);
        db.prepare("DELETE FROM pending_case_publications WHERE task=?").run(job.id);
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
    }
    if (!job.evidence || archive || (job.phase === "settled" && job.completedAt)) return;
    const link = this.io.base + "/case?network=" + settlementNetwork + "&task=" + job.id;
    const ref = "\n\nLive case: " + link;
    const tag = "Internet Court · ";
    if (job.phase === "evaluating" && job.judgments.some(j => !j.entryIssue)) this.mail(job, "invite:" + job.evidence.submitTx, tag + "follow your case", appealGuide + ref);
    for (const m of milestones) {
      if (!m.tx || m.refreshPending) continue;
      const details = "\nMilestone: " + m.milestone + "\nBradbury ruling ID: " + m.tx + ref;
      if (m.status === "Finalized") {
        if (m.result) this.mail(job, "final:" + m.tx, tag + "final jury ruling on " + m.milestone,
          "GenLayer finalized the ruling. The GenLayer appeal window is closed. Ruling: " + m.result.verdict + " — " + m.result.reasoning.slice(0,3000) + details);
      } else if (m.decision && m.deadline && this.io.now() < m.deadline * 1000) {
        const info = m.result ? m.result.verdict + " — " + m.result.reasoning.slice(0,3000) : m.status + ". See the live case for the jury’s reasons as they arrive.";
        const available = m.quote && !m.quoteStale;
        const guidance = available ? appealGuide : m.quoteStale
          ? "The appeal quote could not be verified. Check the live case for updates."
          : "Bradbury is not accepting an appeal on this decision right now. Check the live case for updates.";
        const subject = m.result ? "jury reasons for " : available ? "appeal window open for " : "provisional decision for ";
        this.mail(job, "decision:" + m.tx + ":" + m.decision + (m.result ? ":reasons" : ""), tag + subject + m.milestone,
          "Provisional ruling: " + info + (available ? "\nAppeal deadline: " : "\nDecision deadline: ") +
          new Date(m.deadline*1000).toISOString() + " (UTC). " + guidance + details, m.deadline);
      } else if (!m.decision && ["Pending","Proposing","Committing","Revealing","Leader revealing","Checking Bradbury"].includes(m.status)) {
        this.mail(job,"ruling:" + m.tx,tag + "jury transaction available", "Your jury transaction is public. Watch the case for its decision and appeal deadline." + details);
      }
    }
    await this.caseReads(job.id, "reasons", milestones.length, async (i,read) => {
      if (read) await this.loadReasons(job,job.judgments[i],milestones[i]).catch(() => {});
    });
  }
  tick() {
    const backfills: Job[] = [];
    const missingJury = this.journal.db.prepare(`SELECT 1 FROM live_cases, json_each(body,'$.milestones') m
      WHERE task=? AND json_extract(body,'$.phase')='settled' AND json_extract(m.value,'$.bradburyPhase')=3
      AND (coalesce(json_array_length(m.value,'$.rounds'),0)=0 OR json_extract(m.value,'$.juryStale')=1
           OR json_extract(m.value,'$.refreshPending')=1) LIMIT 1`);
    const start = (job:Job) => {
      const update = this.update(job).catch(() => console.error("Live case update pending",job.id)).finally(() => this.working.delete(job.id));
      this.working.set(job.id,update);
      return update;
    };
    for (const job of this.journal.list()) {
      if (this.working.has(job.id)) continue;
      if (job.phase === "settled" && missingJury.get(job.id)) backfills.push(job);
      else start(job);
    }
    // New decisions, appeal quotes and first publications run immediately.
    // Give one already-settled case per worker tick a turn for historical reads.
    if (backfills.length && !this.backfill) {
      const job = backfills[this.nextBackfill++ % backfills.length];
      this.backfill = start(job).finally(() => {this.backfill=undefined;});
    }
  }
  async drain() {
    await Promise.all(this.working.values());
    while (this.sending.size) await Promise.all(this.sending.values());
  }
}
