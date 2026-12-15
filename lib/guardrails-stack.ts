import * as cdk from 'aws-cdk-lib';
import * as controltower from 'aws-cdk-lib/aws-controltower';
import * as organizations from 'aws-cdk-lib/aws-organizations';
import { Construct } from 'constructs';
import * as fs from 'fs';
import * as path from 'path';
import {
  CONTROL_TOWER_BASELINE_ID,
  CONTROL_TOWER_BASELINE_VERSION,
  ENABLED_CONTROLS,
  GOVERNED_UNITS,
  ORGANIZATIONAL_UNITS,
  OrganizationalUnitName,
} from './shared/config';

export interface GuardrailsStackProps extends cdk.StackProps {
  /** ARNs of the OUs Control Tower governs, keyed by OU name. */
  readonly organizationalUnitArns: Record<OrganizationalUnitName, string>;
  /** IDs of all OUs, keyed by OU name; SCPs attach by ID. */
  readonly organizationalUnitIds: Record<OrganizationalUnitName, string>;
  /**
   * ARN of the IdentityCenterBaseline the landing zone enabled
   * (arn:...:controltower:...:enabledbaseline/...). The OU baseline needs it
   * so Control Tower can set up Identity Center access for member accounts.
   * scripts/deploy.sh reads it with `list-enabled-baselines`.
   */
  readonly identityCenterEnabledBaselineArn: string;
}

/**
 * Custom SCP documents in policies/scp/, attached to the sample's OUs. Only
 * policies Control Tower has no control for live here. They are not attached
 * to the root, so accounts outside the sample's OUs are not affected.
 */
const SERVICE_CONTROL_POLICIES: { name: string; file: string; description: string; targets: readonly OrganizationalUnitName[] }[] = [
  {
    name: 'DenyLeaveOrganization',
    file: 'deny-leave-organization.json',
    description: 'Member accounts cannot leave the organization.',
    targets: ORGANIZATIONAL_UNITS,
  },
  {
    name: 'RestrictRegions',
    file: 'restrict-regions.json',
    description: 'Denies requests to any Region other than eusc-de-east-1.',
    targets: ORGANIZATIONAL_UNITS,
  },
  {
    // Landing zone 4.0 does not register the Security OU, so the Control
    // Tower root-user controls cannot be enabled on it. This SCP has the same
    // effect as AWS-GR_RESTRICT_ROOT_USER (and therefore also blocks root
    // access keys) for the LogArchive and Audit accounts.
    name: 'DenyRootUser',
    file: 'deny-root-user.json',
    description: 'The root user of the LogArchive and Audit accounts cannot make any API call.',
    targets: ['Security'],
  },
];

/**
 * Guardrails: Control Tower governance for the OUs plus our own SCPs.
 *
 * - Registers each governed OU with the AWSControlTowerBaseline. That brings
 *   the mandatory controls (no tampering with the Control Tower CloudTrail and
 *   Config setup), Config recording in every member account, and Identity
 *   Center access through the Control Tower groups.
 * - Enables the root-user controls on each governed OU.
 * - Attaches the two custom SCPs to the Security, Infrastructure and Workloads
 *   OUs. Control Tower has no control for leaving the organization, and its
 *   landing zone Region deny setting can only be changed in the console, so
 *   the Region restriction stays an SCP. RestrictRegions has no effect while
 *   the EUSC has one Region; it is there for when a second one is added.
 * - Attaches a DenyRootUser SCP to the Security OU, which landing zone 4.0
 *   does not register, so its root user is restricted like the governed OUs.
 *
 * The SERVICE_CONTROL_POLICY policy type has to be enabled on the root before
 * this stack is deployed. CloudFormation cannot do that, so scripts/deploy.sh
 * runs `aws organizations enable-policy-type` first.
 *
 * Policy documents use `arn:*:` instead of a hard-coded partition so the same
 * JSON works in `aws` and `aws-eusc`.
 */
export class GuardrailsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: GuardrailsStackProps) {
    super(scope, id, props);

    const policyDir = path.join(__dirname, '..', '..', 'policies', 'scp');
    for (const scp of SERVICE_CONTROL_POLICIES) {
      const content = JSON.parse(fs.readFileSync(path.join(policyDir, scp.file), 'utf8'));
      new organizations.CfnPolicy(this, `${scp.name}Policy`, {
        name: scp.name,
        type: 'SERVICE_CONTROL_POLICY',
        description: scp.description,
        content,
        targetIds: scp.targets.map((ouName) => props.organizationalUnitIds[ouName]),
      });
    }

    const baselineIdentifier = `arn:${cdk.Aws.PARTITION}:controltower:${cdk.Aws.REGION}::baseline/${CONTROL_TOWER_BASELINE_ID}`;

    // Control Tower runs one operation per OU at a time, so every resource
    // depends on the previous one. Slower, but it never hits a conflict.
    let previous: cdk.CfnResource | undefined;
    for (const ouName of GOVERNED_UNITS) {
      const targetIdentifier = props.organizationalUnitArns[ouName];

      const baseline = new controltower.CfnEnabledBaseline(this, `${ouName}Baseline`, {
        baselineIdentifier,
        baselineVersion: CONTROL_TOWER_BASELINE_VERSION,
        targetIdentifier,
        parameters: [{ key: 'IdentityCenterEnabledBaselineArn', value: props.identityCenterEnabledBaselineArn }],
      });
      if (previous) baseline.addResourceDependency(previous);
      previous = baseline;

      for (const controlName of ENABLED_CONTROLS) {
        const control = new controltower.CfnEnabledControl(this, `${ouName}${controlName.replace(/[^A-Za-z0-9]/g, '')}`, {
          controlIdentifier: `arn:${cdk.Aws.PARTITION}:controltower:${cdk.Aws.REGION}::control/${controlName}`,
          targetIdentifier,
        });
        control.addResourceDependency(previous);
        previous = control;
      }
    }
  }
}
