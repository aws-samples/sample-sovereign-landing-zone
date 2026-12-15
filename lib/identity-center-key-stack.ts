import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import { Construct } from 'constructs';
import { IDENTITY_CENTER_KEY_ALIAS, IDENTITY_CENTER_KEY_BREAK_GLASS_ROLE } from './shared/config';

/**
 * Customer managed KMS key for IAM Identity Center.
 *
 * Identity Center encrypts user and group data with an AWS owned key unless
 * you choose a customer managed key when you enable the organization instance.
 * Enabling the instance is a console step (see deploy.sh), so this stack only
 * creates the key; you select it in the encryption settings while enabling.
 * You can also switch an existing instance to this key later.
 *
 * The key policy is the baseline policy from the Identity Center user guide,
 * which covers Control Tower managing the instance it enabled:
 * https://docs.aws.amazon.com/singlesignon/latest/userguide/baseline-KMS-key-policy.html
 * The sample has no delegated administrator, so only the management account
 * gets key administration.
 *
 * On top of the baseline policy, one deny statement protects the key:
 * disabling it or scheduling its deletion makes Identity Center data
 * unreadable, so only the break-glass role this stack creates may do either.
 * RemovalPolicy.RETAIN covers stack deletion; the deny covers the console and
 * API. The role trusts the management account, so an administrator has to
 * assume it on purpose, and CloudTrail records that AssumeRole call.
 *
 * EUSC notes:
 * - Service endpoints in the EUSC end in amazonaws.eu, but kms:ViaService
 *   still reports amazonaws.com (sso.eusc-de-east-1.amazonaws.com,
 *   identitystore.eusc-de-east-1.amazonaws.com), so the conditions are the
 *   same as in the user guide. A condition on amazonaws.eu never matches.
 * - The key is single-Region: the EUSC has one Region.
 */
export class IdentityCenterKeyStack extends cdk.Stack {
  public readonly keyArn: string;

  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // IAM policy variables, resolved by KMS at request time. They let the
    // policy refer to this account and organization without hardcoding IDs.
    const resourceAccount = '${aws:ResourceAccount}';
    const resourceOrgId = '${aws:ResourceOrgID}';
    const identityCenterServices = [
      new iam.ServicePrincipal('identitystore.amazonaws.com'),
      new iam.ServicePrincipal('sso.amazonaws.com'),
    ];
    const viaIdentityCenter = ['sso.*.amazonaws.com', 'identitystore.*.amazonaws.com'];
    const encryptionContextKeys = ['aws:sso:instance-arn', 'aws:identitystore:identitystore-arn'];

    const policy = new iam.PolicyDocument({
      statements: [
        new iam.PolicyStatement({
          sid: 'AllowIdentityCenterAdminAccounts',
          principals: [new iam.AccountRootPrincipal()],
          actions: ['kms:*'],
          resources: ['*'],
        }),
        new iam.PolicyStatement({
          sid: 'AllowIdentityCenterAndIdentityStoreToDescribeKey',
          principals: identityCenterServices,
          actions: ['kms:DescribeKey'],
          resources: ['*'],
          conditions: { StringEquals: { 'aws:SourceAccount': resourceAccount } },
        }),
        new iam.PolicyStatement({
          sid: 'AllowIdentityCenterAndIdentityStoreToUseKey',
          principals: identityCenterServices,
          actions: ['kms:Decrypt', 'kms:ReEncryptTo', 'kms:ReEncryptFrom', 'kms:GenerateDataKeyWithoutPlaintext'],
          resources: ['*'],
          conditions: {
            StringEquals: { 'aws:SourceAccount': resourceAccount },
            'ForAnyValue:StringEquals': { 'kms:EncryptionContextKeys': encryptionContextKeys },
          },
        }),
        new iam.PolicyStatement({
          sid: 'AllowOrgPrincipalsViaIdentityCenterAndIdentityStore',
          principals: [new iam.AnyPrincipal()],
          actions: ['kms:Decrypt'],
          resources: ['*'],
          conditions: {
            StringEquals: { 'aws:PrincipalOrgID': resourceOrgId },
            StringLike: { 'kms:ViaService': viaIdentityCenter },
            'ForAnyValue:StringEquals': { 'kms:EncryptionContextKeys': encryptionContextKeys },
          },
        }),
        new iam.PolicyStatement({
          sid: 'AllowManagedApps',
          principals: [new iam.AnyPrincipal()],
          actions: ['kms:Decrypt'],
          resources: ['*'],
          conditions: {
            Bool: { 'aws:PrincipalIsAWSService': 'true' },
            StringEquals: { 'aws:SourceOrgID': resourceOrgId },
            StringLike: { 'kms:ViaService': viaIdentityCenter },
            'ForAnyValue:StringEquals': { 'kms:EncryptionContextKeys': encryptionContextKeys },
          },
        }),
        // Not part of the baseline policy. Applies to every principal,
        // including the account's root user, except the break-glass role.
        new iam.PolicyStatement({
          sid: 'DenyDisableAndDeletionExceptBreakGlass',
          effect: iam.Effect.DENY,
          principals: [new iam.AnyPrincipal()],
          actions: ['kms:DisableKey', 'kms:ScheduleKeyDeletion'],
          resources: ['*'],
          conditions: {
            ArnNotEquals: {
              'aws:PrincipalArn': `arn:${cdk.Aws.PARTITION}:iam::${cdk.Aws.ACCOUNT_ID}:role/${IDENTITY_CENTER_KEY_BREAK_GLASS_ROLE}`,
            },
          },
        }),
      ],
    });

    const key = new kms.Key(this, 'IdentityCenterKey', {
      description: 'Encrypts IAM Identity Center identity data for the EUSC landing zone',
      alias: IDENTITY_CENTER_KEY_ALIAS,
      enableKeyRotation: true,
      policy,
      // Deleting the key makes Identity Center data unreadable. Keep it when
      // the stack is deleted; the README covers scheduling key deletion.
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    this.keyArn = key.keyArn;

    // The only principal the key policy lets disable or delete the key. The
    // key policy names it by ARN, not by reference, so there is no circular
    // dependency between the two. No MFA condition: Identity Center role
    // sessions do not carry aws:MultiFactorAuthPresent, so the role could not
    // be used from the access portal. Require MFA in Identity Center instead.
    const breakGlassPolicy = new iam.ManagedPolicy(this, 'BreakGlassPolicy', {
      description: 'Disable the Identity Center key or schedule its deletion',
      statements: [
        new iam.PolicyStatement({
          actions: ['kms:DescribeKey', 'kms:DisableKey', 'kms:ScheduleKeyDeletion'],
          resources: [key.keyArn],
        }),
      ],
    });
    const breakGlassRole = new iam.Role(this, 'BreakGlassRole', {
      roleName: IDENTITY_CENTER_KEY_BREAK_GLASS_ROLE,
      description: 'Break-glass role: the only principal that may disable or delete the Identity Center key',
      assumedBy: new iam.AccountRootPrincipal(),
      managedPolicies: [breakGlassPolicy],
    });

    new cdk.CfnOutput(this, 'IdentityCenterKeyArn', {
      value: key.keyArn,
      description: 'Customer managed KMS key to select when enabling IAM Identity Center',
    });
    new cdk.CfnOutput(this, 'BreakGlassRoleArn', {
      value: breakGlassRole.roleArn,
      description: 'Role to assume to disable the Identity Center key or schedule its deletion',
    });
  }
}
