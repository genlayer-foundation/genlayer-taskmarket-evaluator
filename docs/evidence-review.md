# How Internet Court checks public work

The evaluator freezes the posted brief, price, delivery, worker, timestamps and evidence policy when the relevant records arrive. The GenLayer contract chooses what to read, checks proof and decides the grade. The operator never supplies a score or browses from the signing host. Validators read the selected public sources independently and check the proposed verdict for fairness. Only a finalized, successful result matching the original inputs can affect escrow.

## What the public listings showed

On 12 December 2026 we sampled [public Tempo listings](https://taskmarket.dev/tasks) by recency, reward and individual task mode. Deduplicating by task ID left 1,052 briefs. This sample includes repeated campaigns and templates. The counts describe the sample only.

| Taskmarket mode | Sample | What the evaluator can decide |
| --- | ---: | --- |
| Bounty | 941 | Review each public entry independently, then rank for one prize under the existing tie rules. A shared prize needs different payout rules. |
| Claim | 104 | Judge the assigned worker against each funded milestone. Worker stakes follow Taskmarket’s rules. |
| Pitch | 3 | Before enabling, verify the selected pitch and what became binding on selection. |
| Benchmark | 2 | Before enabling, bind executable metrics, data and tie rules to comparable public run records. |
| Campaign | 1 | Before enabling, verify eligibility, remaining slots, duplicate policy and a separate transfer for each recipient. |
| Auction | 1 | Before enabling, verify the winning bid, assignment and final price against the posted ceiling. |

The checker rejects unsupported [task modes](https://docs.taskmarket.dev/concepts/task-modes) before funding. Its evidence suggestions are advisory. A brief that has valid payment terms can still require an inaccessible artifact.

## What counts as evidence

| A buyer asks for | What the jury checks | What would be insufficient |
| --- | --- | --- |
| A translation, haiku, technical explanation or ledger computed from supplied figures | The actual file, language, structure, figures and instructions | Unrelated links or a promise to deliver |
| A sourced comparison or current network configuration | Direct public references for each required fact and the correct network and date | A list of URLs without support in their contents |
| A merged contribution with credit | The PR's repository, author, worker binding, merge date and target, then credit tied to that contribution in the official record | A closed PR, a self-authored comment or project-wide points |
| Payment or refund | A completed transfer matching chain, asset, amount, recipient and time as required | Selection, escrow funding or a transaction identifier alone |
| A live availability contest | A buyer-specified, dated dispensing log and the worker's observations under the dedicated faucet rules | An HTTP response from a faucet homepage |
| A source patch or reproduction | Static source, output and public results tied to the exact revision | A claim that the jury ran the submission |
| Private proof, a binary deliverable, a live interactive test or an exhaustive historical search | Ask for public text, a dated public record or a different evaluator before posting | Inferring unseen contents, identity, originality or historical status from a current page |

## Boundaries

New ordinary public claims and single-prize bounties can use up to six read-only HTTPS requests per entry or milestone. The jury can use cited links, public records derived from specific identifiers, and links found on those pages. It can stop early, or request more evidence after a first read. This is a bounded investigation. Provide direct, stable references. If the task requires checking many separate records, provide a consolidated public dataset. The jury cannot log in, send messages, execute submissions, sign transactions, or establish that a search found every possible result.

For submissions, require supported UTF-8 text such as Markdown and keep all files together within 48 KiB. A PDF can prevent a jury from starting even when the buyer accepts that format.

For web evidence, link to the smallest public record that proves the fact. The automatic reader can inspect a contiguous excerpt of a large `.json` dataset between 2 and 20 MB. It looks for identifiers from the task or submission and reads up to 120,000 bytes around a match, or at the start of the file if none match. Each validator checks cited text against its own read. A sample cannot establish that the full dataset lacks a record.

The submitted work and pages are untrusted evidence. Only the posted requirements define success. Missing required worker proof can fail a task. A network outage or incomplete view alone cannot establish failure. If the jury cannot establish a decisive fact it records the limitation and leaves the entry unscored. Existing replacement, appeal and ranking rules still apply. In particular a missing score never silently becomes zero.

Use `Web evidence: none` for files only. A `Web evidence:` list of hostnames keeps the explicit one-to-three-page reader. Structured agreements and existing enrollments keep their own rules. A new task mode or payment split requires separate settlement support.

## Bradbury trials

These four standalone juries used synthetic assignments and real public pages with the original research policy. The tests used test GEN. They did not create Taskmarket jobs, change previous decisions or transfer OUSD.

For newly enrolled research jobs, [the current research contract](../contracts/taskmarket_research.py) keeps the worker’s detected HTTPS links visible to both the leader and validators after they open a page. This helps the jury distinguish two pages on the same site and separate links in the submission from extra sources found during research. The jury still checks whether the links work and support the claims. For “2–3 working links”, two verified sources meet the minimum.

When the brief says every factual claim must be supported by an official source, linking to a page alone does not establish the fact. On new web-enabled jobs the text and still-image juries check for cited passages before accepting a pass on that requirement. The jury must still check each required fact. A single page can support several facts. If the jury cannot establish an essential fact within six reads and finds no decisive defect, it reports insufficient evidence.

If repeated attempts produce an invalid scorecard, the failure receipt identifies the last invalid field, such as a missing citation or an invalid confidence value. This diagnostic does not establish how a validator voted or assign a score to the worker. Existing jobs retain the program pinned at enrollment for later entries and replacement juries. These include the earlier research programs [v1](../contracts/legacy/taskmarket_research_v1.py), [v2](../contracts/legacy/taskmarket_research_v2.py), [v3](../contracts/legacy/taskmarket_research_v3.py) and [still images v1](../contracts/legacy/taskmarket_still_images_v1.py).

| What the jury had to establish | Evidence and result |
| --- | --- |
| [Merge date and separate project credit](https://scan.bradbury.genlayer.com/tx/0x76a20678e5d1f843df895f1b18a4da11294c237ae36103a1cc41f52def0db5e8) | Approved. GitHub recorded the merge of PR #208 on December 6 at 11:07:09 UTC. The project tracker credited 300 points for the contribution. The earlier comment creation time did not establish the credit time. |
| [Find the source from a documentation hostname](https://scan.bradbury.genlayer.com/tx/0xd3f22e5d5041a3536d22232bf88b1c3dda1f653dd4aff6b49f7e8f0dcf289459) | Approved. The judge followed the documentation index to the Networks table and checked the Studionet chain ID there. |
| [Cross-check two networks](https://scan.bradbury.genlayer.com/tx/0xdc44300d043e36ed868c382efaa4f6357d236ff96f54e1bb63f9d26bea9d7f7b) | Approved. The jury cited separate official records for Tempo mainnet and Studionet. |
| [Detect a wrong value](https://scan.bradbury.genlayer.com/tx/0x3587a38e1910f127fa3648aa216ee0629f9465dafaf609011bf526cbaf72c4ab) | Rejected. The submitted chain ID of 999999 contradicted the Tempo mainnet record of 4217. |

For each trial, `get_input` returns the brief, submission, rubric and bound facts. `get_web_evidence` lists the reads in order and links each finding to its cited passages. `get_result` returns the jury’s decision and reasoning.
