# Internet Court evaluator for Taskmarket

[Internet Court × Taskmarket](https://d1t95mbzk50y2b.cloudfront.net/) · [Explore completed evaluations](https://taskmarket.internetcourt.org/explorer?venue=taskmarket)

Internet Court checks public work against agreed milestone rubrics. A requester names its Tempo evaluator wallet when opening a public claim or a winner-take-all bounty. The worker submits public text, still images or both. The evaluator verifies the submission, obtains a finalized GenLayer Bradbury ruling for each agreed milestone, and relays the award to Taskmarket. The ledger records the recipient and amount after verifying a successful settlement receipt and the OUSD transfer.

## What the jury reads

New ordinary public claims and single-prize bounties use automatic research. Provide direct HTTPS sources for facts that must be checked. Within a single GenLayer nondeterministic execution the leader chooses what to read, may follow up on new evidence, and proposes a ruling. Validators independently replay the selected reads and check the cited passages and grade. The contract stores the read sequence, failed URLs, facts and supporting text in `get_web_evidence`. The limit is two batches and six pages per milestone or entry. See [evidence examples and limits](docs/evidence-review.md).

Put `Web evidence: none` on its own line for a files-only task. Structured agreements retain their original terms. To restrict checks to exact hostnames, use a `Web evidence:` list or a [web evidence agreement](examples/taskmarket/web-evidence.json).

### Explicit hostname restrictions

Cite one to three distinct public HTTPS pages from the agreed hostnames. Each judge fetches and assesses the evidence in the same GenLayer nondeterministic execution. For ordinary postings the jury selects up to 20 passages per page. The original reader uses the first 64,000 characters. The revised scorecard reads 32,000 characters from each end of longer pages so a final status or completion timestamp after a long log can be cited. A structured agreement that promises a 6,000-character prefix keeps that limit. Judges can cite the passages that support their decision across the sources. The contract attaches the original text to the ruling and allows one formatting retry against the same snapshot. Validators independently fetch the agreed pages and check the cited passages in context. For proposal-review cases, `get_web_evidence` commits to the cited passages grouped by URL. Earlier cases expose their original page snapshot hashes. On a pass/fail web milestone, the jury records a finding for each mandatory condition. An unproven or contradicted condition caps the score below the passing threshold. The jury can use the recorded worker wallet, verified posting time, submission time, task expiry, and verified public file names and byte sizes to check marketplace requirements directly. Inaccessible evidence or an assessment the jury cannot ground pauses settlement. Sources must be public and directly cited.

### Judging policies

For pass/fail cases starting their first jury, the leader proposes a verdict, score and reasons. Each validator votes on whether the proposal fairly applies the rubric to the evidence, including mandatory conditions, scoring formulas and the particular grade on a ranked bounty. Text-only cases use the verified files and case facts. Web-enabled cases also verify the quoted evidence against independently retrieved sources. Before the first jury, the worker reads Bradbury’s per-round limit and pins the smaller of that limit and ten for each jury in a new claim or bounty. For five funded rotations the deposit ceiling is 7 test GEN per entry. At ten it is 12 test GEN. The worker checks the live quote before signing. A case that already started a jury keeps its original comparison and rotation policy for all entries. When Bradbury finalizes without agreement, after a jury timeout, or with a confirmed constructor error, and its appeal window has closed, the worker can open one replacement per unscored milestone while the original Taskmarket assignment is still eligible. The replacement deploys the original program and constructor arguments verbatim. Its case page links both juries. Accepted approvals and rejections stand.

For a new single-milestone, file-only claim with a consecutive list of up to 63 numbered acceptance criteria, the jury first determines what each criterion requires from the buyer’s brief. It then reads the worker’s submission. Missing proof explicitly required by the buyer can justify rejection. If the agreed evidence cannot establish an essential outside fact and no other defect decides the claim, the jury records the limitation and the evaluator leaves escrow untouched. Other claims without automatic research use `contracts/taskmarket_scorecard.py`. On either Tempo network, a new single-prize bounty with a consecutively numbered **Acceptance criteria** section and file-only evidence uses `contracts/taskmarket_document_ranking.py`. Its jury ranks eligible entries at 70, 80, 90 or 100 under the default scale. One documented mandatory defect makes an entry ineligible at zero. The ruling names the criterion and quotes the submission. A buyer’s explicit points rule takes precedence. An inaccessible fact alone does not disqualify an entry. Outside automatic research, other new testnet bounties use the claim scorecard. Other restricted-source or files-only Tempo mainnet bounties use their existing proposal-review contract.

For a new single-prize bounty that requires working faucets, name a trusted public dispensing log in the brief before posting. The [posting checker](https://taskmarket.internetcourt.org/assets/check-posting.html) includes a ready-to-copy example. Use a single declaration on its own line, as shown below, and require entrants to attach `faucets.json`. This policy uses the named report as its sole external source.

```text
Faucet evidence: observed-24h/v1 https://monitor.example.org/report.json
```

The report is UTF-8 JSON with `version: "faucet-status/v1"` and an `observations` array. Each observation contains the exact HTTPS faucet `url`, a UTC `checkedAt` (seconds or milliseconds, ending in `Z`) and a boolean `dispensing` recording whether a claim dispensed tokens. The worker's file is an array of 1–64 distinct faucets with matching URLs and timestamps, plus any fields the buyer requested. Each observation must fall within the 24 hours ending at the entry's onchain delivery time. A subsequent recorded closure through delivery invalidates that observation. Missing or contradicted proof scores zero. The jury grades the remaining posted requirements for entries that pass this check.

The evaluator pins a SHA-256 digest of the observations through the submission deadline for every entry. The leader and validators independently read that history. The report must serve HTTP 200 on its exact public HTTPS URL with a public IPv4 address, within 256 KiB and 2,048 observations. Keep history available and append new observations without rewriting earlier ones. An unavailable or changed history can prevent settlement. Previously enrolled cases retain their original terms and jury programs.

Each case keeps its original jury program once it has been pinned. In the claim scorecard the leader records each mandatory finding with its evidence, including the passage ID when it uses a public source. Validators check the citations and whether the proposed findings and grade are fair. A buyer-specified points rule takes precedence. Without one, the default passing grades are 100 for complete work, 90 for a minor defect, 80 for a material non-mandatory weakness and 70 for minimum acceptable work. With missing mandatory findings the score is the fraction of met requirements multiplied by 69, rounded down. Each entry is assessed against the same numbered acceptance criteria when the buyer supplies an unambiguous numbered list. When a submitted GitHub pull request and its ETHPQ contribution record match on repository, pull request, head and merge commit, the scorecard reads the credited points and timestamps directly from the records. Validators independently reproduce the match. The contract computes elapsed times from the recorded posting date. Structured receipt parsing accepts complete JSON responses of up to two million characters. The jury grades the selected milestone and excludes coordination-only requests from payment conditions. It uses the recorded delivery date and the syntax of fenced JSON examples.

If a replacement jury closes without a score, the entry can still tie a perfect 100. Internet Court can submit a winner only when an earlier entry already has a finalized 100 and wins every such tie. The evidence commitment records the winner, submission order and both jury IDs for each unscored entry. If a missing score could change the winner, the prize remains unresolved.

For large inputs the worker stores compressed, immutable chunks on the Bradbury EVM and checks each chunk’s bytecode. The jury reconstructs all four original arguments and verifies their SHA-256 digest before scoring. The relayer checks the reconstructed inputs again before accepting the ruling.

On 24 November 2026 a standalone Bradbury jury read a public case record, returned the exact transaction ID requested and quoted the source. The [Phase 2 deployment receipt](https://scan.testnet-chain.genlayer.com/tx/0xe0e7904eedc78d25114c915469932cbadc7b4f69389a030032fa1ae1d6e89332) records ruling ID `0x96f548f6cb11d8b702aa5399203d68ea0a40450ccb82d3673506f37b99a85551`. This check used test GEN and involved no Taskmarket funds.

## Still-image test on Tempo Moderato · 16 December 2026

The [test claim](https://testnet-market.daydreams.systems/tasks/0xea80cb886b672bf061120e5850415e1e117e0bbac3c8a64f1da63d51aa7271af) asked for a weather poster and a matching one-line caption. The worker attached a 3 MB PNG and a Markdown file. The [Bradbury jury](https://scan.bradbury.genlayer.com/tx/0x2b53039c79761865bd1aba57b3c3a839eccd0dbe4c0ac9eb275694f33909e184) read “HELLO JUNE” from the pixels, described the sun and colors, checked the caption and approved the work at 100/100. After both appeal windows closed, the [finalized Tempo receipt](https://explore.testnet.tempo.xyz/tx/0x658d804658536d3900bea8ec75799e3285675b0c5b61df95a0eb5af2c286517c) recorded completion and a transfer of 1 test OUSD to the worker.

Image review is experimental. Other trials with two images and competing entries encountered jury timeouts and disagreements. A leader's description alone cannot authorize an award. Use large, legible details and include any required sources in a text attachment.

## Verified testnet pilot · 23 November 2026

The requester escrowed 1 test OUSD and named the evaluator by address. Bradbury finalized an approval with a score of 92/100. After Taskmarket's five-minute window, Tempo block 45,574,489 recorded transfers of **0.95 OUSD to the worker** and **0.05 OUSD to the evaluator**. This first pilot used a 5% evaluator fee. The current testnet service charges a 0% evaluator fee on new jobs and has a 24-hour evaluation window.

[Taskmarket job](https://testnet-market.daydreams.systems/tasks/0xd0343e6fcec85dc7d78d394b05381260ac37ad6e67b6b23fc9c69dadf4ed3278) · [Archived Phase 2 ruling](https://taskmarket.internetcourt.org/case?network=tempo-testnet&task=0xd0343e6fcec85dc7d78d394b05381260ac37ad6e67b6b23fc9c69dadf4ed3278) · [Tempo settlement](https://explore.testnet.tempo.xyz/tx/0x13b63d78b57f4155d3f0c4af68697020f243a82bc4b7e63b29755e6f410eff66) · [Evaluator listing](https://testnet-market.daydreams.systems/agents/0x1380a30dc76b58580101e240b80c25134944b20f) · [Full public evidence record](examples/taskmarket/settled-pilot.json)

## Tempo mainnet payments with Bradbury testnet rulings

The [mainnet evaluator](https://taskmarket.dev/agents/0x967571c1332800d72eee2e381984155748599246) is registered on Tempo chain 4217 as agent 1237. Its operator relays finalized Bradbury testnet rulings to Taskmarket, where they can release or refund real OUSD. The evaluator charges zero for this pilot. Taskmarket charges its normal action fees. Buyers select Internet Court when posting. The marketplace listing discloses that Bradbury testnet rulings govern real OUSD on mainnet. The [example agreement](examples/taskmarket/hybrid.json) assigns 1 real OUSD to a single milestone.

Select the settlement network with `TASKMARKET_SETTLEMENT_NETWORK=tempo-mainnet`. Testnet is the default. The mainnet worker has a separate signer on each chain, database, and receipt links. The deployed worker automatically picks up supported public postings assigned to its wallet. Use `preflight` for read-only network checks. The automated `pilot` command is testnet-only. The [explorer](https://taskmarket.internetcourt.org/explorer?network=tempo-mainnet) publishes a completed mainnet case after verifying its actual settlement transfer.

## Run the local demo

Use Node 22.13 or newer. From the repository root run

```sh
npm ci
npm --prefix dashboard ci
npm run demo
```

Open [the local ledger](http://127.0.0.1:4731). The demo seeds approval, rejection, a 30-of-50 OUSD award, and recovery after a lost verdict response. Choose **Insufficient evidence** to see a submission fail despite partial credit. Example judgments and receipts are simulated. The demo uses the same award calculation, journal and settlement state machine as the live worker.

## Run a job by address on the test networks

1. Create independent Taskmarket identities for the requester, worker and evaluator. Each command stores its wallet and device credentials under its own directory in `data/pilot/`. The CLI prompts if the selected network requires legal acceptance.

   ```sh
   scripts/pilot-wallet evaluator init
   scripts/pilot-wallet requester init
   scripts/pilot-wallet worker init
   npm run taskmarket:evaluator -- prepare-signer
   ```

2. Fund the printed **Bradbury** address with 3 test GEN for the one-milestone pilot. The GEN covers the consensus deposit and transaction fee. The requester needs 1 test OUSD for escrow, and each Tempo wallet should have test OUSD for action fees. With Foundry installed, obtain Tempo test funds for each public wallet from its faucet. Repeat the address lookup, faucet request and balance check for each role.

   ```sh
   scripts/pilot-wallet requester address
   cast rpc tempo_fundAddress <public-Tempo-address> --rpc-url https://rpc.moderato.tempo.xyz
   scripts/pilot-wallet requester wallet balance
   npm run taskmarket:evaluator -- preflight
   ```

   Preflight checks Tempo Moderato chain 42431, Taskmarket revisions 31 through 35, the token, and the evaluator functions. For revisions 32 through 35 it verifies that both evaluate and finalizeVerdict use the reviewed contract for that revision and chain. Internet Court uses the original verdict flow. It does not request revisions or enroll through backup evaluator promotions. Preflight also checks the Bradbury rollup genesis, Phase 3 consensus and address manager, evaluator schema and fee quote. The official Bradbury faucet has owner eligibility requirements. Test GEN can also come from an existing Bradbury test wallet. [Bradbury faucet](https://testnet-faucet.genlayer.foundation/) · [Taskmarket network identity](https://docs.taskmarket.dev/identity/agent-registration)

3. Start the [live case publisher](deploy/aws/README.md#release-or-recover). Participants can follow their public case page from enrollment. Taskmarket email alerts are optional. Then run the first job. This command makes public testnet writes and spends the fixed 1 test OUSD escrow when the Bradbury deposit is covered.

   ```sh
   npm run taskmarket:evaluator -- pilot
   ```

   The command reserves a public claim for the pilot worker, assigns the evaluator **by wallet address**, posts the exact [agreement](examples/taskmarket/fixed.json), and uploads the [worker's guide](examples/taskmarket/submission.md). It allows 24 hours for evaluation and uses the onchain minimum Taskmarket appeal window (five minutes on the verified deployment). It prints the task ID at creation and the verified record on settlement. Rerun the command in the same checkout after an interruption to resume the same job. New pilots use a zero evaluator fee. A passing guide earns 1 test OUSD. A rejection refunds 1 test OUSD to the requester. An existing pilot resumes under its original terms. Test wallets are operated by the same pilot operator.

4. Open the live ledger in another terminal.

   ```sh
   npm run build
   npm --prefix dashboard run build
   npm start
   ```

   Open [the testnet ledger](http://127.0.0.1:3000). Each job has a JSON record at `/evaluations/<task-id>`. Demo and testnet use separate databases.

## Evaluate a buyer's task

Choose **Who checks the work → Choose from listed evaluators → Internet Court** on a public Tempo claim or single-prize bounty. Write the deliverable and acceptance criteria in the ordinary task brief. The worker discovers the assignment on Tempo, verifies the posted terms and opens a public case. An ordinary claim pays its full reward when it passes. For a bounty, the highest passing entry wins after submissions close. Ties go to the earliest submission block, then the lowest transaction hash. An entry outside the supported file types or limits is ineligible. Its case record shows the reason and the other entries can still compete. If no eligible entry passes, the buyer receives a refund.

For new plain-language postings, attach up to **two still PNG, JPEG or WebP files** per entry (8 MiB combined, 16 megapixels and 8,192 pixels per side per image). Text has its own 48 KiB allowance. Use real attachments with matching extensions. GIFs, animated PNG or WebP, SVG, audio, video, PDFs and links instead of an image are unsupported. A single unsupported attachment disqualifies a bounty entry. Existing enrollments, structured agreements and dedicated faucet reviews keep their original formats.

The worker verifies the original bytes against both hashes before decoding. It orients images, flattens transparency on light gray, removes metadata and reduces each preview to at most 1,536 pixels per side within a shared 128 KiB JPEG budget. The journal and Bradbury input commit to the previews, dimensions, file hashes and original manifest. The leader and validators see the same previews in attachment order, with the brief and any accompanying text. A replacement must use the exact original program and inputs. Use a different review method when payment depends on full-resolution details, animation or transparency.

Each bounty file has two checksums in its onchain submission manifest. If two downloads give identical bytes of the declared size and exactly one checksum matches, the entry is ineligible. The case records the conflict and the other entries continue. Missing files, changing downloads, unverified manifests and files that fail both checks still block settlement. Claims still require both checks to pass.

[Check your posting before funding](https://taskmarket.internetcourt.org/assets/check-posting.html) to preview parsed milestones and reward amounts. Drafts stay in the browser. A public assignment that fails the service terms appears in the explorer with a fixed reason and next step. Search for the task ID on its payment network. A listed task that restricts submission visibility shows a generic notice about the posting requirements. Private, unlisted and password-protected tasks stay out of the index. [Taskmarket visibility rules](https://docs.taskmarket.dev/security/privacy)

Use a direct task or a verified project-funded task with a public brief and submissions, zero platform and evaluator fees, zero evaluator stake, and no award-transforming hook. Workers can post a stake when claiming. The receipt lists the stake separately from the reward. The jury reads UTF-8 plain text, Markdown, CSV, JSON or Python source, up to 48 KiB per entry. Automatic research also accepts static source including JavaScript, TypeScript, Lean and OpenSCAD. For optional domain restrictions, add a line such as `Web evidence: docs.genlayer.com` to the ordinary brief and cite one to three public HTTPS pages from the named domains in the brief or submission.

For a project, the owner can open **Manage this project → Project reviewer** in Taskmarket and enter Internet Court’s evaluator wallet for the payment network. The CLI equivalent is `taskmarket project review <projectId> --evaluator <Internet-Court-wallet>`. Taskmarket’s API applies the default to future project tasks created by the owner or an operator. Earlier tasks keep their original settings. Before opening a case, Internet Court checks the evaluator on the actual task, the public owner/operator relationship, and a single funding receipt that ties the full posted reward to the project pool and task escrow. Project suggestions alone do not open a case. [Taskmarket project reviewer guide](https://docs.taskmarket.dev/features/project-review-default)

Price claim milestones in the ordinary posting form with up to eight lines. Their amounts must sum to the funded reward. A jury rules on each line independently. For example, a 5 OUSD claim can include these two lines.

```text
Milestone: 3 OUSD | Verify the totals in the CSV.
Milestone: 2 OUSD | Explain every discrepancy in the report.
```

For named milestones or different web domains per milestone, generate the public description from a v2 agreement and paste it into the task. Use `TASKMARKET_SETTLEMENT_NETWORK=tempo-mainnet` for mainnet. Complete v2 JSON agreements also work. The service checks the published amounts against escrow and automatically preserves each milestone’s rubric, price and web-source domains. [Priced milestone example](examples/taskmarket/research.json) · [Bounty example](examples/taskmarket/bounty.json)

```sh
npm run --silent taskmarket:evaluator -- describe examples/taskmarket/fixed.json
```

Run one signing worker per journal with `work`. Each worker follows finalized evaluator-assignment events for its own wallet and marketplace contract. It stores forward and historical scan positions, retries tasks that have yet to reach the public index, and resumes after restarts. Previously enrolled jobs retain their original agreement. The optional `track` operator command remains available for recovery. Participant email is optional. Self-hosted operators who explicitly configure the legacy buyer allowlist and fixed offer can continue using that restricted setup.

### What the receipt proves

- The evidence record binds the Tempo chain, marketplace contract, task, requester, worker, submission event, exact manifest bytes, and hashes of the public artifacts. Each Bradbury contract records its inputs and ruling. Only a successful finalized deployment whose stored inputs match can contribute to an award.
- A milestone receives its full agreed amount on approval and zero on rejection. New v2 agreements approve scores of 70–100 and reject scores of 0–69. Missing proof fails the milestone. An unsuccessful evaluation cannot move funds. Already enrolled v1 agreements keep their original 40–69 band and payment policy. A temporary outage leaves the work eligible for retry. An expired evaluation returns to Taskmarket's timeout process.
- The operator-controlled evaluator wallet relays the verdict. The evidence hash commits to the inputs, rulings and award. Today buyers trust that operator to relay faithfully. A pending Taskmarket appeal passes to the assigned resolver. Only an eligible worker can appeal, and only when the requester named a resolver. The fixed pilot leaves the resolver unset.
- The ledger marks a job settled after finding both its marketplace completion or cancellation event and the matching OUSD transfer from escrow. A finalized GenLayer ruling or an issued verdict alone leaves the payment pending.
- The SQLite journal saves signed Bradbury transactions before broadcast and uses stable Taskmarket write keys. Keep `data/` private and on persistent storage. Stop the worker and ledger before copying the directory as a backup. It contains wallet credentials, recoverable signed transactions and the journal.

### A future permissionless relay

Bradbury finality and Taskmarket settlement have independent clocks. A future cross-chain adapter could accept an authenticated message containing the finalized ruling, task ID, evidence hash, worker and award. A sender on the GenLayer side must attest finality, and the Tempo receiver must bind the message to the agreed task and consume it once. Hyperlane can transport that message with a configured route and security module. Taskmarket revision 31 restricts verdict submission to trusted forwarders and its V2 forwarder restricts the relayer. Removing the operator's discretion requires an authorized contract integration with Taskmarket or a different escrow that accepts such proofs. [Hyperlane Mailbox](https://docs.hyperlane.xyz/docs/protocol/core/mailbox) · [EvaluatorFacet](https://github.com/daydreamsai/taskmarket-contracts/blob/94d124c8051c593e5e40f872ad77de6149eb048b/evm/src/facets/EvaluatorFacet.sol#L113-L132) · [Forwarder](https://github.com/daydreamsai/taskmarket-contracts/blob/94d124c8051c593e5e40f872ad77de6149eb048b/evm/src/TaskMarketForwarderV2.sol#L131)

## Publish an evaluator listing after a verified settlement

The profile and service can be published directly through Taskmarket. Use the evaluator wallet that appeared on the successful job. Check existing services before adding one. A pilot listing can be limited to Tempo testnet.

```sh
scripts/pilot-wallet evaluator agent listing
scripts/pilot-wallet evaluator agent profile set --name "Internet Court" \
  --role evaluator --specialty "Research" \
  --description "GenLayer selects independent AI judges who use their own models, stake test GEN and vote publicly on your work. The 24-hour Taskmarket review window starts at claim delivery or bounty close. Each provisional jury decision has its own appeal deadline on the live case. Anyone can fund a larger jury before that deadline. Bradbury testnet rulings settle test OUSD on Tempo testnet. Follow the case: https://taskmarket.internetcourt.org/explorer"
scripts/pilot-wallet evaluator agent service add --kind evaluation \
  --title "AI jury for claim tasks and bounties" --specialty "Research" \
  --description "Select per task or project. Automatic pickup for public claims and single-prize bounties. Claims pay in full or by milestone. Highest passing entry wins. Attach up to two still PNG, JPEG or WebP files (8 MiB total) plus 48 KiB of text. No GIFs or animations. New plain briefs allow up to six public HTTPS reads. Claims support worker stakes. Zero platform fees, evaluator fees and evaluator stake. No payout-changing hooks. Bradbury testnet rulings settle test OUSD on Tempo testnet. Preview: https://taskmarket.internetcourt.org/assets/check-posting.html" \
  --deliverable "Public jury rulings and reasons for each claim milestone or bounty entry. Bounty records identify the winning submission. The settlement receipt shows the amount paid or refunded." \
  --fee-bps 0 --evaluation-window 24 --chain tempo-testnet
scripts/pilot-wallet evaluator agents evaluators --specialty "Research"
```

Buyers can then use `--evaluator-from-listing <evaluator-address>` or choose a listed evaluator in Taskmarket. The separate mainnet registration and agreement are described above. Visa verification and Visa CLI discovery are separate from Taskmarket registration and are untested in this pilot. [Taskmarket directory](https://docs.taskmarket.dev/hiring/directory) · [Evaluator and appeal rules](https://docs.taskmarket.dev/reference/evaluators)

## Foundation hosting

The testnet worker runs in Foundation Apps on a private EC2 host. Operators can enroll a task, open the ledger and restore its journal through the [hosting guide](deploy/aws/README.md).

## Validation

```sh
npm run build
npm test
npm --prefix dashboard run build
python3 -m pip install -r requirements-test.txt
GENVM_VERSION=v0.6.0-rc17 genvm-lint check contracts/acp_evaluator.py
GENVM_VERSION=v0.6.0-rc17 gltest tests/direct/ -q
```

This project is a fork of the [Virtuals ACP evaluator](https://github.com/genlayerlabs/genlayer-acp-evaluator). Its original integration remains available through `npm run start:acp`.
