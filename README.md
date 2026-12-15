# Sample: Landing Zone for the AWS European Sovereign Cloud

A small, one-command landing zone for the AWS European Sovereign Cloud (EUSC, partition `aws-eusc`, region `eusc-de-east-1`). It sets up what an organization needs before the first workload account: AWS Organizations, an AWS Control Tower landing zone (CloudTrail, Config, IAM Identity Center, controls), a Transit Gateway hub and account vending. Control Tower does the heavy lifting; the CDK code on top stays short enough to read in an afternoon.

> **Note:** This sample is for educational purposes and is not ready for production use. Work with your security and legal teams to meet your organization's security, regulatory and compliance requirements before you deploy it. Deploying this sample incurs cost.

## Why this sample exists

Setting up a landing zone is the first thing every customer does in the EUSC. Two resources already help with that, and this sample fills a gap between them:

- **Concept material.** The blog post [Architecting a secure landing zone in the AWS European Sovereign Cloud](https://aws.amazon.com/blogs/security/architecting-a-secure-landing-zone-in-the-aws-european-sovereign-cloud/) explains the design choices and what the partition supports today.
- **The Landing Zone Accelerator on AWS (LZA).** LZA supports the `aws-eusc` partition and is the comprehensive, production-grade option. It covers a broad set of security and compliance capabilities, and the LZA Universal Configuration includes EUSC-specific settings.

This sample is for teams who want a smaller starting point. It builds on Control Tower and adds only what is needed on top: a landing zone you can read in an afternoon and deploy with one command. When you need more breadth, you can extend it yourself or move to LZA, which can also run on Control Tower.

## Scope

### In scope

| Area | What the sample does |
|------|----------------------|
| AWS Organizations | Enables Organizations with all features in the management account and creates three OUs (`Security`, `Infrastructure`, `Workloads`) plus three core accounts: `LogArchive`, `Audit` and `Network`. |
| AWS Control Tower | Deploys a landing zone (version 4.0) as code, governs the `Infrastructure` and `Workloads` OUs, and enables the root-user controls on them. Control Tower brings the organization-wide CloudTrail trail, AWS Config recording in every account, security notifications in the audit account and drift detection. |
| CloudTrail and Config | Both come from the Control Tower landing zone and deliver to the `LogArchive` account. No separate stacks. |
| VPC flow logs | Every baseline VPC has a flow log (all traffic, including the Transit Gateway attachment) that the VPC Flow Logs service delivers straight to an S3 bucket in the `LogArchive` account, `landing-zone-flow-logs-<account-id>-eusc-de-east-1`. The bucket is encrypted with its own customer managed KMS key, versioned, keeps logs for 365 days (deleted or expired files stay recoverable for 30 more days) and only accepts deliveries from accounts in the organization. The `LogArchive` account owns every file, so workload administrators cannot read, change or delete delivered logs. S3 server access logs of that bucket go to a second bucket, `landing-zone-flow-logs-access-<account-id>-eusc-de-east-1` (SSE-S3, because S3 cannot deliver access logs to an SSE-KMS bucket; kept 90 days), so you can see who read or deleted a flow log file. Control Tower's own log bucket is not reused, because Control Tower manages its policy. |
| IAM Identity Center | Managed by Control Tower: it creates the permission sets and groups (`AWSControlTowerAdmins` and friends) and assigns them to every enrolled account. The sample adds one group of its own, `WorkloadAdmins`, with administrator access to every account in the `Workloads` OU, as a starting point for your own access model. Identity data is encrypted with a customer managed KMS key that the sample creates with the baseline key policy from the Identity Center user guide; you select it when you enable Identity Center. |
| Networking | One Transit Gateway in the `Network` account, shared through AWS RAM with the `Infrastructure` and `Workloads` OUs. Attachments are accepted automatically, so only accounts in those two OUs can attach a VPC; the management account and the `Security` OU cannot. Hub and attachments only. |
| Account baseline | A service-managed CloudFormation StackSet that auto-deploys into every account of the `Workloads` OU, now and later: a VPC with one private subnet per Availability Zone, attached to the Transit Gateway, with a route to the hub and a flow log to the `LogArchive` bucket. This is the CloudFormation-native stand-in for Account Factory Customization and CfCT, neither of which exists in the EUSC. Written as a CDK stack and embedded in the StackSet. |
| Consolidated billing | Comes with Organizations. Optionally adds one AWS Budgets alert on the management account so cost surprises are visible. |
| Account vending | A script that creates a member account, moves it into a governed OU and enrols it with Control Tower. The baseline StackSet takes over from there. One command per account. |
| Custom guardrails | Three SCPs for what Control Tower has no control for. `DenyLeaveOrganization` and `RestrictRegions` (API calls only in `eusc-de-east-1`) are attached to the three OUs, not to the root, so they only affect the sample's accounts. `RestrictRegions` has no effect while the EUSC has one Region; it starts to matter when a second Region is added (see [EUSC constraints](#eusc-constraints)). `DenyRootUser` is attached to the `Security` OU: landing zone 4.0 does not register that OU, so the Control Tower root-user controls cannot be enabled on it, and the SCP restricts the `LogArchive` and `Audit` root users instead. SCPs never apply to the management account. |

### Out of scope (on purpose)

- Centralized egress, NAT and traffic inspection. The Transit Gateway is there to attach them to later.
- A full security services rollout (Security Hub, GuardDuty delegated admin, Config conformance packs beyond what Control Tower records).
- DNS and cross-partition failover. That is covered by the [sovereign failover sample](https://github.com/aws-samples/sample-sovereign-failover).
- Anything that requires the standard `aws` partition. The landing zone lives entirely inside the EUSC.

## Architecture

```mermaid
graph TB
    Admin["Platform admin"]
    subgraph eusc["AWS European Sovereign Cloud<br/>aws-eusc, eusc-de-east-1"]
        subgraph Mgmt["Management account"]
            Org["AWS Organizations<br/>root + 3 OUs"]
            SCP["Custom SCPs on the 3 OUs<br/>DenyLeaveOrganization<br/>RestrictRegions<br/>DenyRootUser (Security)"]
            CT["AWS Control Tower<br/>landing zone 4.0<br/>baselines, controls"]
            IdC["IAM Identity Center<br/>Control Tower groups<br/>+ WorkloadAdmins"]
            Key["AWS KMS<br/>customer managed key<br/>for Identity Center,<br/>deletion denied"]
            SS["CloudFormation StackSet<br/>account baseline<br/>auto-deploy to Workloads"]
            Budget["AWS Budgets<br/>optional alert"]
        end
        subgraph Sec["OU: Security"]
            Log["LogArchive account<br/>S3: CloudTrail +<br/>Config logs<br/>S3: VPC flow logs"]
            Audit["Audit account<br/>Config aggregator<br/>SNS notifications<br/>audit roles"]
        end
        subgraph Infra["OU: Infrastructure<br/>(governed)"]
            Net["Network account<br/>Transit Gateway<br/>RAM share to Infrastructure and Workloads OUs"]
        end
        subgraph Wl["OU: Workloads<br/>(governed)"]
            A1["Workload account 1<br/>CloudTrail, Config<br/>VPC + TGW attachment"]
            A2["Workload account N<br/>CloudTrail, Config<br/>VPC + TGW attachment"]
        end
    end
    %% invisible links stack the management-account services in two rows
    Org ~~~ Key
    SCP ~~~ IdC
    CT ~~~ SS
    Admin -->|"deploy.sh"| Mgmt
    Admin -->|"vend-account.sh"| A1
    Org --> Sec
    Org --> Infra
    Org --> Wl
    SCP -.-> Org
    CT -->|"org trail + Config"| Log
    CT -->|"security baseline"| Audit
    CT -->|"enrol, controls"| Infra
    CT -->|"enrol, controls"| Wl
    IdC -.->|"access"| Wl
    Key -.->|"encrypts identity data"| IdC
    SS -->|"VPC baseline"| A1
    SS -->|"VPC baseline"| A2
    A1 -.->|"attachment"| Net
    A2 -.->|"attachment"| Net
    A1 -.->|"flow logs"| Log
```

## How it works

The sample follows the structure of the [sovereign failover sample](https://github.com/aws-samples/sample-sovereign-failover): a TypeScript AWS CDK app plus two shell scripts that handle the ordering CDK cannot express.

### Prerequisites

- Node.js 20.x or later and the AWS CDK CLI (`npm install -g aws-cdk`)
- AWS CLI v2
- One AWS account in the `aws-eusc` partition to act as the management account. It must not be in an organization yet: the sample creates the organization and changes organization-wide settings (trusted access for RAM and StackSets, a Control Tower landing zone, the Identity Center instance, SCPs). The deploy script stops if the account already belongs to an organization that the sample did not create. Use a fresh account; do not run the sample in an existing organization.
- An AWS CLI profile for that account with region `eusc-de-east-1`
- Three unused email addresses for the root users of the `LogArchive`, `Audit` and `Network` accounts
- IAM Identity Center enabled once in the console of that account, with the KMS key the deploy script creates (the script stops and tells you when to do this)

### Deploy

```bash
git clone <this repository>
cd sample-sovereign-landing-zone

./scripts/deploy.sh --profile eusc-mgmt \
  --log-archive-email aws-log-archive@example.com \
  --audit-email aws-audit@example.com \
  --network-email aws-network@example.com

# Add a monthly budget alert (amount in EUR, the only currency Budgets accepts in the EUSC)
./scripts/deploy.sh --profile eusc-mgmt ... --budget-email platform-team@example.com --budget-amount 500
```

By default the script asks before it deploys a change that broadens permissions. CDK shows the new or wider IAM statements, managed policies, key policy statements, Identity Center permission sets and assignments, and security group rules, and waits for you to confirm. On a first run that happens for the `IdentityCenterKey`, `ControlTower` and `PermissionSets` stacks; a re-run without changes does not ask. Changes that only narrow permissions deploy without a prompt. CDK does not include SCPs in this check, so review changes to `policies/scp/` yourself.

Without a terminal, for example in a pipeline, the script stops at the first change that needs confirmation. For unattended runs, pass `--yes` to `deploy.sh` (and to `vend-account.sh`). CDK then deploys every change without showing it first, so nobody reviews IAM changes in the management account before they take effect. That is not the safest option: use `--yes` only for a version of the sample you have already deployed or reviewed interactively, for example a pinned commit in a test pipeline.

In our tests the first run took about 40 minutes plus the Identity Center console step, most of it waiting for Control Tower. The script runs these steps and is safe to re-run:

1. Checks that the profile really is in the `aws-eusc` partition, and stops before changing anything if the account is already in an organization that the sample did not create.
2. Installs dependencies with `npm ci` from the committed lockfile and compiles the CDK app.
3. Runs `cdk bootstrap` in the management account.
4. Deploys `SovereignLandingZone-Organization`: the organization (all features) and the three OUs.
5. Deploys `SovereignLandingZone-IdentityCenterKey`: a customer managed KMS key (alias `alias/sovereign-landing-zone/identity-center`, rotation on) for IAM Identity Center. The key policy is the [baseline policy](https://docs.aws.amazon.com/singlesignon/latest/userguide/baseline-KMS-key-policy.html) from the Identity Center user guide without the delegated administrator principal. Its `kms:ViaService` conditions work unchanged in the EUSC. One statement is added: disabling the key or scheduling its deletion would make Identity Center data unreadable, so the policy denies `kms:DisableKey` and `kms:ScheduleKeyDeletion` to every principal, the root user included, except the `IdentityCenterKeyBreakGlass` role the stack creates. That role can only do those two things to this key, and it trusts the management account, so an administrator has to assume it on purpose and CloudTrail records who did. Administrators who can change the key policy can still get around the deny; it prevents mistakes and makes deletion a deliberate, logged step.
6. Creates the `LogArchive`, `Audit` and `Network` accounts with the Organizations API and moves them into their OUs. Accounts that already exist with the same email are reused. This is done in the script rather than with `AWS::Organizations::Account` because CloudFormation stops waiting after a fixed time and account creation in the EUSC can take longer.
7. Enables the `SERVICE_CONTROL_POLICY` policy type on the root with the AWS CLI. CloudFormation has no resource for this.
8. Looks up the Identity Center instance. If there is none, it prints instructions to enable it in the console and exits: on the **Enable IAM Identity Center** page, expand **Encryption at rest**, choose **Manage Encryption**, then **Customer managed key**, select the key from step 5 (the script prints its ARN), choose **Save** and then **Enable**. Otherwise it deploys `SovereignLandingZone-ControlTower`: the three Control Tower service roles and the landing zone. CloudFormation waits for the landing zone operation, which takes up to an hour.
9. Reads the ARN of the Identity Center baseline the landing zone enabled and deploys `SovereignLandingZone-Guardrails`: registers the `Infrastructure` and `Workloads` OUs, enables the root-user controls on them, attaches `DenyLeaveOrganization` and `RestrictRegions` to all three OUs and `DenyRootUser` to the `Security` OU.
10. Bootstraps CDK in the `LogArchive` account (trusting the management account) and deploys `SovereignLandingZone-FlowLogArchive` there: the KMS key and S3 bucket for the VPC flow logs, and the bucket for that bucket's access logs.
11. Enables RAM sharing with the organization, bootstraps CDK in the `Network` account (trusting the management account) and deploys `SovereignLandingZone-Network` there: the Transit Gateway and its RAM share to the `Infrastructure` and `Workloads` OUs.
12. Deploys `SovereignLandingZone-AccountBaseline`: a service-managed StackSet targeting the `Workloads` OU with the VPC template, parameterized with the Transit Gateway ID and the flow log bucket.
13. Deploys `SovereignLandingZone-PermissionSets`: the organization's own Identity Center groups and permission sets. Out of the box that is the `WorkloadAdmins` group with the `WorkloadAdministrator` permission set (`AdministratorAccess`, 4-hour sessions), assigned to every account in the `Workloads` OU.
14. Optionally deploys `SovereignLandingZone-Budget` (pass `--budget-email`, and `--budget-amount` in EUR).

### Sign in

Before anyone signs in, require MFA. In the IAM Identity Center console, under **Settings**, **Authentication**, set multi-factor authentication to prompt users every time they sign in, and require users without a registered device to register one at sign-in. Register an MFA device for the management account root user as well. The root users of the member accounts are blocked by SCPs and Control Tower controls; keep their email addresses in mailboxes that only the platform team can read.

Then create your first user and add it to two groups: `AWSControlTowerAdmins`, which Control Tower created, and `WorkloadAdmins`, which the sample created. Control Tower assigns its groups as follows ([IAM Identity Center groups for AWS Control Tower](https://docs.aws.amazon.com/controltower/latest/userguide/sso-groups.html)); this is what we found in a deployed landing zone:

| Group | Management, LogArchive, Audit | Network and vended accounts |
|-------|-------------------------------|-----------------------------|
| `AWSControlTowerAdmins` | `AWSAdministratorAccess` | `AWSOrganizationsFullAccess` |
| `AWSSecurityAuditPowerUsers` | `AWSPowerUserAccess` | `AWSPowerUserAccess` |
| `AWSSecurityAuditors` | `AWSReadOnlyAccess` (the `ViewOnlyAccess` policy) | `AWSReadOnlyAccess` |
| `AWSLogArchiveAdmins`, `AWSLogArchiveViewers` | `AWSAdministratorAccess` / `AWSReadOnlyAccess` in LogArchive only | none |
| `AWSAuditAccountAdmins` | `AWSAdministratorAccess` in Audit only | none |

`AWSControlTowerAdmins` does not give administrator access in the Network and vended accounts; that is what `WorkloadAdmins` is for. When Control Tower enrols an account, it also creates an Identity Center user for the account's root email address with `AWSAdministratorAccess` on that account only.

Sign in through the access portal; the URL is on the Identity Center settings page and follows the EUSC pattern `https://<instance-id>.eusc-de-east-1.portal.amazonaws.eu`. From here on you should not need the root user. Keep workloads and day-to-day work out of the management account: SCPs never apply to it, so the guardrails above do not protect it.

`WorkloadAdmins` gives full administrator access to every account in the `Workloads` OU. It is a starting point: replace it with least-privilege permission sets before real workloads move in. To add your own access, add an `addGroupAccess` call to `lib/permission-sets-stack.ts` (there is a commented read-only example) and run `deploy.sh` again. For more than AWS managed policies, extend the helper with `customerManagedPolicyReferences` or an `inlinePolicy`. Leave the `AWS*` permission sets alone: Control Tower manages them, so a landing zone update or reset can undo your changes.

### Vend accounts

```bash
./scripts/vend-account.sh --profile eusc-mgmt workload-dev aws-workload-dev@example.com Workloads
```

The script creates the account with `organizations create-account`, polls the creation status, moves the account into the OU, and re-applies the OU's Control Tower baseline so the new account is enrolled (CloudTrail, Config, the `AWSControlTowerExecution` role and Identity Center access). For the `Workloads` OU it then redeploys `SovereignLandingZone-PermissionSets` with the OU's current accounts, because Identity Center assignments target accounts, not OUs. Because the account is now in the `Workloads` OU, the `SovereignLandingZone-AccountBaseline` StackSet deploys the VPC and Transit Gateway attachment into it within a few minutes; no per-account networking code runs in the script. If an account with that email already exists it is reused, so the script can be repeated after a failure. Like `deploy.sh`, it asks you to confirm the new Identity Center assignment unless you pass `--yes`.

Every account gets the same VPC CIDR (`10.1.0.0/16` by default, see `lib/shared/config.ts`). Two VPCs with the same CIDR cannot talk to each other through the Transit Gateway. Assign distinct CIDRs per account before you need VPC-to-VPC traffic, for example with a StackSet instance parameter override (this replaces the account's VPC, so do it right after vending):

```bash
aws cloudformation update-stack-instances --stack-set-name SovereignLandingZone-AccountBaseline \
  --deployment-targets OrganizationalUnitIds=<workloads-ou-id>,Accounts=<account-id>,AccountFilterType=INTERSECTION \
  --regions eusc-de-east-1 --parameter-overrides ParameterKey=VpcCidr,ParameterValue=10.2.0.0/16
```

Amazon VPC IPAM is the option that scales beyond a handful of accounts.

### Running CDK directly

`deploy.sh` discovers everything the CDK app needs and passes it as context. To run the CDK CLI yourself:

```bash
npm run build
npx cdk synth \
  -c logArchiveAccountId=777788889999 -c auditAccountId=888899990000 \
  -c identityCenterEnabledBaselineArn=arn:aws-eusc:controltower:eusc-de-east-1:111122223333:enabledbaseline/... \
  -c networkAccountId=444455556666 -c managementAccountId=111122223333 -c organizationId=o-xxxx \
  -c sharedOuIds=ou-xxxx-infrastructure,ou-xxxx-workloads \
  -c transitGatewayId=tgw-0123456789abcdef0 -c flowLogBucketArn=arn:aws-eusc:s3:::<flow-log-bucket> \
  -c identityCenterInstanceArn=arn:aws-eusc:sso:::instance/ssoins-0123456789abcdef \
  -c identityStoreId=d-0123456789 -c workloadAccountIds=555566667777,666677778888 \
  -c budgetEmail=platform-team@example.com -c budgetAmountEur=500
```

The Organization and IdentityCenterKey stacks are always synthesized. Without `logArchiveAccountId` and `auditAccountId` the Control Tower stack is not; without `identityCenterEnabledBaselineArn` the Guardrails stack is not; without `logArchiveAccountId` and `organizationId` the FlowLogArchive stack is not; without the four network context values the Network stack is not; without `transitGatewayId` and `flowLogBucketArn` the AccountBaseline stack is not; without `identityCenterInstanceArn` and `identityStoreId` the PermissionSets stack is not; without `budgetEmail` the budget stack is not.

### Tear down

Control Tower is not removed by deleting a stack. Decommission the landing zone in the Control Tower console first (this removes the baselines, controls and the trail), then delete the stacks in reverse order: `Budget`, `PermissionSets`, `AccountBaseline` (this removes the VPCs and their flow logs from every Workloads account), `Network` (in the Network account), `FlowLogArchive` (in the LogArchive account; the `landing-zone-flow-logs-<account-id>-eusc-de-east-1` bucket, its key and the `landing-zone-flow-logs-access-<account-id>-eusc-de-east-1` access-log bucket are retained with the logs. Delete them by hand once you no longer need the logs, and delete both buckets before you deploy the sample into the same account again, because the new stack needs the names), `Guardrails`, `ControlTower`, `IdentityCenterKey`, `Organization`. The Identity Center KMS key is retained when its stack is deleted, because deleting it makes Identity Center data unreadable. Once Identity Center is deleted or switched to an AWS owned key, schedule the key for deletion (7 to 30 day waiting period) before you delete the `IdentityCenterKey` stack. The key policy only allows that for the `IdentityCenterKeyBreakGlass` role, and deleting the stack deletes the role: assume the role (its ARN is the stack's `BreakGlassRoleArn` output) and schedule the deletion from that session. The organization and the OUs are retained because OUs with accounts in them cannot be deleted; move the accounts to the root and delete the OUs by hand if you want them gone. Closing accounts takes time and is limited by quota.

While it runs, the landing zone costs money even without workloads: the Transit Gateway is billed per hour and per attachment hour (one attachment per `Workloads` account) plus data processed, Config records configuration items in every account, and CloudTrail, Config and VPC flow logs, plus the flow log bucket's access logs, accumulate in S3 in the `LogArchive` account (flow log delivery is billed per GB, plus one KMS key). The Transit Gateway attachments grow with the number of accounts. Check the EUSC pricing pages for current prices, and set the budget alert from [Deploy](#deploy). Tearing the sample down as described above stops these costs.

## Repository layout

```
bin/app.ts                       CDK app: wires the nine stacks together
lib/shared/config.ts             Region, stack names, OU names, baseline and control IDs
lib/organization-stack.ts        AWS::Organizations::Organization and OUs
lib/identity-center-key-stack.ts Customer managed KMS key for IAM Identity Center
lib/control-tower-stack.ts       Control Tower service roles and AWS::ControlTower::LandingZone
lib/guardrails-stack.ts          EnabledBaseline + EnabledControl per OU, custom SCPs on the OUs
lib/flow-log-archive-stack.ts    S3 buckets and KMS key for the VPC flow logs and their access logs, in the LogArchive account
lib/network-stack.ts             Transit Gateway in the Network account, shared via AWS RAM
lib/account-baseline-stack.ts    Service-managed StackSet: VPC + TGW attachment + flow log into every Workloads account
lib/permission-sets-stack.ts     Identity Center groups + permission sets, e.g. WorkloadAdmins for the Workloads accounts
lib/budget-stack.ts              Optional AWS::Budgets::Budget with email alerts
policies/scp/                    SCP documents, partition-neutral (arn:*:...)
scripts/deploy.sh                One-command deploy in the right order
scripts/vend-account.sh          Create, enrol and connect a member account
```

## EUSC constraints

What the sample does about the differences listed on the [EUSC service pages](https://docs.aws.eu/esc/latest/userguide/services.html):

| Service | EUSC difference | Effect on this sample |
|---------|-----------------|-----------------------|
| AWS Organizations | Backup, tag, AI services opt-out and chat application policies are not available. Email notifications are disabled. | Only SCPs are used. Confirm actions in the Organizations console rather than waiting for mail. |
| AWS Control Tower | Account Factory, AFT, CfCT, Account Factory Customization, RCP and declarative controls, and the Backup integration are not available. The legacy `SetupLandingZone` and guardrail APIs are not available; the landing zone, baseline and control APIs are. | The manifest disables Backup. Account vending is our own script. Everything uses the newer APIs through CloudFormation. |
| AWS CloudTrail | CloudTrail Lake is not available. | The Control Tower organization trail delivers to S3 in the `LogArchive` account. Query with Athena if you need to search it. |
| AWS Config | No PrivateLink; no proactive evaluation mode for rules. | Only detective recording and controls are used. |
| IAM Identity Center | Single Region. ARNs use `arn:aws-eusc:sso:::instance/...`. No custom access portal alias. | Managed by Control Tower. The README documents the fixed portal URL pattern. The customer managed key policy keeps the `kms:ViaService` patterns from the user guide: the EUSC reports `sso.eusc-de-east-1.amazonaws.com` and `identitystore.eusc-de-east-1.amazonaws.com`, not `amazonaws.eu`, even though the service endpoints end in `amazonaws.eu`. |
| IAM | No global STS endpoint, regional endpoints only. Not every service has a service-linked role. | Scripts set `AWS_REGION=eusc-de-east-1` so the CLI uses the regional endpoint. |
| AWS Transit Gateway | Inter-Region peering and policy-based routing are not available. | Neither is used; there is one Region. |
| Amazon VPC | Inter-Region peering, Reachability Analyzer, Network Access Analyzer, Route Server and Encryption Control are not available. | None used. |
| AWS Resource Access Manager | No differences. | None. |
| Billing and Cost Management | Budgets *reports* and the chatbot integration are missing. Budgets themselves are listed as available. | The LZA EUSC configuration currently leaves Budgets out, so the budget stack is optional. Budgets in the EUSC only accept EUR as the currency, so the budget amount is in EUR. |
| CloudFormation, CDK | Only Git Sync is missing; CDK has no differences. Service-managed StackSets work (Control Tower itself uses them). | The account baseline is a StackSet. `@aws-cdk/core:enablePartitionLiterals` is off so templates render `${AWS::Partition}`. |

Verified on two deployments into fresh EUSC management accounts, the second from scratch without code changes:

- `AWS::ControlTower::*`, `AWS::RAM::ResourceShare`, `AWS::Budgets::Budget` and service-managed StackSets work in EUSC CloudFormation.
- Landing zone version 4.0 is the latest offered, and it only accepts version 5.0 of the `AWSControlTowerBaseline` OU baseline.
- Control Tower manages IAM Identity Center in the EUSC: it creates six groups and four permission sets (`AWSAdministratorAccess`, `AWSPowerUserAccess`, `AWSReadOnlyAccess`, `AWSOrganizationsFullAccess`) and assigns them as described in [Sign in](#sign-in). The Account Factory groups from the commercial documentation are not created.
- The Identity Center console in the EUSC offers a customer managed KMS key when enabling the instance. Enabling with the sample's key works, and Control Tower can manage the instance with the key in place.
- The `AWS-GR_RESTRICT_ROOT_USER` and `AWS-GR_RESTRICT_ROOT_USER_ACCESS_KEYS` controls are in the EUSC control library.
- Budgets work, but only with EUR as the currency.
- Creating the landing zone took about 20 minutes, and registering each governed OU with Control Tower about 9 minutes.
- Accounts see two Availability Zones in `eusc-de-east-1` (`eusc-de-east-1a` and `eusc-de-east-1b`), so the baseline VPC has two subnets.
- `vend-account.sh` creates and enrols an account with the region-restriction SCP in place, and the StackSet deploys the baseline VPC and Transit Gateway attachment within minutes of enrolment. Vending took 8 to 10 minutes per account, including the `PermissionSets` redeploy.
- Two vended accounts with distinct CIDRs (`10.1.0.0/16`, `10.2.0.0/16`) reach each other through the Transit Gateway (ICMP between instances in the private subnets).
- The `PermissionSets` stack deploys with the customer managed Identity Center key in place, and `vend-account.sh` adds the assignment for a newly vended account.
- `kms:ViaService` for Identity Center and Identity Store is `sso.eusc-de-east-1.amazonaws.com` and `identitystore.eusc-de-east-1.amazonaws.com`. A role with Identity Store permissions and no KMS permissions can create users through the key policy's organization statement; with `amazonaws.eu` in the condition the same call fails with `KMS_ACCESS_DENIED`.
- Services that are global in other partitions (IAM, Organizations, STS, Identity Center, Route 53) record `eusc-de-east-1` as their Region, so the region-restriction SCP does not apply to them today, and its `NotAction` list only starts to matter if the EUSC adds a second Region. No request was denied by an SCP in the member accounts during deployment, enrolment and vending.

## Limitations and next steps

- **CIDR allocation.** Every baseline VPC gets the same CIDR by default; [Vend accounts](#vend-accounts) shows the per-account override. Amazon VPC IPAM would hand out distinct ranges automatically; it is left out to keep the sample small.
- **Route table design.** The Transit Gateway uses its default route table with automatic association and propagation, so every attached VPC can reach every other one. Fine for a first environment; most organizations will want separate route tables for production and non-production.
- **Log encryption.** CloudTrail and Config logs in the `LogArchive` account use SSE-S3, the Control Tower default. To use a customer managed KMS key, create a key in the management account whose policy lets CloudTrail and Config use it, and set `kmsKeyArn` in the `centralizedLogging` configuration of the landing zone manifest in `lib/control-tower-stack.ts`.
- **Baseline protection.** Administrators of a Workloads account can delete the baseline resources in it, including the flow log, which stops new records (delivered logs stay in the `LogArchive` bucket). An SCP on the `Workloads` OU that denies changes to the baseline resources except by the StackSet execution role would prevent that.
- **Default security group.** Each baseline VPC keeps its default security group with the default rules: inbound traffic from other members of the group, and all outbound traffic, which can reach other VPCs on the Transit Gateway (there is no internet gateway or NAT). Security Hub control EC2.2 flags this. Removing the rules needs a Lambda-backed custom resource, which the sample leaves out. Do not attach workloads to the default security group.
- **External identity provider.** The sample uses the Identity Center identity store. Connecting an external identity provider is a next step that the sample does not automate.

## Related resources

- [Landing Zone Accelerator on AWS](https://github.com/awslabs/landing-zone-accelerator-on-aws): the reference for how a landing zone handles the `aws-eusc` partition today (partition-aware ARNs, STS endpoints, service-linked roles, and which features the EUSC configuration has to disable). EUSC sample configurations live in the [LZA Universal Configuration](https://github.com/aws/lza-universal-configuration).
- [Sovereign failover sample](https://github.com/aws-samples/sample-sovereign-failover): failover between `eu-central-1` and `eusc-de-east-1` with IAM Roles Anywhere. This sample reuses its CDK project layout and deploy script pattern. Related posts:
  - [Sovereign failover: design for digital sovereignty using the AWS European Sovereign Cloud](https://aws.amazon.com/blogs/architecture/sovereign-failover-design-for-digital-sovereignty-using-the-aws-european-sovereign-cloud/)
  - [Transfer data across AWS partitions with IAM Roles Anywhere](https://aws.amazon.com/blogs/security/transfer-data-across-aws-partitions-with-iam-roles-anywhere/)

## Security

See [CONTRIBUTING](CONTRIBUTING.md#security-issue-notifications) for more information.

## License

Apache License 2.0. See [LICENSE](LICENSE).

**Author:** Ivo Kammerath, Bruno Corijn
**Reviewer:** Ben Freiberg
