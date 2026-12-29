import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { chainId } from "./model.js";
import { cli } from "./tempo.js";

// Exercise the installed binary and its network selection without a wallet,
// signature or API call. Older CLIs cannot bind a payment to the verdict.
it("supports Taskmarket wallet proofs for evaluator requests", async () => {
  const home = await mkdtemp(join(tmpdir(), "ic-cli-test-"));
  try {
    const taskId = "0x" + "ab".repeat(32);
    const worker = "0x" + "22".repeat(20);
    const path = "/api/tasks/" + taskId + "/evaluate";
    const file = join(home, "request.json");
    await writeFile(file, JSON.stringify({
      taskId, verdict: "approve", score: 1000, confidence: 1000,
      awards: [{ worker, amount: "1000000", rank: 1 }],
      evidenceHash: "0x" + "56".repeat(32), chainId,
    }));
    const preview = await cli([
      "payment-text", "--path", path, "--body-file", file,
      "--payer", "0x" + "11".repeat(20), "--payment-number", "0x" + "77".repeat(32),
    ], undefined, home);
    expect(preview).toMatchObject({
      action: "evaluate", chainId, header: "X-Taskmarket-Wallet-Proof",
      text: expect.stringContaining(path),
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 15000);
