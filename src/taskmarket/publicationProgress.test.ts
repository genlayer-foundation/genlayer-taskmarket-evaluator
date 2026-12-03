import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { CaseNotices, type LiveCase } from "./notices.js";
import { Journal } from "./store.js";
import { digest, type Job } from "./model.js";

it("keeps the original age of unacknowledged case links and later updates across retries and restart", async () => {
  const dir = mkdtempSync(join(tmpdir(),"court-publication-progress-"));
  const db = new Journal(join(dir, "journal"));
  try {
    const pilot: Job = JSON.parse(readFileSync("examples/taskmarket/settled-pilot.json", "utf8"));
    db.track(digest("enrolled before upgrade"), pilot.agreement);
    const old = db.get(digest("enrolled before upgrade"))!;
    let now = Date.now();
    const io = { base: "https://court.example", now: () => now, publish: vi.fn(async (_record: LiveCase) => {}),
      id: vi.fn(), observe: vi.fn(), reasons: vi.fn(), send: vi.fn() };
    const pending = (id: string) => db.db.prepare("SELECT since_ms FROM pending_case_publications WHERE task=?").get(id)?.since_ms;
    let service = new CaseNotices(db, io);
    expect(pending(old.id)).toBe(Math.floor(Date.parse(old.updated) / 1000) * 1000);
    await service.update(old);
    expect(pending(old.id)).toBeUndefined();

    db.track(digest("new enrollment"), pilot.agreement);
    const job = db.get(digest("new enrollment"))!;
    const first = pending(job.id);
    expect(typeof first).toBe("number");
    io.publish.mockRejectedValueOnce(Error("publisher unavailable"));
    await expect(service.update(job)).rejects.toThrow("unavailable");
    now += 60_000;
    service = new CaseNotices(db, io);
    io.publish.mockRejectedValueOnce(Error("publisher unavailable"));
    await expect(service.update(job)).rejects.toThrow("unavailable");
    expect(pending(job.id)).toBe(first);
    await service.update(job);
    expect(pending(job.id)).toBeUndefined();
    io.publish.mockClear();
    await service.update(job);
    expect(io.publish).not.toHaveBeenCalled();

    job.submissionClosedAt = Math.floor(now / 1000);
    io.publish.mockRejectedValueOnce(Error("lost acknowledgment"));
    await expect(service.update(job)).rejects.toThrow("lost acknowledgment");
    expect(pending(job.id)).toBe(now);
    // The failed update could have reached S3. Re-acknowledge even if the body reverts.
    delete job.submissionClosedAt;
    service = new CaseNotices(db, io);
    now += 60_000;
    await service.update(job);
    expect(io.publish).toHaveBeenCalledTimes(2);
    expect(pending(job.id)).toBeUndefined();
  } finally { db.close(); rmSync(dir, {recursive:true, force:true}); }
});
