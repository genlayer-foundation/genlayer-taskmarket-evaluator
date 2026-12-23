import { isDeepStrictEqual } from "node:util";
import { keccak256, sha256 } from "viem";
import { z } from "zod";
import {
  address,
  api,
  chainId,
  claimMode,
  bountyMode,
  diamond,
  digest,
  hash,
  Review,
  bountyEntryIssues,
  compareSubmissions,
  isImagePolicy,
  type BountyEntryIssue,
  type Evidence,
  type Job,
} from "./model.js";
import { verifiedPosting } from "./tempo.js";
import { matchesTaskDescription } from "./description.js";
import { webSources } from "./webSources.js";
import { imageFormat, maxImageBytes, maxImages, renderStill } from "./stillImages.js";

export class SourceNotFound extends Error {}
export const artifactMismatch = "Downloaded artifact differs from the submitted bytes";
const MAX_TEXT = 48 * 1024;
const textDecoder = new TextDecoder("utf-8", { fatal: true });
async function bytes(url: URL, limit: number) {
  const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(20000) });
  if (res.status === 404) throw new SourceNotFound("Public Taskmarket source not found");
  if (!res.ok || !res.body)
    throw new Error("Public Taskmarket evidence unavailable (" + res.status + ")");
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) throw new Review("Public evidence exceeds the supported size");
      parts.push(value);
    }
  } finally {
    await reader.cancel();
  }
  return Buffer.concat(parts);
}
function endpoint(path: string) {
  const url = new URL("/api/tasks/" + path, api);
  url.searchParams.set("chainId", String(chainId));
  return url;
}
async function json(path: string) {
  return JSON.parse(textDecoder.decode(await bytes(endpoint(path), 2_000_000)));
}
const taskSchema = z.object({
  id: hash,
  referenceCode: z.string().nullish(),
  chainId: z.literal(chainId),
  mode: z.string(),
  description: z.string(),
  requester: address,
  hasAccessPassword: z.boolean().optional(),
  taskVisibility: z.string(),
  submissionVisibility: z.string(),
  evaluatorDeadline: z.string().nullable(),
  appealDeadline: z.string().nullable(),
  claimedBy: address.nullable(),
  evaluator: address.nullable(),
  status: z.string(),
  projectId: z.unknown(),
  escrowTxHash: z.string().optional(),
  hooks: z.array(z.unknown()),
  platformFeeBps: z.number(),
});
export async function taskDetail(id: string) {
  const body = await json(id);
  if (body?.chainId !== chainId) throw new Review("Task detail belongs to another network");
  const t = taskSchema.parse(body);
  if (t.id !== id) throw new Review("Task ID differs from the tracked ID");
  return t;
}
export async function indexedSettlement(id: string) {
  const task = await json(id);
  if (task.id !== id || task.chainId !== chainId) return;
  // Expiry has no award transaction in the index. It only prompts an onchain lookup.
  if (task.mode === "bounty" && task.status === "expired" && task.evaluator === null &&
      task.awards?.length === 0 && task.escrow?.booked === "0") return "expired" as const;
  if (task.status !== "completed" || task.awards?.length !== 1) return;
  return hash.parse(task.awards[0].settlementTxHash);
}
const artifactId = z.object({ id: z.string().uuid(), displayOrder: z.number().int() });
const indexedFile = artifactId.extend({ kind: z.literal("file").optional(), keccak256Hash: hash });
const subSchema = z.object({
  id: z.string().uuid(),
  taskId: hash,
  workerAddress: address,
  rejectedAt: z.string().nullable(),
  submitTxHash: hash,
  deliverableHash: hash,
  disclosure: z.unknown().optional(),
  artifacts: z.array(z.union([
    indexedFile.passthrough(),
    artifactId.extend({ kind: z.literal("web_link") }).passthrough(),
    artifactId.extend({
      kind: z.literal("pull_request"), taskId: hash, submissionId: z.string().uuid(), workerAddress: address,
    }).passthrough(),
  ])),
});
const sha256Hash = z.string().regex(/^(0x)?[a-f0-9]{64}$/i);
const fileSchema = z.object({
  fileName: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().int().positive(),
  sha256Hash,
  keccak256Hash: hash,
  displayOrder: z.number().int(),
});
const artifactLimit = z.object({ artifacts: z.array(z.unknown()).max(12) });
const manifestSchema = z.object({
  version: z.literal("taskmarket-artifacts-v1"),
  artifacts: z.array(fileSchema).min(1),
});
const v2Item = z.discriminatedUnion("kind", [
  fileSchema.extend({ kind: z.literal("file"), role: z.string(), mediaKind: z.string() }),
  z.object({
    kind: z.literal("pull_request"), role: z.literal("attachment"), displayOrder: z.number().int(),
    details: z.object({
      host: z.literal("github.com"),
      repo: z.string().regex(/^[a-z0-9-]+\/(?!\.{1,2}$)[a-z0-9_.-]+$/i),
      number: z.number().int().positive().safe(), url: z.string(),
      headCommit: z.string().regex(/^[a-f0-9]{40}$/i), baseBranch: z.string().min(1),
    }).strict().refine(d => d.url.toLowerCase() === `https://github.com/${d.repo.toLowerCase()}/pull/${d.number}`),
  }),
  z.object({
    kind: z.literal("web_link"), role: z.string(), displayOrder: z.number().int(),
    details: z.object({ url: z.string().url(), host: z.string(), captures: z.array(sha256Hash) }).strict(),
  }),
]);
const v2Manifest = z.object({
  version: z.literal("taskmarket-artifacts-v2"),
  artifacts: z.array(v2Item).min(1),
});
// v3 adds the worker's model disclosure to the signed manifest. Keep it
// covered by the original hash, outside the evidence files and jury prompt.
// The public index includes extra storage fields. Only allow the known
// artifact fields in the signed v3 payload itself.
const [fileItem, pullItem, linkItem] = v2Item.options;
const v3Manifest = v2Manifest.extend({
  version: z.literal("taskmarket-artifacts-v3"),
  artifacts: z.array(z.discriminatedUnion("kind", [fileItem.strict(), pullItem.strict(), linkItem.strict()])).min(1),
  disclosure: z.object({
    schema: z.enum(["taskmarket-disclosure-v1", "taskmarket-disclosure-v2"]),
    models: z.array(z.record(z.unknown())).min(1),
  }).passthrough(),
}).strict();
const artifactOwner = z.object({taskId: hash, submissionId: z.string().uuid(), workerAddress: address});

// Check every index row before applying the existing per-entry file limits.
function typedArtifacts(manifest: z.infer<typeof v2Manifest> | z.infer<typeof v3Manifest>, sub: z.infer<typeof subSchema>) {
  const index = sub.artifacts;
  const { artifacts } = manifest;
  const mismatch = "Public artifact index differs from the submitted manifest";
  if (manifest.version === "taskmarket-artifacts-v3") {
    if (!isDeepStrictEqual(manifest.disclosure, sub.disclosure))
      throw new Error("Waiting for the indexed disclosure to match the submitted manifest");
    for (const row of index) {
      const owner = artifactOwner.parse(row);
      if (owner.taskId !== sub.taskId || owner.submissionId !== sub.id || owner.workerAddress !== sub.workerAddress)
        throw new Review(mismatch);
    }
  }
  if (index.length !== artifacts.length || new Set(index.map(a => a.id)).size !== index.length ||
      new Set(artifacts.map(a => a.displayOrder)).size !== artifacts.length)
    throw new Review(mismatch);
  for (const item of artifacts) {
    const row = index.find(a => a.displayOrder === item.displayOrder);
    if (!row || !isDeepStrictEqual(v2Item.parse(row), item)) throw new Review(mismatch);
    if (row.kind === "pull_request" && (row.captureOf != null || row.taskId !== sub.taskId ||
        row.submissionId !== sub.id || row.workerAddress !== sub.workerAddress)) throw new Review(mismatch);
    if (item.kind === "web_link") {
      const captures = index.filter(a => a.kind === "file" && a.captureOf === row.id).map(a => a.sha256Hash);
      if (!isDeepStrictEqual(captures.sort(), [...item.details.captures].sort())) throw new Review(mismatch);
    } else if (row.captureOf != null && !index.some(a => a.kind === "web_link" && a.id === row.captureOf)) {
      throw new Review(mismatch);
    }
  }
  return artifacts;
}
export function previewLocation(raw: string) {
  const u = new URL(raw);
  if (
    u.protocol !== "https:" ||
    !/^taskmarket\.[0-9a-f]{32}\.r2\.cloudflarestorage\.com$/.test(u.hostname) ||
    u.port ||
    u.username ||
    u.password
  )
    throw new Review("Unsupported Taskmarket public storage origin");
  return u;
}
export type Source = {
  deliverable: Evidence["deliverable"];
  worker: Evidence["worker"];
  requester: Evidence["requester"];
  evaluator: Evidence["evaluator"];
};
export async function collectEvidence(
  job: Job,
  source: Source,
  verify: (tx: Evidence["submitTx"]) => Promise<bigint>,
): Promise<Evidence> {
  const t = await validatedTask(job, source.requester, source.evaluator);
  if (t.claimedBy !== source.worker) throw new Review("Assigned claim worker differs from the chain");
  const submission = await currentClaimSubmission(job.id,source.worker,source.deliverable);
  const entry = await readSubmission(job, t, submission, source, await verify(submission.submitTxHash));
  if (entry.entryIssue) throw new Review(entry.entryIssue === bountyEntryIssues.size
    ? "Submission exceeds text budget" : entry.entryIssue === bountyEntryIssues.encoding
      ? "Submission contains invalid UTF-8" : "Unsupported submission media type");
  return entry;
}
export async function currentClaimSubmission(id:Job["id"], worker:Source["worker"], deliverable:Source["deliverable"]) {
  const rows = await submissions(id);
  const matches = rows.filter(s => !s.rejectedAt && s.workerAddress === worker && s.deliverableHash === deliverable);
  if (matches.length !== 1) throw new Error("Waiting for one indexed submission matching the onchain deliverable");
  return matches[0];
}
async function validatedTask(job: Job, requester: Source["requester"], evaluator: Source["evaluator"]) {
  const t = await taskDetail(job.id);
  if (
    t.mode !== (job.agreement.mode ?? "claim") ||
    t.taskVisibility !== "public" ||
    t.submissionVisibility !== "public" ||
    t.hasAccessPassword ||
    (t.projectId == null ? !!job.project : String(t.projectId) !== job.project?.id) ||
    t.platformFeeBps !== 0 ||
    t.requester !== requester ||
    t.evaluator !== evaluator
  )
    throw new Review(
      "Expected a matching public task, evaluator and zero platform fee",
    );
  if (job.postedDescriptionHash ? digest(t.description) !== job.postedDescriptionHash : !matchesTaskDescription(t.description, job.agreement))
    throw new Review("Published task terms differ from enrolled terms");
  const funding = hash.safeParse(t.escrowTxHash);
  const posting = funding.success ? await verifiedPosting(job.id, requester,
    t.mode === "bounty" ? bountyMode : claimMode, funding.data) : undefined;
  return {...t, posting};
}
async function submissions(id: string) {
  const rows = z.array(subSchema).parse(await json(id + "/submissions"));
  if (rows.some(row => row.taskId !== id)) throw new Review("Indexed entry belongs to another task");
  return rows;
}
export async function collectBounty(job: Job, requester: Source["requester"], evaluator: Source["evaluator"],
  count: bigint, verify: (tx: Evidence["submitTx"], worker: Source["worker"], hash: Source["deliverable"]) => Promise<bigint>,
  rejected: (worker: Source["worker"]) => Promise<boolean>) {
  const t = await validatedTask(job,requester,evaluator);
  const rows = (await submissions(job.id)).filter(row => !row.rejectedAt);
  if (BigInt(rows.length) !== count) throw new Error("Waiting for all active bounty submissions to be indexed");
  if (new Set(rows.map(row => row.submitTxHash)).size !== rows.length)
    throw new Review("Duplicate submission transaction in the bounty index");
  const entries: (Evidence & {entryIssue?: BountyEntryIssue})[] = [];
  for (const row of rows) {
    if (row.workerAddress === requester || row.workerAddress === evaluator || await rejected(row.workerAddress))
      throw new Review("Ineligible worker in the bounty entry list");
    const block = await verify(row.submitTxHash,row.workerAddress,row.deliverableHash);
    entries.push(await readSubmission(job,t,row,{worker:row.workerAddress,requester,evaluator,deliverable:row.deliverableHash},block));
  }
  return entries.sort(compareSubmissions);
}
async function readSubmission(job: Job, t: Awaited<ReturnType<typeof validatedTask>>, sub: z.infer<typeof subSchema>, source: Source, block: bigint): Promise<Evidence & {entryIssue?: BountyEntryIssue}> {
  const raw = await bytes(endpoint(job.id + "/submissions/" + sub.id + "/manifest"), 32000);
  if (keccak256(raw) !== source.deliverable) throw new Review("Manifest differs from Tempo commitment");
  const manifest = textDecoder.decode(raw);
  const parsed = JSON.parse(manifest);
  // A verified, byte-bounded bounty manifest may already prove a size or
  // format violation. Check the entire index before isolating that entry.
  const limit = artifactLimit.safeParse(parsed);
  if (!limit.success && job.agreement.mode !== "bounty") throw limit.error;
  const allowLinks = job.agreement.mode === "bounty" || !!job.imagePolicy;
  const typed = parsed?.version === "taskmarket-artifacts-v3" ? v3Manifest.parse(parsed)
    : allowLinks && parsed?.version === "taskmarket-artifacts-v2" ? v2Manifest.parse(parsed) : undefined;
  if ((!typed || !allowLinks) && sub.artifacts.some(a => a.kind === "web_link"))
    throw new Error("Unsupported web link in submission index");
  if ((!typed || !allowLinks) && sub.artifacts.some(a => a.kind === "pull_request"))
    throw new Error("Unsupported pull request in submission index");
  const items = typed && typedArtifacts(typed, sub);
  const entries = items?.filter(a => a.kind === "file") ?? manifestSchema.parse(parsed).artifacts;
  const evidence: Omit<Evidence,"files"> = {
    chainId,
    diamond,
    taskId: job.id,
    ...(job.researchPolicy && t.referenceCode && /^TSK-[A-Z0-9]{8}$/.test(t.referenceCode) && {taskReference:t.referenceCode}),
    ...source,
    ...(t.posting && {posting:t.posting}),
    description: t.description,
    briefHash: digest(t.description),
    submissionId: sub.id,
    submitTx: sub.submitTxHash,
    submitBlock: String(block),
    manifest,
  };
  const artifacts = entries.map(e => {
    const a = sub.artifacts.find(x => (x.kind === "file" || x.kind === undefined) &&
      x.displayOrder === e.displayOrder && x.keccak256Hash === e.keccak256Hash);
    if (!a) throw new Review("Artifact missing from the submitted manifest");
    return a;
  });
  if (!typed && allowLinks && (artifacts.length !== sub.artifacts.length || new Set(artifacts.map(a => a.id)).size !== artifacts.length))
    throw new Review("Public artifact index differs from the submitted manifest");
  let entryIssue: BountyEntryIssue | undefined;
  const formats = entries.map(e => isImagePolicy(job.imagePolicy) ? imageFormat(e) : undefined);
  const imageCount = formats.filter(Boolean).length;
  if (imageCount > maxImages || entries.reduce((sum,e,i)=>sum+(formats[i]?e.sizeBytes:0),0)>maxImageBytes)
    entryIssue = bountyEntryIssues.media;
  const overTextLimit = entries.reduce((sum,e,i)=>sum+(formats[i]?0:e.sizeBytes),0)>MAX_TEXT;
  if (!job.imagePolicy && overTextLimit) entryIssue = bountyEntryIssues.size;
  const genericText = (e: typeof entries[number]) => /^application\/octet-stream(;|$)/i.test(e.mimeType) &&
    /\.(?:md|markdown|txt|csv|json|py)$/i.test(e.fileName);
  const pythonSource = (e: typeof entries[number]) => /\.py$/i.test(e.fileName) &&
    /^(?:text|application)\/x-python(?:-script)?(;|$)/i.test(e.mimeType);
  // New public-research cases may inspect source as inert text. Never
  // execute an attachment, and never broaden a previously enrolled format.
  const staticSource = (e: typeof entries[number]) => !!job.researchPolicy &&
    /\.(?:js|mjs|cjs|ts|tsx|jsx|html|css|lean|scad|rs|go|sol|c|cpp|h|java|sql|diff|patch|toml|yaml|yml)$/i.test(e.fileName) &&
    /^(?:application\/(?:octet-stream|javascript|typescript|yaml)|text\/(?:javascript|html|css|x-[a-z0-9+-]+|typescript|yaml))(?:;|$)/i.test(e.mimeType);
  if (!entryIssue && entries.some((e,i) => !formats[i] && (
      (job.imagePolicy && /\.(gif|apng|jpe?g|png|webp)$/i.test(e.fileName)) ||
      (!/^(text\/(plain|markdown|csv)|application\/json)(;|$)/i.test(e.mimeType) && !genericText(e) && !pythonSource(e) && !staticSource(e)))))
    entryIssue = bountyEntryIssues.media;
  // Do not suggest shortening an unsupported image to fit the text allowance.
  if (!entryIssue && overTextLimit) entryIssue = bountyEntryIssues.size;
  // Size and media are committed in the manifest. Encoding must be determined from verified bytes.
  if (entryIssue) return {...evidence, files:[], entryIssue};
  // Count alone never disqualifies an entry or authorizes extra downloads.
  if (!limit.success) throw limit.error;
  // Keep unsupported link evidence retryable. Never send partial evidence to a jury.
  if (items?.some(a => a.kind === "web_link"))
    throw new Error("Submission contains an unsupported standalone web link");
  const files: Evidence["files"] = [];
  for (const [i,e] of entries.entries()) {
    const a = artifacts[i];
    const download = async () => {
      const link = z.object({ previewUrl: z.string() })
        .parse(await json(job.id + "/artifacts/" + a.id + "/preview"));
      return bytes(previewLocation(link.previewUrl), e.sizeBytes);
    };
    const data = await download();
    const matchesKeccak = keccak256(data) === e.keccak256Hash;
    const matchesSha = sha256(data).slice(2) === e.sha256Hash.replace(/^0x/, "").toLowerCase();
    if (data.length !== e.sizeBytes) throw new Review(artifactMismatch);
    if (!matchesKeccak || !matchesSha) {
      // Only a matching digest in the verified onchain manifest binds these bytes.
      // A stale preview, two failed hashes or a failed second read cannot exclude a worker.
      if (job.agreement.mode !== "bounty" || matchesKeccak === matchesSha || !data.equals(await download()))
        throw new Review(artifactMismatch);
      entryIssue = bountyEntryIssues.checksums;
      continue; // Never send these bytes to a jury. Verify any remaining files.
    }
    const format = formats[i];
    if (format) {
      const image = await renderStill(data,format,imageCount);
      if (!image) entryIssue ??= bountyEntryIssues.media;
      else files.push({name:e.fileName,keccak256:e.keccak256Hash,text:"",image});
      continue;
    }
    let text: string;
    try {
      text = textDecoder.decode(data);
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      entryIssue ??= bountyEntryIssues.encoding;
      continue; // Check the remaining artifact receipts and bytes before recording an exclusion.
    }
    if ((job.researchPolicy || genericText(e) || pythonSource(e)) && /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(text)) {
      entryIssue ??= bountyEntryIssues.media;
      continue;
    }
    files.push({ name: e.fileName, keccak256: e.keccak256Hash, text });
  }
  if (entryIssue) return {...evidence, files:[], entryIssue};
  // A native PR can corroborate an existing citation. Never add a source from
  // index metadata or silently omit a PR the original jury would not see.
  const pulls = items?.filter(a => a.kind === "pull_request");
  if (pulls?.length) {
    const domains = job.agreement.milestones[0].webDomains ?? [];
    const {urls} = webSources(domains, files.map(f => f.text));
    if (pulls.some(p => !urls.some(url => url.toLowerCase() === p.details.url.toLowerCase())))
      throw new Error("Pull request requires a matching permitted citation in the verified files");
  }
  const publicFiles = entries.map(e => ({name:e.fileName, bytes:e.sizeBytes, mime:e.mimeType}));
  return {...evidence, files, publicFiles};
}
