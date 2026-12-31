import * as guidance from "./eligibility-reasons.mjs";

const form = document.getElementById("posting");
const result = document.getElementById("result");
const button = document.getElementById("check");
const guide = document.getElementById("faucet-evidence");
const linkedNetwork = new URLSearchParams(location.search).get("network");
if (linkedNetwork === "tempo-mainnet" || linkedNetwork === "tempo-testnet")
  form.elements.network.value = linkedNetwork;
if (location.hash === "#faucet-evidence" && guide) {
  guide.open = true;
  form.elements.mode.value = "bounty";
}
let revision = 0;
function node(tag, text) {
  const element = document.createElement(tag);
  element.textContent = text;
  return element;
}
button.disabled = false;
form.addEventListener("input", () => { revision++; result.replaceChildren(); });
form.addEventListener("submit", async event => {
  event.preventDefault();
  const current = ++revision;
  const values = new FormData(form);
  const network = values.get("network");
  if (!["tempo-mainnet", "tempo-testnet"].includes(network)) return;
  try {
    const {previewPosting} = await import("./eligibility-policy.mjs?network=" + network);
    if (current !== revision) return;
    const preview = previewPosting({mode:values.get("mode"), publicEvidence:!values.has("private"),
      workerStake:values.has("workerStake"), evaluatorStake:values.has("evaluatorStake"), hasFees:values.has("fees"), transformingHook:values.has("hook"),
      selfAssigned:values.has("self")}, values.get("brief"), values.get("reward").trim());
    if (!preview.eligible) {
      const [title, nextStep] = guidance.eligibilityReasons[preview.code];
      result.replaceChildren(node("h2", title), node("p", nextStep));
      if (preview.code === "faucet" && guide) guide.open = true;
      return;
    }
    const list = node("ul", "");
    const token = network === "tempo-testnet" ? "test OUSD" : "OUSD";
    for (const m of preview.milestones) {
      const units = BigInt(m.awardUnits);
      const fraction = (units % 1000000n).toString().padStart(6,"0").replace(/0+$/,"");
      const amount = (units / 1000000n).toString() + (fraction ? "." + fraction : "");
      const item = node("li", amount + " " + token + " · " + m.rubric);
      item.append(node("p", preview.faucetReport
        ? "Workers submit faucets.json with a URL and checkedAt per faucet. Judges verify a successful dispensing observation from the 24 hours before delivery in " + preview.faucetReport + "."
        : m.webDomains?.length
        ? "The jury can open up to three cited pages from " + m.webDomains.join(", ") + "."
        : preview.automaticResearch
        ? "The jury can choose public sources and follow links in two rounds, up to six reads. Link directly to HTTPS pages that show the required facts with JavaScript disabled."
        : "The jury will use the submitted files and Taskmarket records. Links in the files count as text."));
      list.append(item);
    }
    const media = guidance.mentionsMedia?.(values.get("brief"));
    const unsupported = media && (!preview.stillImages || guidance.unsupportedMedia?.(values.get("brief")));
    result.replaceChildren(node("h2", unsupported ? "Check file support before funding" :
      media ? "Still image submissions" :
      preview.evidenceNotes.length ? "Check the evidence before funding" : "Eligible posting terms"));
    if (unsupported) result.append(node("p", "Ask for a supported format before posting. If the job requires an unsupported file, choose another evaluator."));
    for (const note of preview.evidenceNotes) result.append(node("p", note));
    if (media && values.get("mode") === "bounty")
      result.append(node("p", "One unsupported attachment makes the whole bounty entry ineligible, even if the entry also includes a written explanation."));
    result.append(list);
    if (!unsupported && !preview.pageLimitWarning) result.append(node("p", values.has("project")
      ? "Choose Internet Court on the task, or set its wallet under Manage this project → Project reviewer for future tasks. After posting, Internet Court verifies the public project, owner or operator, and a single funding receipt for the full reward."
      : "Select Internet Court under “Who checks the work” when you post."));
    if (values.has("workerStake")) result.append(node("p", "The worker funds the stake when claiming. A positive jury award returns it to the worker. A zero award sends it to the task’s penalty recipient."));
  } catch {
    if (current === revision) result.replaceChildren(node("p", "The check could not load. Please try again."));
  }
});
