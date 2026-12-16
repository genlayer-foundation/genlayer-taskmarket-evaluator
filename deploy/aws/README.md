# Operate Internet Court on Foundation AWS

The Tempo testnet worker runs on one private ARM64 EC2 instance in the Foundation Apps account, in `us-east-1`. Systems Manager provides administrative access. The read-only ledger listens on the host’s loopback interface at port 4732. The worker checks enrolled tasks every ten seconds. The worker automatically discovers public assignments to the evaluator address on Tempo.

## Inspect the installation

Both workers submit fresh rulings to Bradbury Phase 3. Run `node dist/src/taskmarket/main.js preflight` in each worker to check the deployment, evaluator schema, current quote and signer balance. The execution node is `https://rpc.bradbury.genlayer.com`. The SDK uses the Orbit RPC for gas, signed submissions and consensus receipts. On a cutover, an earlier journaled deployment stays on its original consensus contract. The public record links its Phase 2 deployment receipt on Orbit.

Use the Foundation Apps SSO profile below or equivalent account credentials. Run these commands from an operator terminal.

```sh
export AWS_PROFILE=foundation-apps AWS_REGION=us-east-1
stack=taskmarket-evaluator-testnet
aws sts get-caller-identity
instance=$(aws cloudformation describe-stacks --stack-name "$stack" --query "Stacks[0].Outputs[?OutputKey=='HostId'].OutputValue | [0]" --output text)
bucket=$(aws cloudformation describe-stacks --stack-name "$stack" --query "Stacks[0].Outputs[?OutputKey=='Bucket'].OutputValue | [0]" --output text)
aws cloudwatch describe-alarms --alarm-name-prefix "$stack"
aws ssm start-session --target "$instance"
```

In the host session, use `sudo docker ps`, `sudo docker logs --tail 40 taskmarket-worker`, or `sudo systemctl status taskmarket-monitor.timer`. To view the live ledger, use a separate operator terminal with the AWS Session Manager plugin. Open localhost port 14732 while the session runs.

```sh
aws ssm start-session --target "$instance" --document-name AWS-StartPortForwardingSession \
  --parameters '{"portNumber":["4732"],"localPortNumber":["14732"]}'
```

## Automatic enrollment

Buyers select Internet Court on the Taskmarket posting. The worker scans finalized assignment events at the active head and backfills older blocks. The network-bound journal keeps its cursors in `assignment_scans` and pending lookups with their retry reason in `assignment_queue`. An outage leaves the last successfully scanned range intact. Public plain-text briefs use the posted requirements. Formatted or JSON v2 agreements retain their exact milestone prices and judging rules.

Use `node dist/src/taskmarket/main.js show <task-id>` in the relevant worker to inspect a case. The `track` command remains available for recovery. Keep one signing worker per journal.

A legacy v1 jury can withhold the payment decision. After a Taskmarket evaluator timeout, the requester may reject a delivered claim under its frozen terms. To publish that separate buyer decision, run `node dist/src/taskmarket/main.js record-requester-rejection TASK_ID TIMEOUT_TX REJECTION_TX` inside the matching worker. This reads both public receipts and records the refund and worker rejection fee only if the task events and token transfers agree. It sends no transaction.

## Tempo mainnet worker

The same private host runs `taskmarket-worker-mainnet` and `taskmarket-ledger-mainnet` on a separate data volume directory at `/srv/taskmarket-evaluator/mainnet`. The private ledger binds to loopback port 4733. The mainnet containers receive their own journal and only the worker mounts its dedicated credentials. The backup is `backups/mainnet.sqlite`. The shared monitor checks both workers and publishes network-labelled public receipts.

Set `TASKMARKET_SETTLEMENT_NETWORK=tempo-mainnet` when running the installer for this pair. Its secret is `taskmarket-evaluator-testnet/mainnet-evaluator`. On a replacement host, restore only the matching mainnet journal and reconcile in-flight jobs. The initial empty backup is written once using a conditional S3 put. The installer requires a valid backup whenever the state directory is empty.

The mainnet evaluator wallet is `0x967571C1332800D72eEE2E381984155748599246` on Tempo. The dedicated Bradbury signer is `0xBcbD6e1A10b89a24459786Fa12D7d3e4Db852c22`. Confirm the mainnet identity, available OUSD and Bradbury deposit before accepting a job. Confirm the buyer understands the public testnet ruling controls real OUSD via the operator relay. Generate the public description from the agreed file with `TASKMARKET_SETTLEMENT_NETWORK=tempo-mainnet npm run --silent taskmarket:evaluator -- describe examples/taskmarket/hybrid.json`. When using priced milestones, publish the full generated description. The mainnet worker discovers it automatically.

```sh
sudo docker exec taskmarket-worker-mainnet node dist/src/taskmarket/main.js track <mainnet-task-id> examples/taskmarket/hybrid.json
```

## Release or recover

The signing worker watches enrolled cases independently of its settlement loop. Its publisher socket at `/run/taskmarket-live/publish.sock` accepts only the public case projection and acknowledges each upload to S3. CloudFront disables caching on `/cases/*`. The worker publishes a public case from enrollment and confirms the submission is visible there before starting a fresh ruling. Anyone can open the case from the explorer to follow the jury and appeal deadline. Taskmarket inboxes receive optional alerts. Missing inboxes and mail outages never delay judging. Participants planning to appeal should prepare a funded Bradbury wallet before delivery.

The SQLite tables `live_cases` and `notice_deliveries` preserve the last public record and per-wallet delivery receipts across restarts. Check `taskmarket-publisher.service` or `taskmarket-publisher-mainnet.service` on the host if case publication stops. A local signing worker also needs this publisher. Run `AWS_PROFILE=foundation-apps AWS_REGION=us-east-1 python3 deploy/aws/host.py publish-cases "$receipts" tempo-testnet "$TMPDIR/taskmarket-cases/publish.sock"` with the appropriate bucket and set `TASKMARKET_PUBLISH_SOCKET` to that socket. Operators hosting their own site set `TASKMARKET_PUBLIC_URL` to its HTTPS origin. The local simulation requires neither publication nor email.

The `PublicSite` stack output is the standalone Internet Court × Taskmarket landing page. Its `/explorer` reads the same-origin `ReceiptFeed` output. The monitor indexes enrolled jobs from each network’s bound journal. The `inProgress` list includes cases awaiting a submission and milestones still before the AI jury. The explorer reads each active case’s public live record for provisional decisions and appeals. Once every milestone has a finalized ruling, the case leaves the in-progress list. In `completed.json`, the `unsettled` list includes the agreed reward and jury reasons. Once the evaluator verifies a Tempo payment or refund, the job moves to `evaluations` with the transfer amount and receipt. The monitor publishes changes every minute and requests one minute of caching.

The `eligibility` list contains the ID, network, venue, check time and an allowlisted reason for independently confirmed public assignments outside the service terms. The worker rechecks these postings every five minutes. Both the monitor and the explorer omit checks older than ten minutes. A publicly listed task with restricted submissions can receive a generic eligibility notice. The worker never needs to read those submissions. Unlisted, private, password-protected, unconfirmed and enrolled assignments are excluded from this list. Queue errors stay in the journal. At upgrade each wallet rechecks previously held postings once through its normal queue of up to 12 per tick.

To release a site change, run the following from the repository root with the Foundation AWS profile and region set. The evaluator publishes the feed independently.

```sh
npm run build:eligibility
receipts=$(aws cloudformation describe-stack-resource --stack-name "$stack" --logical-resource-id Receipts --query StackResourceDetail.PhysicalResourceId --output text)
aws s3 cp site/assets/ "s3://$receipts/assets/" --recursive --cache-control "public, max-age=60"
preview_dir=$(mktemp -d)
python3 deploy/aws/render_explorer_previews.py "$preview_dir"
aws s3 cp "$preview_dir/" "s3://$receipts/assets/previews/" --recursive --content-type text/html --cache-control "public, max-age=60"
aws s3 cp site/explorer.html "s3://$receipts/explorer.html" --content-type text/html --cache-control "public, max-age=60"
aws s3 cp site/case.html "s3://$receipts/case.html" --content-type text/html --cache-control "public, max-age=60"
aws s3 cp site/index.html "s3://$receipts/index.html" --content-type text/html --cache-control "public, max-age=60"
```

- The [CloudFormation template](stack.yaml) creates the host, an outbound-only security group, an encrypted gp3 disk retained on termination, a private ECR repository, a versioned private S3 bucket, a scoped instance role, and CloudWatch alarms. Select an existing private subnet with outbound access. The deployment uses the same AWS account and region for each resource.
- Build the root Dockerfile for `linux/arm64`, push an immutable commit tag into the stack’s ECR repository, and record the image digest. Put [install.sh](install.sh) and [host.py](host.py) in the private backup bucket as `release/install.sh` and `release/host.py`. The host can write the journal backup for each network there and the public index in the dedicated receipts bucket.
- The Secrets Manager secret `taskmarket-evaluator-testnet/evaluator` holds a JSON object with the evaluator’s Taskmarket device profile under `taskmarket` and its Bradbury key under `bradbury`. Only the signing container mounts the hydrated credential files. Keep the requester and worker wallets separate.
- For first installation or replacement, stop the old signing process and verify it has exited. Prefer the original retained encrypted volume. When restoring from backup, reconcile any in-flight deployment with Bradbury and Tempo before starting a replacement worker. Restore `backups/journal.sqlite` using a verified SQLite online backup and confirm its integrity and last transaction. A running SQLite WAL database requires a consistent SQLite backup.
- From the target’s Systems Manager session as root, set `AWS_REGION`, `BUCKET`, `RECEIPTS_BUCKET` and `IMAGE` to the release’s region, private backup bucket, dedicated receipt bucket (the stack’s `Receipts` resource) and full ECR image URI **with digest**. Download `release/install.sh` and invoke it with Bash. The installer restores the backup only on a fresh disk and starts the worker, private ledger and timer. Reboots restart both containers automatically.
- The timer checks the worker lock, ledger and consistent SQLite backup every minute. It publishes `Healthy` and `NeedsAttention` under `GenLayer/Taskmarket`. Jobs held for review and review deadlines within two hours raise the attention alarm. Testnet alerts stay in CloudWatch. Previous journal versions are retained for 30 days.
- Deploy the worker image and matching `host.py` for both networks before updating the stack. On the dual-network Foundation host, use `MonitorMainnet=true` in the CloudFormation update. The mainnet installer enables host sampling with `MONITOR_MAINNET=1`. A testnet-only stack uses the default `MonitorMainnet=false`.
- In `GenLayer/Taskmarket`, select dimensions `Service` (the stack name) and `Network` (`tempo-testnet` or `tempo-mainnet`). `AssignmentScanLagBlocks` measures blocks between the active wallet’s last forward scan and the current finalized Tempo head. A value above 1,000 for three one-minute periods raises its alarm. Inspect the worker’s assignment scan errors, its active cursor, and the RPC’s finalized head.
- `OldestPendingCasePublicationSeconds` measures time since the oldest first case link or changed live record became due for upload. Successful acknowledgments clear pending records. An idle, fully published journal reports zero. A value above 120 seconds for three one-minute periods raises its alarm. Check the network’s publisher service, worker logs and pending records in `pending_case_publications`. Missing samples count as breaching for both progress alarms. Check the monitor timer, the bound journal and Tempo RPC availability if data is missing.
- Verify recovery by checking the restored recipient, amount and receipt for the [settled pilot](../../examples/taskmarket/settled-pilot.json). Run `docker exec taskmarket-worker node dist/src/taskmarket/main.js preflight` and confirm the Bradbury signer and Taskmarket network. For the Tempo address, run `docker exec -e TASKMARKET_HOME=/app/data/pilot/evaluator taskmarket-worker node node_modules/@lucid-agents/taskmarket/dist/index.js --network tempo-testnet address`.

## Routine releases and monitoring

A push to Foundation main runs CI. After all three test jobs pass, GitHub builds an ARM64 image, tags it with the full commit SHA in immutable ECR, and requests an application release on the existing host. The host checks the current Foundation main SHA, serializes releases, replaces both worker/ledger pairs, and verifies the local ledger, worker lock and startup state. A failed replacement restores the previous digests. A terminated release leaves a recovery record for the next run. GitHub publishes the static site after the host acknowledges the release. A manual run of CI on main retries the same revision.

Testnet can report `waiting-for-taskmarket` when the testnet discovery service is unavailable. The worker retries the full network check before it starts processing work. The monitor reports the wait and its scan lag. Mainnet promotion requires a ready mainnet worker.

After startup each worker rechecks the chain, Taskmarket revision and both evaluator functions at one finalized block every minute. A confirmed mismatch reports `waiting-for-taskmarket` even when assignment scans keep advancing. An RPC error preserves the last verified status. The next compatible read restores `ready`. These checks only report health and never authorize a new revision or change a case.

Run the **Evaluator health** workflow on main to read the latest timestamped host sample, backup checks, scan cursors, publication delay, retry counts and the six existing alarm states. The host samples every minute. A missing or stale report fails the read. The workflow summary is visible in the public repository and contains operational counters only. Existing CloudWatch alarms retain their notification settings.

On the Foundation host, `combinedAlarms` identifies the two alarms that cover both Tempo networks. Their `taskmarket-evaluator-testnet` prefix is the stack name. A case held for review on either network sets `needsAttention` and can fail the workflow even when both workers are ready. Check each worker and the public case deadlines before attributing an alarm to a network. The four scan lag and publication alarms each identify a specific network.

### Foundation administrator setup

Use the Foundation Apps SSO profile in us-east-1 for changes to the deployment boundary. The separate `internet-court-taskmarket-delivery` stack in [delivery.yaml](delivery.yaml) uses the existing GitHub OIDC provider. Supply the evaluator instance ID and the existing instance role name. The trust policy binds the immutable Foundation organization and repository IDs and the main ref. The publisher can push images to the evaluator repository, request the fixed application release document on that instance, read the matching release receipts, and upload static site assets. The monitor can read the single health object and the evaluator alarms. The app containers retain the wallet access needed for evaluation.

Before replacing a container, the release process checks for 4 GiB of free space on the Docker filesystem. It can evict older local evaluator images after confirming their digests still exist in Foundation ECR. It protects the current and rollback images, all containers, and the three newest cached images. If space is still insufficient, the release stops before changing the workers.

After applying this stack, run `AWS_PROFILE=foundation-apps python3 deploy/aws/install-delivery.py` from the reviewed checkout. This installs the host-owned release and monitoring programs. Set the GitHub repository variable `INTERNET_COURT_DELIVERY` to `enabled` and run CI on main. To suspend new automatic releases, unset the variable. Changes to IAM, host programs, signing configuration, networking, DNS or the CloudFormation stacks require administrator access. Routine workflows use short-lived credentials.
