import {createHash} from "node:crypto";
import {Resolver} from "node:dns/promises";
import {get} from "node:https";
import {BlockList, isIPv4} from "node:net";

const excluded = new BlockList();
for (const [base, prefix] of [
  ["0.0.0.0",8], ["10.0.0.0",8], ["100.64.0.0",10], ["127.0.0.0",8], ["169.254.0.0",16],
  ["172.16.0.0",12], ["192.0.0.0",24], ["192.0.2.0",24], ["192.88.99.0",24], ["192.168.0.0",16],
  ["198.18.0.0",15], ["198.51.100.0",24], ["203.0.113.0",24], ["224.0.0.0",3],
] as const) excluded.addSubnet(base, prefix, "ipv4");

export const publicReportAddress = (ip: string) => isIPv4(ip) && !excluded.check(ip, "ipv4");
const faucetUrl = /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?:[/?][!-~]*)?$/;
const utc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

export function archiveDigest(raw: string, cutoffUTC: string) {
  const cutoff = Date.parse(cutoffUTC);
  const report = JSON.parse(raw);
  if (!Number.isFinite(cutoff) || report?.version !== "faucet-status/v1" ||
      !Array.isArray(report.observations) || report.observations.length > 2048)
    throw new Error("Invalid faucet monitor archive");
  const rows = new Map<string, [string,number,boolean]>();
  for (const row of report.observations) {
    const {url, checkedAt, dispensing} = row;
    const at = Date.parse(checkedAt);
    if (typeof url !== "string" || url.length > 4096 || !faucetUrl.test(url) ||
        /[\\#]/.test(url) || typeof checkedAt !== "string" || checkedAt.startsWith("0000") || !utc.test(checkedAt) || !Number.isFinite(at) ||
        new Date(at).toISOString() !== checkedAt.replace(/(?<=:\d\d)Z$/, ".000Z") || typeof dispensing !== "boolean")
      throw new Error("Invalid faucet monitor observation");
    if (at > cutoff) continue;
    const id = JSON.stringify([url, at]);
    if (rows.has(id) && rows.get(id)![2] !== dispensing) throw new Error("Conflicting faucet monitor observations");
    rows.set(id,[url,at,dispensing]);
  }
  const sorted = [...rows.values()].sort(([a,x],[b,y]) => a === b ? x-y : a < b ? -1 : 1);
  return createHash("sha256").update(JSON.stringify(sorted)).digest("hex");
}

export async function readArchiveDigest(source: string, cutoffUTC: string) {
  const url = new URL(source);
  const ips = await new Resolver({timeout:2000, tries:2}).resolve4(url.hostname);
  if (!ips.length || !ips.every(publicReportAddress)) throw new Error("Faucet monitor requires a public IPv4 endpoint");
  // Connect directly to the checked address, authenticate the original hostname and never follow redirects.
  const text = await new Promise<string>((resolve,reject) => {
    const req = get({hostname:ips[0], port:443, servername:url.hostname, path:url.pathname+url.search,
      headers:{host:url.hostname, accept:"application/json","user-agent":"InternetCourt-Evaluator/1.0"}, agent:false, signal:AbortSignal.timeout(10000)}, res => {
      if (res.statusCode !== 200) {res.destroy(); reject(new Error("Faucet monitor did not return HTTP 200")); return;}
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 262144) res.destroy(new Error("Faucet monitor archive is too large"));
        else chunks.push(chunk);
      });
      res.on("error", reject);
      res.on("end", () => {
        try { resolve(new TextDecoder("utf-8", {fatal:true, ignoreBOM:true}).decode(Buffer.concat(chunks))); }
        catch { reject(new Error("Faucet monitor requires UTF-8")); }
      });
    });
    req.on("error", reject);
  });
  return archiveDigest(text,cutoffUTC);
}
