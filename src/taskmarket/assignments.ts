import {verifyPublicProject} from "./projects.js";
import type {Address, Hash} from "viem";
import {taskDetail} from "./evidence.js";
import {address, bountyMode, claimMode, digest, hash, Review} from "./model.js";
import {postedTerms} from "./postedTerms.js";
import type {Journal} from "./store.js";
import {assignedTasks, finalizedHeight, state} from "./tempo.js";

const blockRange = 100_000n;
const ports = {assignedTasks, finalizedHeight, state, taskDetail, now:Date.now};

export class Assignments {
  constructor(private journal: Journal, private wallet: Address, private io = ports) {
    journal.db.exec(`
      CREATE TABLE IF NOT EXISTS assignment_scans (wallet TEXT PRIMARY KEY, first_block INTEGER NOT NULL, next_block INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS assignment_queue (wallet TEXT NOT NULL, task TEXT NOT NULL, retry_at INTEGER NOT NULL DEFAULT 0,
        reason TEXT, PRIMARY KEY(wallet,task));`);
  }

  private async range(from: bigint, to: bigint, historical: boolean) {
    const ids = await this.io.assignedTasks(this.wallet,from,to);
    const db = this.journal.db;
    db.exec("BEGIN IMMEDIATE");
    try {
      const queue = db.prepare("INSERT OR IGNORE INTO assignment_queue(wallet,task) VALUES(?,?)");
      for (const id of ids) queue.run(this.wallet,hash.parse(id));
      if (historical) db.prepare("UPDATE assignment_scans SET first_block=? WHERE wallet=?").run(from,this.wallet);
      else db.prepare(`INSERT INTO assignment_scans VALUES(?,?,?)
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
    if (next <= head) await this.range(next, next+blockRange-1n < head ? next+blockRange-1n : head,false);
    const first = saved ? BigInt(saved.first_block as number) : nearHead;
    if (first > 0n) await this.range(first > blockRange ? first-blockRange : 0n,first-1n,true);
  }

  private async enroll(id: Hash) {
    if (this.journal.get(id)) return;
    const s = await this.io.state(id);
    if (s.task.id !== id) throw new Error("Waiting for the assigned task on Tempo");
    if (address.parse(s.config.evaluator) !== this.wallet || s.verdict.issued || [4,5,6,8,9].includes(s.task.status)) return;
    const mode = s.task.mode === bountyMode ? "bounty" : s.task.mode === claimMode ? "claim" : undefined;
    if (!mode || s.task.stakeRequired || s.task.stakeAmount || s.config.evaluatorStake || s.task.feeBps ||
        s.config.evaluatorFeeBps || s.transformingHook || address.parse(s.task.requester) === this.wallet)
      throw new Review("Outside the public, zero-fee, unstaked claim and bounty service terms");
    const t = await this.io.taskDetail(id);
    if (t.evaluator !== this.wallet || t.requester !== address.parse(s.task.requester) || t.mode !== mode)
      throw new Error("Waiting for the public assignment to match Tempo");
    if (t.taskVisibility !== "public" || t.submissionVisibility !== "public" || t.platformFeeBps !== 0 || t.hasAccessPassword)
      throw new Review("Only tasks with public briefs and public submissions can be published");
    const project = await verifyPublicProject(t,s.project);
    const agreement = postedTerms({mode,description:t.description,reward:s.task.reward,feeBps:s.config.evaluatorFeeBps});
    this.journal.track(id,agreement,digest(t.description),project);
  }

  async tick() {
    try { await this.scan(); } catch (error) {console.error("Assignment scan pending", error instanceof Error ? error.message : "Tempo unavailable");}
    // One unavailable or unsupported posting cannot hold the cursor or block other cases.
    const db = this.journal.db;
    const rows = db.prepare("SELECT task FROM assignment_queue WHERE wallet=? AND retry_at<=? ORDER BY retry_at,rowid LIMIT 12")
      .all(this.wallet,this.io.now());
    for (const row of rows) {
      const id = hash.parse(row.task);
      try {
        await this.enroll(id);
        db.prepare("DELETE FROM assignment_queue WHERE wallet=? AND task=?").run(this.wallet,id);
      } catch (error) {
        const reason = error instanceof Error ? error.message.slice(0,250) : "Assignment lookup unavailable";
        db.prepare("UPDATE assignment_queue SET retry_at=?,reason=? WHERE wallet=? AND task=?")
          .run(this.io.now()+(error instanceof Review ? 3_600_000 : 30_000),reason,this.wallet,id);
      }
    }
  }
}
