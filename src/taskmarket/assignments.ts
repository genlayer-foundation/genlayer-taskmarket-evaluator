import {verifyPublicProjectScope} from "./projects.js";
import type {Address, Hash} from "viem";
import {taskDetail} from "./evidence.js";
import {address, digest, hash, Review} from "./model.js";
import {checkSettings, UnsupportedPosting} from "./eligibility.js";
import {postedTerms} from "./postedTerms.js";
import type {Journal} from "./store.js";
import {assignedTasks, finalizedHeight, state} from "./tempo.js";

const blockRange = 100_000n;
const recheckBlocks = 50_000n;
const recheckIntervalMs = 5 * 60_000;
const ports = {assignedTasks, finalizedHeight, state, taskDetail, now:Date.now};

// Only this subtype can enter the public projection after independent visibility and identity checks.
class PublicPostingIssue extends UnsupportedPosting {}

export class Assignments {
  private nextRecheckAt = 0;

  constructor(private journal: Journal, private wallet: Address, private io = ports) {
    journal.db.exec(`
      CREATE TABLE IF NOT EXISTS assignment_scans (wallet TEXT PRIMARY KEY, first_block INTEGER NOT NULL, next_block INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS assignment_worker (id INTEGER PRIMARY KEY CHECK(id=1), wallet TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS assignment_queue (wallet TEXT NOT NULL, task TEXT NOT NULL, retry_at INTEGER NOT NULL DEFAULT 0,
        reason TEXT, PRIMARY KEY(wallet,task));
      CREATE TABLE IF NOT EXISTS assignment_public_issues (task TEXT PRIMARY KEY, code TEXT NOT NULL, checked_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS assignment_migrations (wallet TEXT, name TEXT, PRIMARY KEY(wallet,name));`);
    const db = journal.db;
    db.exec("BEGIN IMMEDIATE");
    try {
      // Old wallets retain their cursors for recovery. The host monitors only the signing worker's cursor.
      db.prepare("INSERT INTO assignment_worker VALUES(1,?) ON CONFLICT(id) DO UPDATE SET wallet=excluded.wallet WHERE wallet!=excluded.wallet").run(wallet);
      const migration = db.prepare("INSERT OR IGNORE INTO assignment_migrations VALUES(?,?)").run(wallet,"public-eligibility-v1");
      // Reassess older held postings under the new rules through the normal bounded queue.
      if (migration.changes) db.prepare("UPDATE assignment_queue SET retry_at=0 WHERE wallet=? AND retry_at>0").run(wallet);
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }

  private async range(from: bigint, to: bigint, direction: "forward" | "backfill" | "recheck") {
    const ids = await this.io.assignedTasks(this.wallet,from,to);
    const db = this.journal.db;
    db.exec("BEGIN IMMEDIATE");
    try {
      const queue = db.prepare(`INSERT OR IGNORE INTO assignment_queue(wallet,task)
        SELECT ?,? WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE id=?)`);
      for (const id of ids) {
        const task = hash.parse(id);
        queue.run(this.wallet,task,task);
      }
      if (direction === "backfill") db.prepare("UPDATE assignment_scans SET first_block=? WHERE wallet=?").run(from,this.wallet);
      if (direction === "forward") db.prepare(`INSERT INTO assignment_scans VALUES(?,?,?)
        ON CONFLICT(wallet) DO UPDATE SET next_block=excluded.next_block`).run(this.wallet,from,to+1n);
      db.exec("COMMIT");
    } catch (error) {db.exec("ROLLBACK"); throw error;}
  }

  private async scan() {
    const head = await this.io.finalizedHeight();
    const saved = this.journal.db.prepare("SELECT * FROM assignment_scans WHERE wallet=?").get(this.wallet);
    // Start at the head so a new posting never waits for the first historical sweep.
    const nearHead = head >= blockRange ? head-blockRange+1n : 0n;
    const next = saved ? BigInt(saved.next_block as number) : nearHead;
    if (next <= head) await this.range(next, next+blockRange-1n < head ? next+blockRange-1n : head,"forward");
    const first = saved ? BigInt(saved.first_block as number) : nearHead;
    if (first > 0n) await this.range(first > blockRange ? first-blockRange : 0n,first-1n,"backfill");

    // A successful log read can omit a recent assignment. Revisit the finalized
    // tail at startup and periodically, without moving either cursor or touching retries.
    const now = this.io.now();
    if (saved && next <= head+1n && next+blockRange > head && now >= this.nextRecheckAt) {
      this.nextRecheckAt = now + recheckIntervalMs;
      await this.range(head >= recheckBlocks ? head-recheckBlocks+1n : 0n,head,"recheck");
    }
  }

  private async enroll(id: Hash) {
    if (this.journal.get(id)) return;
    const s = await this.io.state(id);
    if (s.task.id !== id) throw new Error("Waiting for the assigned task on Tempo");
    if (address.parse(s.config.evaluator) !== this.wallet || s.verdict.issued || [4,5,6,8,9].includes(s.task.status)) return;
    const t = await this.io.taskDetail(id); // Anonymous API verifies the chain and task ID.
    if (t.evaluator !== this.wallet || t.requester !== address.parse(s.task.requester) ||
        digest("TMP.mode." + t.mode).slice(0, 10) !== s.task.mode)
      throw new Error("Waiting for the public assignment to match Tempo");
    if (t.taskVisibility !== "public" || t.hasAccessPassword ||
        !["public","reveal_all","winner_only","never"].includes(t.submissionVisibility))
      throw new Review("Assignment visibility does not permit publication");
    const project = await verifyPublicProjectScope(t,s.project);
    try {
      if (t.submissionVisibility !== "public") throw new UnsupportedPosting("submissions");
      checkSettings({mode:t.mode, publicEvidence:true, workerStake:Boolean(s.task.stakeRequired || s.task.stakeAmount), evaluatorStake:s.config.evaluatorStake !== 0n,
        hasFees:Boolean(s.task.feeBps || s.config.evaluatorFeeBps || t.platformFeeBps),
        transformingHook:s.transformingHook, selfAssigned:t.requester === this.wallet});
      const agreement = postedTerms({mode:t.mode,description:t.description,reward:s.task.reward,feeBps:s.config.evaluatorFeeBps});
      this.journal.track(id,agreement,digest(t.description),project,t.description);
    } catch (error) {
      if (error instanceof UnsupportedPosting && t.hasAccessPassword === false) throw new PublicPostingIssue(error.code);
      throw error;
    }
  }

  async tick() {
    try { await this.scan(); } catch (error) {console.error("Assignment scan pending", error instanceof Error ? error.message : "Tempo unavailable");}
    // One unavailable or unsupported posting cannot hold the cursor or block other cases.
    const db = this.journal.db;
    const rows = db.prepare("SELECT task,retry_at FROM assignment_queue WHERE wallet=? AND retry_at<=? ORDER BY retry_at,rowid LIMIT 12")
      .all(this.wallet,this.io.now());
    for (const row of rows) {
      const id = hash.parse(row.task);
      try {
        await this.enroll(id);
        db.prepare("DELETE FROM assignment_public_issues WHERE task=?").run(id);
        db.prepare("DELETE FROM assignment_queue WHERE wallet=? AND task=?").run(this.wallet,id);
      } catch (error) {
        if (error instanceof PublicPostingIssue)
          db.prepare("INSERT INTO assignment_public_issues VALUES(?,?,?) ON CONFLICT(task) DO UPDATE SET code=excluded.code,checked_at=excluded.checked_at")
            .run(id,error.code === "faucet" ? "web" : error.code,this.io.now());
        else db.prepare("DELETE FROM assignment_public_issues WHERE task=?").run(id);
        const reason = error instanceof Error ? error.message.slice(0,250) : "Assignment lookup unavailable";
        // A posting can reach Tempo before its public metadata is ready. Allow
        // one early recheck, then keep the hourly backoff for persistent holds.
        let delay = 30_000;
        if (error instanceof PublicPostingIssue) delay = 300_000;
        else if (error instanceof Review) delay = row.retry_at === 0 ? 300_000 : 3_600_000;
        db.prepare("UPDATE assignment_queue SET retry_at=?,reason=? WHERE wallet=? AND task=?")
          .run(this.io.now()+delay,reason,this.wallet,id);
      }
    }
  }
}
