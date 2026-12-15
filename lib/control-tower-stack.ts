import * as cdk from 'aws-cdk-lib';
import * as controltower from 'aws-cdk-lib/aws-controltower';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { ACCESS_LOG_RETENTION_DAYS, EUSC_REGION, LANDING_ZONE_VERSION, LOG_RETENTION_DAYS } from './shared/config';

export interface ControlTowerStackProps extends cdk.StackProps {
  /** Account ID of the log archive account (Security OU). */
  readonly logArchiveAccountId: string;
  /** Account ID of the audit account (Security OU). */
  readonly auditAccountId: string;
}

/**
 * The Control Tower landing zone: service roles plus AWS::ControlTower::LandingZone.
 *
 * Control Tower brings the pieces a landing zone needs beyond OUs and SCPs:
 * an organization-wide CloudTrail trail and AWS Config recording delivered to
 * the log archive account, security notifications in the audit account, IAM
 * Identity Center access management, and a library of controls.
 *
 * Creating the landing zone takes up to an hour. CloudFormation waits for the
 * landing zone operation to finish.
 *
 * EUSC notes:
 * - Account Factory, AFT, CfCT, RCP and declarative controls, and the Backup
 *   integration are not available. The manifest disables Backup.
 * - The legacy SetupLandingZone and guardrail APIs are not available. This
 *   stack only uses the landing zone, baseline and control APIs, which are.
 * - Governed Regions: only eusc-de-east-1 exists.
 */
export class ControlTowerStack extends cdk.Stack {
  public readonly landingZoneArn: string;

  constructor(scope: Construct, id: string, props: ControlTowerStackProps) {
    super(scope, id, props);

    // Service roles Control Tower requires before CreateLandingZone. Names and
    // the /service-role/ path are fixed by the service. The Control Tower
    // documentation gives the extra permissions as inline policies; they are
    // customer managed policies here, with the same names and statements, so
    // no role carries an inline policy.
    const adminPolicy = new iam.ManagedPolicy(this, 'AdminPolicy', {
      managedPolicyName: 'AWSControlTowerAdminPolicy',
      path: '/service-role/',
      statements: [new iam.PolicyStatement({ actions: ['ec2:DescribeAvailabilityZones'], resources: ['*'] })],
    });
    const adminRole = new iam.Role(this, 'AdminRole', {
      roleName: 'AWSControlTowerAdmin',
      path: '/service-role/',
      assumedBy: new iam.ServicePrincipal('controltower.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSControlTowerServiceRolePolicy'),
        adminPolicy,
      ],
    });

    const cloudTrailRole = new iam.Role(this, 'CloudTrailRole', {
      roleName: 'AWSControlTowerCloudTrailRole',
      path: '/service-role/',
      assumedBy: new iam.ServicePrincipal('cloudtrail.amazonaws.com'),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSControlTowerCloudTrailRolePolicy')],
    });

    const stackSetPolicy = new iam.ManagedPolicy(this, 'StackSetPolicy', {
      managedPolicyName: 'AWSControlTowerStackSetRolePolicy',
      path: '/service-role/',
      statements: [
        new iam.PolicyStatement({
          actions: ['sts:AssumeRole'],
          resources: [`arn:${cdk.Aws.PARTITION}:iam::*:role/AWSControlTowerExecution`],
        }),
      ],
    });
    const stackSetRole = new iam.Role(this, 'StackSetRole', {
      roleName: 'AWSControlTowerStackSetRole',
      path: '/service-role/',
      assumedBy: new iam.ServicePrincipal('cloudformation.amazonaws.com'),
      managedPolicies: [stackSetPolicy],
    });

    // cdk_nag findings on these roles are what Control Tower requires. Each
    // one is acknowledged for that single finding only, with CDK's own
    // Validations API, so the sample needs no cdk-nag dependency.
    const rolesDoc = 'https://docs.aws.amazon.com/controltower/latest/userguide/access-control-managing-permissions.html';
    suppressNag(adminRole, 'AwsSolutions-IAM4',
      ['Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSControlTowerServiceRolePolicy'],
      `Control Tower requires this AWS managed policy on the AWSControlTowerAdmin role: ${rolesDoc}`);
    suppressNag(cloudTrailRole, 'AwsSolutions-IAM4',
      ['Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSControlTowerCloudTrailRolePolicy'],
      `Control Tower requires this AWS managed policy on the AWSControlTowerCloudTrailRole role: ${rolesDoc}`);
    suppressNag(adminPolicy, 'AwsSolutions-IAM5', ['Resource::*'],
      `ec2:DescribeAvailabilityZones does not support resource-level permissions; this is the statement Control Tower documents: ${rolesDoc}`);
    suppressNag(stackSetPolicy, 'AwsSolutions-IAM5',
      ['Resource::arn:<AWS::Partition>:iam::*:role/AWSControlTowerExecution'],
      `Control Tower StackSets assume this role in every enrolled account, so the account cannot be fixed in advance: ${rolesDoc}`);

    const landingZone = new controltower.CfnLandingZone(this, 'LandingZone', {
      version: LANDING_ZONE_VERSION,
      manifest: {
        governedRegions: [EUSC_REGION],
        // IAM Identity Center managed by Control Tower: it creates the
        // permission sets and groups and assigns them to enrolled accounts.
        accessManagement: { enabled: true },
        // The Control Tower Backup integration is not available in the EUSC.
        backup: { enabled: false },
        centralizedLogging: {
          enabled: true,
          accountId: props.logArchiveAccountId,
          configurations: {
            loggingBucket: { retentionDays: LOG_RETENTION_DAYS },
            accessLoggingBucket: { retentionDays: ACCESS_LOG_RETENTION_DAYS },
          },
        },
        config: {
          enabled: true,
          accountId: props.auditAccountId,
          configurations: {
            loggingBucket: { retentionDays: LOG_RETENTION_DAYS },
            accessLoggingBucket: { retentionDays: ACCESS_LOG_RETENTION_DAYS },
          },
        },
        securityRoles: { enabled: true, accountId: props.auditAccountId },
      },
    });
    landingZone.node.addDependency(adminRole, cloudTrailRole, stackSetRole);
    this.landingZoneArn = landingZone.attrArn;

    new cdk.CfnOutput(this, 'LandingZoneArn', {
      value: landingZone.attrArn,
      description: 'ARN of the Control Tower landing zone',
    });
  }
}

/**
 * Acknowledges cdk_nag findings on a construct. cdk-nag 3 reports each finding
 * as `RuleId[finding]`, so only the listed findings are acknowledged; any
 * other finding of the same rule still fails the scan.
 */
function suppressNag(construct: Construct, ruleId: string, findings: string[], reason: string): void {
  for (const finding of findings) {
    cdk.Validations.of(construct).acknowledge({ id: `${ruleId}[${finding}]`, reason });
  }
}
