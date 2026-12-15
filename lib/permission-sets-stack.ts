import * as cdk from 'aws-cdk-lib';
import * as identitystore from 'aws-cdk-lib/aws-identitystore';
import * as sso from 'aws-cdk-lib/aws-sso';
import { Construct } from 'constructs';

export interface PermissionSetsStackProps extends cdk.StackProps {
  /** Identity Center instance ARN: arn:aws-eusc:sso:::instance/ssoins-... */
  readonly instanceArn: string;
  /** Identity store of that instance (IdentityStoreId in `aws sso-admin list-instances`). */
  readonly identityStoreId: string;
  /** Every account in the Workloads OU, passed by deploy.sh and vend-account.sh. */
  readonly workloadAccountIds: string[];
}

/** One group, the permission set it gets, and the accounts it gets it on. */
export interface GroupAccess {
  readonly groupName: string;
  readonly permissionSetName: string;
  readonly description: string;
  /** AWS managed policy names, e.g. AdministratorAccess or ReadOnlyAccess. */
  readonly managedPolicyNames: string[];
  /** ISO 8601 duration, e.g. PT4H. */
  readonly sessionDuration: string;
  readonly accountIds: string[];
}

/**
 * The organization's own IAM Identity Center groups and permission sets, next
 * to the AWS* ones Control Tower manages. Leave those alone: a landing zone
 * update or reset can undo changes to them.
 *
 * Control Tower's AWSControlTowerAdmins group only gets
 * AWSOrganizationsFullAccess in the Workloads accounts, so the sample adds a
 * WorkloadAdmins group with administrator access there. Add your own with
 * another addGroupAccess call.
 *
 * Assignments target accounts, not OUs, so deploy.sh and vend-account.sh
 * redeploy this stack with the accounts that are in Workloads at that time.
 */
export class PermissionSetsStack extends cdk.Stack {
  private readonly instanceArn: string;
  private readonly identityStoreId: string;

  constructor(scope: Construct, id: string, props: PermissionSetsStackProps) {
    super(scope, id, props);
    this.instanceArn = props.instanceArn;
    this.identityStoreId = props.identityStoreId;

    this.addGroupAccess({
      groupName: 'WorkloadAdmins',
      permissionSetName: 'WorkloadAdministrator',
      description: 'Administrators of the accounts in the Workloads OU',
      managedPolicyNames: ['AdministratorAccess'],
      sessionDuration: 'PT4H',
      accountIds: props.workloadAccountIds,
    });

    // For example, read-only access for developers:
    // this.addGroupAccess({
    //   groupName: 'WorkloadReadOnly',
    //   permissionSetName: 'WorkloadReadOnly',
    //   description: 'Read-only access to the accounts in the Workloads OU',
    //   managedPolicyNames: ['ReadOnlyAccess'],
    //   sessionDuration: 'PT8H',
    //   accountIds: props.workloadAccountIds,
    // });
  }

  /** Creates the group and the permission set and assigns them to each account. */
  private addGroupAccess(access: GroupAccess): void {
    const scope = new Construct(this, access.permissionSetName);

    const group = new identitystore.CfnGroup(scope, 'Group', {
      identityStoreId: this.identityStoreId,
      displayName: access.groupName,
      description: access.description,
    });

    const permissionSet = new sso.CfnPermissionSet(scope, 'PermissionSet', {
      instanceArn: this.instanceArn,
      name: access.permissionSetName,
      description: access.description,
      sessionDuration: access.sessionDuration,
      managedPolicies: access.managedPolicyNames.map((name) => `arn:${cdk.Aws.PARTITION}:iam::aws:policy/${name}`),
    });

    for (const accountId of access.accountIds) {
      new sso.CfnAssignment(scope, `Assignment${accountId}`, {
        instanceArn: this.instanceArn,
        permissionSetArn: permissionSet.attrPermissionSetArn,
        principalType: 'GROUP',
        principalId: group.attrGroupId,
        targetType: 'AWS_ACCOUNT',
        targetId: accountId,
      });
    }
  }
}
