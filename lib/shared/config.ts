/**
 * Shared configuration for the EUSC landing zone sample.
 *
 * Everything here is a plain constant so the stacks stay readable. Change the
 * names below if your organization uses a different naming convention.
 */

/** The only Region in the AWS European Sovereign Cloud today. */
export const EUSC_REGION = 'eusc-de-east-1';

/** Partition identifier of the AWS European Sovereign Cloud. */
export const EUSC_PARTITION = 'aws-eusc';

/** Prefix for all CloudFormation stacks created by this sample. */
export const STACK_PREFIX = 'SovereignLandingZone';

/** Stack names, so scripts and the CDK app agree on them. */
export const STACK_NAMES = {
  organization: `${STACK_PREFIX}-Organization`,
  identityCenterKey: `${STACK_PREFIX}-IdentityCenterKey`,
  controlTower: `${STACK_PREFIX}-ControlTower`,
  guardrails: `${STACK_PREFIX}-Guardrails`,
  flowLogArchive: `${STACK_PREFIX}-FlowLogArchive`,
  network: `${STACK_PREFIX}-Network`,
  accountBaseline: `${STACK_PREFIX}-AccountBaseline`,
  permissionSets: `${STACK_PREFIX}-PermissionSets`,
  budget: `${STACK_PREFIX}-Budget`,
} as const;

/**
 * Organizational units created directly under the organization root.
 * Security holds the Control Tower service integration accounts (log archive
 * and audit). Infrastructure holds the network account with the Transit
 * Gateway. Workloads is where vended accounts go.
 */
export const ORGANIZATIONAL_UNITS = ['Security', 'Infrastructure', 'Workloads'] as const;
export type OrganizationalUnitName = (typeof ORGANIZATIONAL_UNITS)[number];

/**
 * OUs that Control Tower governs (baseline + controls). Landing zone 4.0 does
 * not register the Security OU; guardrails-stack.ts restricts its root user
 * with the DenyRootUser SCP instead.
 */
export const GOVERNED_UNITS: readonly OrganizationalUnitName[] = ['Infrastructure', 'Workloads'];

/**
 * Core accounts, created by scripts/deploy.sh (not by CloudFormation, see
 * organization-stack.ts). LogArchive and Audit are the Control Tower service
 * integration accounts; Network owns the Transit Gateway.
 */
export const CORE_ACCOUNTS = {
  logArchive: { name: 'LogArchive', ou: 'Security' },
  audit: { name: 'Audit', ou: 'Security' },
  network: { name: 'Network', ou: 'Infrastructure' },
} as const satisfies Record<string, { name: string; ou: OrganizationalUnitName }>;

/** Alias of the customer managed KMS key for IAM Identity Center. */
export const IDENTITY_CENTER_KEY_ALIAS = 'alias/sovereign-landing-zone/identity-center';

/**
 * Name prefix of the flow log bucket in the LogArchive account. The full name
 * is `<prefix>-<account-id>-<region>`, like Control Tower's own log buckets.
 */
export const FLOW_LOG_BUCKET_PREFIX = 'landing-zone-flow-logs';

/** Name prefix of the bucket that receives the flow log bucket's S3 server access logs. */
export const FLOW_LOG_ACCESS_LOG_BUCKET_PREFIX = 'landing-zone-flow-logs-access';

/** Alias of the KMS key for the flow log bucket in the LogArchive account. */
export const FLOW_LOG_KEY_ALIAS = 'alias/sovereign-landing-zone/flow-logs';

/** Days a deleted or expired flow log file stays recoverable as a noncurrent version. */
export const FLOW_LOG_NONCURRENT_DAYS = 30;

/**
 * Name of the break-glass IAM role in the management account, created by the
 * IdentityCenterKey stack. It is the only principal that may disable the
 * Identity Center key or schedule its deletion; the key policy denies both
 * actions to everyone else and refers to the role by this name.
 */
export const IDENTITY_CENTER_KEY_BREAK_GLASS_ROLE = 'IdentityCenterKeyBreakGlass';

/** Control Tower landing zone version. 4.0 removes the fixed OU layout from the manifest. */
export const LANDING_ZONE_VERSION = '4.0';

/** Retention of the central CloudTrail and Config logs in the log archive account, in days. */
export const LOG_RETENTION_DAYS = 365;
export const ACCESS_LOG_RETENTION_DAYS = 90;

/**
 * Control Tower baseline that registers an OU. The ID is the same in every
 * Region and partition; only the ARN prefix differs. Landing zone 4.0 only
 * accepts baseline version 5.0:
 * https://docs.aws.amazon.com/controltower/latest/userguide/table-of-baselines.html
 * https://docs.aws.amazon.com/controltower/latest/userguide/types-of-baselines.html
 */
export const CONTROL_TOWER_BASELINE_ID = '17BSJV3IGJ2QSGA2';
export const CONTROL_TOWER_BASELINE_VERSION = '5.0';

/** Identity Center baseline the landing zone enables; its EnabledBaseline ARN is a parameter of the OU baseline. */
export const IDENTITY_CENTER_BASELINE_ID = 'LN25R72TTG6IGPTQ';

/**
 * Control Tower controls enabled on every governed OU, on top of the
 * mandatory controls the baseline brings (CloudTrail and Config protection).
 * These replace the root-user part of the former ProtectBaseline SCP.
 */
export const ENABLED_CONTROLS = ['AWS-GR_RESTRICT_ROOT_USER', 'AWS-GR_RESTRICT_ROOT_USER_ACCESS_KEYS'] as const;

/** Transit Gateway in the network account. */
export const TRANSIT_GATEWAY = {
  name: 'landing-zone-tgw',
  /** Private ASN for the hub. */
  amazonSideAsn: 64512,
} as const;

/** Baseline deployed into every account of the governed OUs by a service-managed StackSet. */
export const ACCOUNT_BASELINE = {
  stackSetName: 'SovereignLandingZone-AccountBaseline',
  vpcName: 'landing-zone-vpc',
  /** Every account gets this CIDR until you assign distinct ones. */
  defaultVpcCidr: '10.1.0.0/16',
  /**
   * Number of Availability Zones the baseline VPC spans. Accounts in
   * eusc-de-east-1 see two zones (eusc-de-east-1a and eusc-de-east-1b);
   * Fn::Select fails on an index that Fn::GetAZs does not return.
   */
  availabilityZones: 2,
} as const;

/** Default monthly budget for the optional Budgets alert, in EUR (the only currency Budgets accepts in the EUSC). */
export const DEFAULT_BUDGET_AMOUNT_EUR = 100;
