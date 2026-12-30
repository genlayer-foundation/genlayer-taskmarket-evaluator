# { "Depends": "py-genlayer:kzybg95x1gn21dw72m7hyg0maaap04n4nx55j9yt6fkdqxtz6bz0" }

import genlayer as gl
from genlayer.types import Address, u8
from datetime import datetime
import hashlib
import json
import re
import base64
import zlib


def decode_submission(value: str) -> str:
    if not value.startswith("deflate-v1:"):
        return value
    # The worker sends at most 48 KiB of verified files. JSON escaping can expand those bytes.
    if len(value) > 400_000:
        raise ValueError("Submission envelope too large")
    stream = zlib.decompressobj()
    data = stream.decompress(base64.b64decode(value[11:], validate=True), 400_001)
    if len(data) > 400_000 or not stream.eof or stream.unused_data or stream.unconsumed_tail:
        raise ValueError("Invalid submission envelope")
    return data.decode("utf-8")


def read_input_chunk(address):
    @gl.evm.contract_interface
    class JuryInputChunk:
        class View:
            def read(self) -> bytes: ...

        class Write:
            pass

    return JuryInputChunk(Address(address)).view().read()


def staged_inputs(metadata):
    descriptor = json.loads(metadata.removeprefix("bradbury-inputs/v1:"))
    parts = descriptor["parts"]
    if not isinstance(parts, list) or not 1 <= len(parts) <= 49:
        raise ValueError("Invalid jury input chunk count")
    stream = zlib.decompressobj()
    raw = bytearray()
    for part in parts:
        chunk = read_input_chunk(part)
        if not 0 < len(chunk) <= 16384:
            raise ValueError("Invalid jury input chunk size")
        raw.extend(stream.decompress(chunk, 800001 - len(raw)))
        if len(raw) > 800000 or stream.unused_data or stream.unconsumed_tail:
            raise ValueError("Invalid jury input size")
    if not stream.eof or hashlib.sha256(raw).hexdigest() != descriptor["sha256"]:
        raise ValueError("Jury input commitment mismatch")
    args = json.loads(raw.decode("utf-8"))
    if not isinstance(args, list) or len(args) != 4 or not all(isinstance(arg, str) for arg in args):
        raise ValueError("Invalid jury inputs")
    return args


def evidence_anchors(task_spec, rubric, submission):
    # Identifiers locate records in long pages. The task and submission are search
    # hints only; all facts presented to the jury still come from the fetched page.
    tokens = re.findall(r"[A-Za-z0-9][A-Za-z0-9_.-]{3,95}", task_spec + " " + rubric + " " + submission)
    distinct = dict.fromkeys(t.strip("._-").lower() for t in tokens)
    return sorted(distinct, key=lambda t: (any(c.isdigit() for c in t), len(t)), reverse=True)[:48]


def select_passages(text, anchors, limit=20):
    passages = []
    start = 0
    while start < len(text):
        end = min(start + 280, len(text))
        if end < len(text):
            split = max(text.rfind(delimiter, start + 140, end + 1) for delimiter in (" ", ","))
            if split >= 0:
                end = split
        passages.append(text[start:end])
        start = end + int(text[end:end + 1] == " ")
    if len(passages) <= limit:
        return list(enumerate(passages, 1)), False
    # Keep opening and closing context and passages around the strongest matches.
    # Reserve both ends, then select passages that report outcomes and reference
    # the task. Long identifiers alone frequently occur in unrelated signatures.
    selected = {0, len(passages) - 1}
    def relevance(i):
        passage = passages[i].lower()
        field_count = len(set(re.findall(
            r'"(merged_at|completedat|updatedat|credited_points|prcreditedpoints|status|login|author|paid_at|timestamp|outcome)"\s*:', passage)))
        return field_count, sum(len(t) for t in anchors if t in passage)
    for i in sorted(range(len(passages)), key=relevance, reverse=True):
        if len(selected) == limit:
            break
        selected.add(i)
    return [(i + 1, passages[i]) for i in sorted(selected)], True


def intervals_from_posting(posted_at, texts):
    if not posted_at:
        return {}
    posted = datetime.fromisoformat(posted_at)
    intervals = {}
    pattern = r"\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})"
    for text in texts:
        for value in re.findall(pattern, text):
            if value in intervals:
                continue
            try:
                delta = datetime.fromisoformat(value) - posted
            except ValueError:
                continue
            elapsed_us = (delta.days * 86400 + delta.seconds) * 1000000 + delta.microseconds
            seconds, fraction = divmod(abs(elapsed_us), 1000000)
            hours, remainder = divmod(seconds, 3600)
            minutes, seconds_left = divmod(remainder, 60)
            fraction_text = f".{fraction:06d}".rstrip("0") if fraction else ""
            intervals[value] = f"{hours}h {minutes}m {seconds_left}{fraction_text}s " + ("after posting" if elapsed_us >= 0 else "before posting")
            if len(intervals) >= 64:
                return intervals
    return intervals


def receipt_fields(url, page):
    """Extract typed fields from complete machine records at their canonical URLs."""
    github = re.fullmatch(r"https://api\.github\.com/repos/([\w.-]+/[\w.-]+)/pulls/(\d+)", url)
    ledger = re.fullmatch(r"https://raw\.githubusercontent\.com/([\w.-]+/[\w.-]+)/evidence/reports/([\w.-]+)\.json", url)
    if not (github or ledger) or len(page) > 2_000_000:
        return None
    try:
        row = json.loads(page)
        if github:
            repo = row["base"]["repo"]["full_name"]
            if repo.casefold() != github[1].casefold() or str(row["number"]) != github[2]:
                return None
            event = {"kind":"merge", "repository":repo, "pr":row["number"], "head":row["head"]["sha"],
                     "commit":row["merge_commit_sha"], "at":row["merged_at"], "author":row["user"]["login"]}
            if not isinstance(event["author"], str) or not re.fullmatch(r"[a-zA-Z0-9-]{1,39}", event["author"]):
                return None
        else:
            repo = row["repository"]
            if (repo.casefold() != ledger[1].casefold() or row["id"] != ledger[2] or
                    row["status"] != "credited" or row["record"]["status"] != "credited" or
                    row["record"]["merge_commit"] != row["mergeCommit"] or
                    str(row["record"]["credited_points"]) != str(row["prCreditedPoints"]) or
                    not re.fullmatch(r"[0-9]{1,32}", str(row["prCreditedPoints"]))):
                return None
            event = {"kind":"credit", "repository":repo, "pr":row["pr"], "head":row["head"],
                     "commit":row["mergeCommit"], "at":row["completedAt"], "points":str(row["prCreditedPoints"])}
        if (type(event["pr"]) is not int or event["pr"] <= 0 or
                not all(isinstance(event[key], str) and re.fullmatch(r"[0-9a-f]{40}", event[key]) for key in ("head", "commit")) or
                not isinstance(event["at"], str) or datetime.fromisoformat(event["at"]).tzinfo is None):
            return None
        return event
    except (ValueError, KeyError, TypeError, AttributeError, RecursionError):
        return None


def linked_receipt(records):
    merges = [(ref, item) for ref, item in records.items() if item["kind"] == "merge"]
    credits = [(ref, item) for ref, item in records.items() if item["kind"] == "credit"]
    pairs = [(mref, cref) for mref, m in merges for cref, c in credits
             if m["repository"].casefold() == c["repository"].casefold()
             and all(m[key] == c[key] for key in ("pr", "head", "commit"))]
    return pairs[0] if len(pairs) == 1 else None


def receipt_hash(records, pair):
    return hashlib.sha256(json.dumps([records[ref] for ref in pair], sort_keys=True).encode("utf-8")).hexdigest()


def receipt_reason(verdict, card, records, pair, posted, submitted):
    merge, credit = (records[ref] for ref in pair)
    times = intervals_from_posting(posted, [merge["at"], credit["at"], submitted])
    def at(value):
        return value + (" (" + times[value] + ")" if value in times else "")
    findings = [row["condition"] for row in card["requirements"] if row["status"] != "met"]
    reason = "The jury approved the work against the posted requirements." if verdict == "approve" else (
        "The jury rejected the work against the posted requirements." +
        (" Missing or contradicted findings: " + ", ".join(findings) + "." if findings else ""))
    return (reason + "\nGitHub records " + merge["repository"] + " PR #" + str(merge["pr"]) + " by " + merge["author"] +
            " as merged at " + at(merge["at"]) + " [" + pair[0] + "]. The matching contribution record shows " +
            credit["points"] + " credited points at " + at(credit["at"]) + " [" + pair[1] + "]." +
            (" Taskmarket recorded submission at " + at(submitted) + "." if submitted else ""))


def read_sources(web, anchors, catalog, pages, records):
    urls = web["urls"]
    if not 1 <= len(urls) <= 3 or len(set(urls)) != len(urls):
        return {}, ("Web review requires one to three distinct cited pages from the agreed domains.", True)
    sources = {}
    for i, url in enumerate(urls, 1):
        if not any(url.startswith("https://" + host + "/") for host in web["domains"]):
            return {}, ("A cited page is outside the agreed web sources.", False)
        try:
            raw_page = gl.nondet.web.render(url, mode="text")
            if web.get("prefixOnly"):
                normalized = " ".join(raw_page.split())
                text = normalized[:6000]
                clipped = len(normalized) > 6000
            else:
                clipped = len(raw_page) > 64000
                # Receipts and final event fields frequently follow long logs. Keep both
                # ends as separate source regions. A quote must occur wholly within one.
                samples = [raw_page[:32000], raw_page[-32000:]] if clipped else [raw_page]
                text = "\n".join(" ".join(part.split()) for part in samples)
        except Exception:
            text = ""
        if not text:
            return {}, ("The jury could not read this public source: " + url, False)
        pages[url] = text
        excerpts = {}
        # Never create an excerpt across the omitted middle of a large record.
        regions = text.split("\n")
        limit = 10 if len(regions) == 2 else 20
        passages, omitted = select_passages(regions[0], anchors, limit)
        if len(regions) == 2:
            tail, _ = select_passages(regions[1], anchors, limit)
            passages.extend((1000 + n, p) for n, p in tail)
        for number, passage in passages:
            ref = "S" + str(i) + "." + str(number)
            catalog[ref] = [url, passage]
            excerpts[ref] = passage
        # Structured sources expose the terminal fields even after megabytes of logs.
        # A posting with a prefix-only agreement never reads that additional evidence.
        event = None if web.get("prefixOnly") else receipt_fields(url, raw_page)
        if event:
            ref = "S" + str(i) + ".9001"
            records[ref] = event
            summary = (event["repository"] + " PR #" + str(event["pr"]) + ": " +
                       ("merged, author " + event["author"] if event["kind"] == "merge"
                        else "credited points " + event["points"]) + ", " + event["at"])
            catalog[ref] = [url, summary]
            excerpts[ref] = summary
        incomplete = clipped or omitted
        sources[url] = {"partial": incomplete, "passages": excerpts}

    return sources, None

def citation_hashes(cited):
    # Commit to the exact passages the jury can independently verify, even when
    # a banner or an unrelated part of the live page changes between reads.
    by_url = {}
    for ref, (url, passage) in sorted(cited.items()):
        by_url.setdefault(url, []).append([ref, passage])
    return {url: hashlib.sha256(json.dumps(items).encode("utf-8")).hexdigest()
            for url, items in by_url.items()}


def scoring_context(submission, facts):
    try:
        files = json.loads(submission)
    except ValueError:
        files = None
    texts = [f["text"] for f in files if isinstance(f, dict) and isinstance(f.get("text"), str)] if isinstance(files, list) else []
    texts = texts or [submission]
    context = {"json_blocks": [], "days_from_submission": {}}
    evidence = {"C." + key: json.dumps(value, ensure_ascii=False) for key, value in facts.items()}
    counts = 0
    for i, text in enumerate(texts, 1):
        # Literal whitespace counts, never content judgments. Skip escaped
        # delimiters and inline code, whose cell boundaries can be ambiguous.
        rows = {}
        for n, line in enumerate(text.splitlines(), 1):
            if counts == 64:
                break
            line = line.strip()
            if line.startswith("|") and line.endswith("|") and "\\" not in line and "`" not in line:
                cells = line[1:-1].split("|")
                if 2 <= len(cells) <= 16 and any(c.isalnum() for c in line):
                    rows[str(n)] = [len(c.split()) for c in cells]
                    counts += 1
        if rows:
            evidence[f"checks.F{i}.words"] = json.dumps(rows)
        # IDs let a leader cite exact submitted bytes without transcribing Markdown,
        # escaped JSON or long URLs. Both leader and validators derive the same IDs.
        start, part = 0, 1
        while start < len(text):
            end = min(start + 480, len(text))
            if end < len(text):
                cut = text.rfind("\n", start, end)
                if cut >= start:
                    end = cut + 1
            evidence[f"F{i}.{part}"] = text[start:end]
            start, part = end, part + 1
        for block in re.findall(r"(?ims)^[ \t]*`{3}json[ \t]*\r?\n(.*?)^[ \t]*`{3}[ \t]*\r?$", text):
            if len(context["json_blocks"]) >= 32:
                break
            try:
                json.loads(block, parse_constant=reject_json_constant)
                valid = True
            except (ValueError, RecursionError):
                valid = False
            context["json_blocks"].append(valid)
        if facts.get("submittedAtUTC"):
            day = datetime.fromisoformat(facts["submittedAtUTC"]).date()
            date_pattern = r"(?<!\d)\d{4}-\d{2}-\d{2}(?!\d)|\b\d{1,2} [A-Za-z]{3,9} \d{4}\b"
            for value in re.findall(date_pattern, text):
                if len(context["days_from_submission"]) >= 64:
                    break
                try:
                    if "-" in value:
                        event_day = datetime.fromisoformat(value).date()
                    else:
                        d, month, year = value.split()
                        months = "january february march april may june july august september october november december".split()
                        names = months if len(month) > 3 else [name[:3] for name in months]
                        event_day = datetime(int(year), names.index(month.lower()) + 1, int(d)).date()
                    context["days_from_submission"][value] = (event_day - day).days
                except ValueError:
                    pass
    for key, values in context.items():
        if values or key == "json_blocks":
            path = "checks." + key
            evidence[path] = json.dumps(values)
            if isinstance(values, list):
                for index, value in enumerate(values):
                    evidence[f"{path}[{index}]"] = json.dumps(value)
            else:
                for date, value in values.items():
                    evidence[path + "." + date] = str(value)
    return evidence


def reject_json_constant(value):
    raise ValueError("Invalid JSON constant")


def unpack_assessment(value):
    # Some providers honour the JSON instruction even during the line-format retry,
    # including inside a Markdown code fence or a JSON-encoded string.
    if isinstance(value, dict):
        return value
    if not isinstance(value, str):
        raise ValueError("Expected a scorecard object or text")
    value = value.strip()
    if value.startswith("```") and value.endswith("```"):
        value = value.partition("\n")[2][:-3].strip()
    if value.startswith(("{", '"')):
        parsed = json.loads(value)
        if isinstance(parsed, dict):
            return parsed
        if isinstance(parsed, str):
            value = parsed.strip()
    return compact_assessment(value)


def compact_assessment(text):
    """A bounded second format when a provider returns empty or truncated JSON."""
    raw = {"requirements": []}
    for line in text.strip().splitlines():
        name, sep, body = line.strip().partition("|")
        name = name.strip().upper()
        if not sep or name not in ("F", "GRADE", "CONFIDENCE", "WHY", "RULE", "POINTS"):
            continue
        if name == "F":
            parts = [part.strip() for part in body.split("|")]
            if len(parts) != 4:
                raise ValueError("Expected condition|status|file or outside|evidence IDs")
            condition, status, kind, refs = parts
            if kind not in ("outside", "file"):
                raise ValueError("Unknown evidence type")
            raw["requirements"].append({"condition":condition, "status":status, "external":kind == "outside",
                                        "refs":[ref.strip() for ref in refs.split(",") if ref.strip() and ref.strip() != "-"]})
        else:
            key = "reasoning" if name == "WHY" else name.lower()
            if key in raw:
                raise ValueError("Duplicate scorecard field")
            raw[key] = int(body.strip()) if key in ("points", "confidence") else body.strip()
    return raw


def numbered_criteria(brief):
    """Use the buyer's own numbered units when the list is unambiguous."""
    header = re.search(r"(?im)^\s*(?:#{1,6}\s*)?acceptance criteria\s*:?\s*$", brief)
    if not header:
        return {}
    rows = {}
    for line in brief[header.end():].strip().splitlines():
        match = re.fullmatch(r"\s*(\d+)[.)]\s+(.+?)\s*", line)
        if not match:
            if line.strip():
                return {}  # A wrapped or nested list needs the full brief.
            break
        if int(match[1]) != len(rows) + 1 or len(rows) >= 63:
            return {}
        rows["A" + match[1]] = match[2]
    return rows


def criterion_label(label, criteria):
    if not isinstance(label, str) or not criteria:
        return label
    name = label.strip()
    match = re.fullmatch(r"(?i)(?:criterion\s+)?A?(\d+)(?:[.):\s-]+.*)?", name)
    if match and "A" + match[1] in criteria:
        return "A" + match[1]
    matches = [key for key, wording in criteria.items() if wording.casefold() == name.casefold()]
    return matches[0] if len(matches) == 1 else name


def ground_findings(raw, catalog, evidence, criteria):
    rows = []
    unsupported = []
    for item in raw["requirements"]:
        row = {key:item[key] for key in ("condition", "status", "external", "refs")}
        row["condition"] = criterion_label(row["condition"], criteria)
        refs = row["refs"]
        if not isinstance(refs, list) or not all(isinstance(ref, str) for ref in refs):
            raise ValueError("Use a list of evidence IDs")
        # A bad secondary ID cannot erase a genuine citation. The independent
        # validator still checks whether the surviving references prove the finding.
        known = list(dict.fromkeys(ref for ref in refs if ref in evidence or ref in catalog))
        if refs and not known:
            raise ValueError("No cited ID exists for " + str(row["condition"])[:80] + ". Use IDs from the evidence index.")
        refs = row["refs"] = known
        # A first-hand assertion can be genuine submitted work but cannot verify an
        # outside event. Give that finding its proper band rather than losing a jury.
        if row["status"] == "met" and (not refs or (row["external"] is True and not any(ref in catalog for ref in refs))):
            row["status"] = "unproven"
            unsupported.append(row["condition"])
        rows.append(row)
    grade = raw["grade"]
    # Numeric names for our four fixed grades are lossless aliases. A buyer's
    # quoted formula always goes through its own validation below.
    if isinstance(grade, str):
        grade = grade.strip().lower()
    if type(grade) is int or (isinstance(grade, str) and grade.isdecimal()):
        if "rule" in raw:
            if "points" in raw and raw["points"] != int(grade):
                raise ValueError("The two posted point totals disagree")
            raw["points"], grade = int(grade), "posted"
        else:
            grade = {100:"complete", 90:"minor", 80:"material", 70:"minimum"}[int(grade)]
    card = {"requirements":rows, "grade":grade}
    if grade == "posted":
        card.update(rule=raw["rule"], points=raw["points"])
    elif unsupported:
        card["grade"] = "incomplete"
    return card, unsupported


def score_findings(card, evidence, catalog, task_spec, rubric, criteria):
    # Each met requirement must point to evidence the jury actually received.
    # Reviewers still decide independently whether that evidence proves the claim.
    rows = card["requirements"]
    if not isinstance(rows, list) or not 1 <= len(rows) <= 64:
        raise ValueError("List the mandatory requirements")
    missing, cited, seen = [], set(), set()
    for row in rows:
        label, status, refs, external = (row[k] for k in ("condition", "status", "refs", "external"))
        if (not isinstance(label, str) or not label.strip() or len(label) > 200 or label.strip().lower() in seen or
                status not in ("met", "unproven", "contradicted") or type(external) is not bool or
                not isinstance(refs, list) or len(refs) > 16 or len(set(refs)) != len(refs)):
            raise ValueError("Invalid or duplicate requirement")
        seen.add(label.strip().lower())
        if not refs and status != "unproven":
            raise ValueError("Cite an evidence ID or mark the condition unproven")
        for ref in refs:
            if ref in catalog:
                cited.add(ref)
            elif ref not in evidence:
                raise ValueError("Unknown evidence ID: " + str(ref)[:32])
        if external and status == "met" and not any(ref in catalog for ref in refs):
            raise ValueError("An outside event needs a supporting public source")
        if status != "met":
            missing.append(label)
    if criteria and seen - {"d"} != {key.lower() for key in criteria}:
        raise ValueError("Use each posted criterion ID exactly once: " + ", ".join(criteria))
    grade = card["grade"]
    if grade == "posted":
        rule, score = card["rule"], card["points"]
        if (not isinstance(rule, str) or not 8 <= len(rule.strip()) <= 800 or
                not (rule in task_spec or rule in rubric) or type(score) is not int or not 0 <= score <= 100):
            raise ValueError("Quote the buyer's scoring rule and give its integer result")
        if missing and score >= 70:
            raise ValueError("A passing score contradicts the mandatory findings")
    elif missing:
        if grade != "incomplete":
            raise ValueError("The grade conflicts with a missing payment condition. Remove coordination-only items or explain the failed condition and use incomplete.")
        # A catch-all delivery row must not earn an extra point for work already
        # counted in A1..An. If it actually fails, include that distinct shortfall.
        counted = len(rows) - int(bool(criteria) and any(
            row["condition"].upper() == "D" and row["status"] == "met" for row in rows))
        score = 69 * (counted - len(missing)) // counted
    else:
        score = {"complete": 100, "minor": 90, "material": 80, "minimum": 70}[grade]
    return score, sorted(cited)


class TaskmarketScorecard(gl.contract.Contract):
    task_spec: str
    submission: str
    rubric: str
    metadata_json: str
    verdict: str
    score: u8
    confidence: u8
    reasoning: str
    rubric_version: str
    success: bool
    web_record: str

    def __init__(
        self,
        task_spec: str,
        submission: str,
        rubric: str,
        metadata_json: str,
    ):
        if metadata_json.startswith("bradbury-inputs/v1:"):
            if task_spec or submission or rubric:
                raise gl.vm.UserError("Ambiguous jury input transport")
            task_spec, submission, rubric, metadata_json = staged_inputs(metadata_json)
        else:
            submission = decode_submission(submission)
        self.task_spec = task_spec
        self.submission = submission
        self.rubric = rubric
        self.metadata_json = metadata_json
        self.rubric_version = "v1"
        self.success = False
        self.verdict = "error"
        self.score = u8(0)
        self.confidence = u8(0)
        self.reasoning = ""
        self.web_record = "{}"

        try:
            metadata = json.loads(metadata_json) if metadata_json else {}
            self.rubric_version = metadata.get("rubric_version", "v1")
            if metadata.get("comparison_policy") != "proposal-review/v3" or metadata.get("decision_policy") != "pass-fail":
                raise gl.vm.UserError("Expected the scorecard jury policy")
            policy_text = metadata["scorecard_policy"]
            if hashlib.sha256(policy_text.encode("utf-8")).hexdigest() != "db20a8393fe2f227145d02da04d46ee7bb50766e33e0a0a819f86d07198b5f3e":
                raise gl.vm.UserError("Unrecognized scorecard instructions")
            policy = {key:"".join(lines) for key, lines in json.loads(policy_text).items()}
            facts = {k: metadata[k] for k in ("worker", "taskId", "submitTx", "taskPostedAtUTC", "taskCreationTx",
                    "taskExpiresAtUTC", "submittedAtUTC", "verifiedPublicFiles") if k in metadata}
            web = metadata.get("web")
            anchors = evidence_anchors(task_spec, rubric, submission) if web is not None else []
            evidence = scoring_context(submission, facts)
            scope = metadata.get("milestone_count", 1) > 1
            criteria = numbered_criteria(rubric if scope else task_spec)
            scoring_input = {"task":task_spec, "rubric":rubric, "evidence":evidence, "posted_criteria":criteria}
            scoring_input["file_format"] = ("Concatenate consecutive Fi.n excerpts verbatim. Excerpt breaks "
                "are added by the court, never formatting defects in the original file.")
            if any(k.endswith(".words") for k in evidence):
                scoring_input["counts"] = ("checks.Fi.words gives whitespace counts per cell by file line, "
                    "including headers. Use the original text to identify data rows and check for skipped rows.")

            def source_failure(reason, invalid_submission=False):
                return {"verdict":"reject" if invalid_submission else "error", "score":0,
                        "confidence":100 if invalid_submission else 0, "reasoning":reason, "hashes":{}}

            def grade_evidence():
                catalog, records = {}, {}
                sources = {}
                if web is not None:
                    sources, failure = read_sources(web, anchors, catalog, {}, records)
                    if failure:
                        return source_failure(failure[0], failure[1])
                linked = linked_receipt(records)
                instruction = policy["leader"]
                if linked:
                    instruction += "\nThe typed public records match on repository, PR, head and merge commit. Use their final values. The contract will print event dates, points and elapsed times."
                if web is None:
                    instruction += "\nNo external pages were fetched for this case. Use the submitted files and recorded case facts."
                if scope:
                    instruction += "\nOnly score the selected milestone's rubric. Use the full brief for context."
                offsets = intervals_from_posting(metadata.get("taskPostedAtUTC"),
                    [passage for _, passage in catalog.values()] + [metadata.get("submittedAtUTC", "")])
                index = {"file_and_case_ids":list(evidence), "public_passage_ids":list(catalog)}
                evidence_text = json.dumps({**scoring_input, "evidence_index":index, "public_passages":sources, "structured_records":records,
                    "verified_elapsed_times":offsets}, ensure_ascii=False)
                instruction += ("\nUse distinct condition names (max 200 characters), no repeated D labels. "
                                "Use boolean external and a list of IDs for refs. Check every numeric constraint "
                                "explicitly, citing counts for length limits. Inspect content separately.\n")
                prompt = instruction + evidence_text
                prompt += "\nEnd of evidence. Return the jury scorecard JSON with requirements, grade, confidence and reasoning."
                def compile_assessment(raw):
                    if isinstance(raw, dict) and isinstance(raw.get("scorecard"), dict):
                        raw = {**raw, **raw["scorecard"]}
                    if raw.get("missing_context") is True and web is not None:
                        return source_failure("The agreed public passages were insufficient to judge the submission.")
                    card, unsupported = ground_findings(raw, catalog, evidence, criteria)
                    score, refs = score_findings(card, evidence, catalog, task_spec, rubric, criteria)
                    confidence, reason = raw["confidence"], raw["reasoning"]
                    if unsupported:
                        reason = "The cited evidence does not establish these required findings: " + "; ".join(unsupported) + "."
                    if type(confidence) is not int or not 0 <= confidence <= 100 or not isinstance(reason, str) or not reason.strip():
                        raise gl.vm.UserError("Give integer confidence and an explanation")
                    result = {"score":score, "verdict":"approve" if score >= 70 else "reject",
                              "confidence":confidence, "reasoning":reason.strip()[:3000]}
                    result["scorecard"] = card
                    if linked:
                        refs = sorted(set(refs).union(linked))
                        result["receiptHash"] = receipt_hash(records, linked)
                        result["reasoning"] = receipt_reason(result["verdict"], card, records, linked,
                            metadata.get("taskPostedAtUTC"), metadata.get("submittedAtUTC", ""))
                    if web is not None:
                        result["citations"] = {ref:catalog[ref] for ref in refs}
                        result["hashes"] = citation_hashes(result["citations"])
                    return result

                first_error = ""
                for attempt in range(3):
                    raw = None
                    try:
                        if attempt != 1:
                            raw = unpack_assessment(gl.nondet.exec_prompt(prompt, response_format="json"))
                        else:
                            raw = unpack_assessment(gl.nondet.exec_prompt(prompt))
                        result = compile_assessment(raw)
                        if (metadata.get("ranked_bounty") is True and "scorecard" in result and
                                len(result["scorecard"]["requirements"]) > 1):
                            # Losing one criterion can invalidate another. Review their factual
                            # dependencies before hashing a score that will rank real entries.
                            audit_prompt = instruction + evidence_text + "\nProposed assessment:\n" + json.dumps(result) + policy["audit"]
                            audit = unpack_assessment(gl.nondet.exec_prompt(audit_prompt, response_format="json"))
                            if audit.get("fair") is not True:
                                result = compile_assessment(audit.get("assessment", audit))
                        return result
                    except Exception as error:
                        if attempt == 1:
                            # Never guess a missing field or suppress a failed condition.
                            # Rebuild from the original evidence with the same checks.
                            prompt = ("Rebuild the entire scorecard as JSON. Discard both malformed drafts. "
                                      "Return every required finding exactly once. No pipe format.\n"
                                      + instruction + evidence_text + "\nEnd of evidence. Return only the complete JSON object.")
                            continue
                        if attempt == 2:
                            keys = ", ".join(str(k)[:32] for k in list(raw)[:8]) if isinstance(raw, dict) else type(raw).__name__
                            raise gl.vm.UserError("Invalid jury scorecard: " + type(error).__name__ + " " + str(error)[:160] + "; fields: " + keys + "; first: " + first_error)
                        first_error = type(error).__name__ + " " + str(error)[:110]
                        # Keep the repair request internally consistent. Repeating the original
                        # JSON example made real providers ignore the compact output contract.
                        prompt = evidence_text + "\nEnd of evidence. Correct this error: " + str(error)[:200] + policy["repair"] + (
                            "\nEach F line has exactly four pipes. Do not copy table separators. "
                            "Use a unique short label, a status, file or outside, then IDs or -.")

            def fair_proposal(leader_result):
                if not isinstance(leader_result, gl.vm.Return):
                    return False
                proposed = leader_result.calldata
                if not isinstance(proposed, dict):
                    return False
                fields = {"verdict", "score", "confidence", "reasoning", "scorecard"}
                if set(proposed) - (fields | ({"citations", "hashes", "receiptHash"} if web is not None else set())):
                    return False
                score = proposed.get("score")
                confidence = proposed.get("confidence")
                reasoning = proposed.get("reasoning")
                if (type(score) is not int or not 0 <= score <= 100 or
                        type(confidence) is not int or not 0 <= confidence <= 100 or
                        not isinstance(reasoning, str) or not reasoning.strip() or len(reasoning) > 3000 or
                        proposed.get("verdict") != ("approve" if score >= 70 else "reject")):
                    return False

                sources, catalog, pages, records = {}, {}, {}, {}
                if web is not None:
                    sources, failure = read_sources(web, anchors, catalog, pages, records)
                    if failure is not None:
                        # An objectively missing required link is a verifiable rejection.
                        # A source outage cannot substantiate a payment decision.
                        return failure[1] and proposed == source_failure(failure[0], True)
                    cited = proposed.get("citations")
                    if not isinstance(cited, dict) or len(cited) > 64:
                        return False
                    for ref, item in cited.items():
                        match = re.fullmatch(r"S([1-3])\.([1-9][0-9]{0,3})", ref) if isinstance(ref, str) else None
                        if not match or not isinstance(item, list) or len(item) != 2:
                            return False
                        url, passage = item
                        i = int(match.group(1)) - 1
                        if (i >= len(web["urls"]) or url != web["urls"][i] or not isinstance(passage, str) or
                                not 1 <= len(passage) <= 280):
                            return False
                        if ref.endswith(".9001"):
                            if ref not in records or item != catalog[ref]:
                                return False
                        elif passage not in pages[url]:
                            return False
                    if proposed.get("hashes") != citation_hashes(cited):
                        return False

                try:
                    scored, refs = score_findings(proposed["scorecard"], evidence, proposed.get("citations", {}), task_spec, rubric, criteria)
                    linked = linked_receipt(records)
                    if proposed.get("receiptHash") != (receipt_hash(records, linked) if linked else None):
                        return False
                    if linked:
                        refs = sorted(set(refs).union(linked))
                        if reasoning != receipt_reason(proposed["verdict"], proposed["scorecard"], records, linked,
                                metadata.get("taskPostedAtUTC"), metadata.get("submittedAtUTC", "")):
                            return False
                    if scored != score or refs != sorted(proposed.get("citations", {})):
                        return False
                except Exception:
                    return False

                review_prompt = policy["validator"]
                offsets = intervals_from_posting(metadata.get("taskPostedAtUTC"),
                    [passage for _, passage in catalog.values()] + [metadata.get("submittedAtUTC", "")])
                review_prompt += policy["criteria"]
                if scope:
                    review_prompt += "\nJudge only the selected milestone's rubric. Other milestones have their own juries."
                review_prompt += json.dumps({**scoring_input,
                    "ranked_bounty": metadata.get("ranked_bounty") is True,
                    "independently_fetched_sources": sources, "structured_records":records, "verified_elapsed_times": offsets, "proposal": proposed})
                review_prompt += '\nEnd of evidence. Check only the stated conditions of payment. Coordination alone does not determine payment. Is this fair? Return {"fair":true} or {"fair":false}.'
                try:
                    review = gl.nondet.exec_prompt(review_prompt, response_format="json")
                    if isinstance(review, dict) and type(review.get("fair")) is bool:
                        return review["fair"]
                except Exception:
                    pass
                ballot = gl.nondet.exec_prompt(review_prompt + "\nGive your decision as the single word FAIR or UNFAIR.").strip()
                return ballot.upper() == "FAIR"

            result = gl.vm.run_nondet(grade_evidence, fair_proposal)
            if web is not None:
                self.web_record = json.dumps(result["hashes"])
            self.verdict = result["verdict"]
            self.score = u8(result["score"])
            self.confidence = u8(result["confidence"])
            self.reasoning = result["reasoning"]
            if "scorecard" in result:
                card = result["scorecard"]
                self.reasoning += "\nGrade: " + card["grade"] + " (" + str(result["score"]) + "/100)."
                for row in card["requirements"]:
                    label = criteria.get(row["condition"].upper(), row["condition"])
                    if criteria and label == "D":
                        label = "Additional mandatory delivery conditions"
                    self.reasoning += "\n" + label + ": " + row["status"] + " [" + ", ".join(row["refs"]) + "]"
            for ref, (url, passage) in result.get("citations", {}).items():
                label = url if len(url) <= 180 else url[:177] + "..."
                self.reasoning += "\n" + ref + " " + label + " — “" + passage + "”"
            if "scorecard" in result:
                for ref in dict.fromkeys(ref for row in card["requirements"] for ref in row["refs"] if ref in evidence):
                    self.reasoning += "\n" + ref + " — " + evidence[ref][:480]
            self.success = result["verdict"] != "error"
        except Exception as e:
            self.reasoning = str(e)

    @gl.public.view
    def get_result(self) -> dict:
        return {
            "verdict": self.verdict,
            "score": self.score,
            "confidence": self.confidence,
            "reasoning": self.reasoning,
            "rubric_version": self.rubric_version,
            "success": self.success,
        }

    @gl.public.view
    def get_web_evidence(self) -> dict:
        return json.loads(self.web_record)

    @gl.public.view
    def get_input(self) -> dict:
        return {
            "task_spec": self.task_spec,
            "submission": self.submission,
            "rubric": self.rubric,
            "metadata_json": self.metadata_json,
        }
