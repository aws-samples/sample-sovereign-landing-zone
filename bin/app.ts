#!/usr/bin/env node
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import { AccountBaselineStack } from '../lib/account-baseline-stack';
import { BudgetStack } from '../lib/budget-stack';
import { ControlTowerStack } from '../lib/control-tower-stack';
import { FlowLogArchiveStack } from '../lib/flow-log-archive-stack';
import { GuardrailsStack } from '../lib/guardrails-stack';
import { IdentityCenterKeyStack } from '../lib/identity-center-key-stack';
import { NetworkStack } from '../lib/network-stack';
import { OrganizationStack } from '../lib/organization-stack';
import { DEFAULT_BUDGET_AMOUNT_EUR, EUSC_REGION, STACK_NAMES } from '../lib/shared/config';
import { PermissionSetsStack } from '../lib/permission-sets-stack';

const app = new cdk.App();

// Everything except the network stack lives in the management account, in the
// single EUSC Region. The account comes from the AWS CLI profile.
const env: cdk.Environment = { region: EUSC_REGION };

// Context parameters. scripts/deploy.sh discovers and passes these; see the
// README for running the CDK CLI directly.
const context = (key: string): string | undefined => app.node.tryGetContext(key);
const existingRootId = context('existingRootId');
const existingOrganizationId = context('existingOrganizationId');
const identityCenterEnabledBaselineArn = context('identityCenterEnabledBaselineArn');
const logArchiveAccountId = context('logArchiveAccountId');
const auditAccountId = context('auditAccountId');
const networkAccountId = context('networkAccountId');
const managementAccountId = context('managementAccountId');
const organizationId = context('organizationId');
const sharedOuIds = (context('sharedOuIds') ?? '').split(',').filter((id) => id !== '');
const transitGatewayId = context('transitGatewayId');
const flowLogBucketArn = context('flowLogBucketArn');
const identityCenterInstanceArn = context('identityCenterInstanceArn');
const identityStoreId = context('identityStoreId');
const workloadAccountIds = (context('workloadAccountIds') ?? '').split(',').filter((id) => id !== '');
const budgetEmail = context('budgetEmail');
const budgetAmount = Number(context('budgetAmountEur') ?? DEFAULT_BUDGET_AMOUNT_EUR);

// 1. Organization and OUs. The core accounts are created by deploy.sh with the
//    Organizations API (see organization-stack.ts for why) and passed in below.
const organizationStack = new OrganizationStack(app, STACK_NAMES.organization, {
  env,
  description: 'EUSC landing zone: AWS Organizations and organizational units',
  existingRootId,
  existingOrganizationId,
});

// 2. Customer managed KMS key to select when enabling IAM Identity Center.
//    The key policy uses aws:ResourceOrgID, so the organization must exist.
const identityCenterKeyStack = new IdentityCenterKeyStack(app, STACK_NAMES.identityCenterKey, {
  env,
  description: 'EUSC landing zone: customer managed KMS key for IAM Identity Center',
});
identityCenterKeyStack.addStackDependency(organizationStack);

// 3. Control Tower landing zone (takes up to an hour on first deploy)
let controlTowerStack: ControlTowerStack | undefined;
if (logArchiveAccountId && auditAccountId) {
  controlTowerStack = new ControlTowerStack(app, STACK_NAMES.controlTower, {
    env,
    description: 'EUSC landing zone: Control Tower landing zone and its service roles',
    logArchiveAccountId,
    auditAccountId,
  });
  controlTowerStack.addStackDependency(organizationStack);
}

// 4. Guardrails: OU registration, controls and custom SCPs. Needs the Identity
//    Center baseline ARN that only exists after step 3, so deploy.sh passes it.
if (controlTowerStack && identityCenterEnabledBaselineArn) {
  const guardrailsStack = new GuardrailsStack(app, STACK_NAMES.guardrails, {
    env,
    description: 'EUSC landing zone: Control Tower baselines and controls, custom SCPs',
    organizationalUnitArns: organizationStack.organizationalUnitArns,
    organizationalUnitIds: organizationStack.organizationalUnitIds,
    identityCenterEnabledBaselineArn,
  });
  guardrailsStack.addStackDependency(controlTowerStack);
}

// 5. Flow log bucket, deployed into the LogArchive account.
if (logArchiveAccountId && organizationId) {
  new FlowLogArchiveStack(app, STACK_NAMES.flowLogArchive, {
    env: { account: logArchiveAccountId, region: EUSC_REGION },
    description: 'EUSC landing zone: central S3 bucket for the Workloads VPC flow logs',
    organizationId,
  });
}

// 6. Network hub, deployed into the Network account.
if (networkAccountId && managementAccountId && organizationId && sharedOuIds.length > 0) {
  new NetworkStack(app, STACK_NAMES.network, {
    env: { account: networkAccountId, region: EUSC_REGION },
    description: 'EUSC landing zone: Transit Gateway shared with the Infrastructure and Workloads OUs',
    organizationId,
    managementAccountId,
    sharedOrganizationalUnitIds: sharedOuIds,
  });
}

// 7. Account baseline, a service-managed StackSet into the governed OUs.
//    Needs the flow log bucket from step 5 and the Transit Gateway ID from
//    step 6, so deploy.sh passes both.
if (transitGatewayId && flowLogBucketArn) {
  new AccountBaselineStack(app, STACK_NAMES.accountBaseline, {
    env,
    description: 'EUSC landing zone: StackSet that gives every governed account a VPC attached to the Transit Gateway',
    organizationalUnitIds: { Workloads: organizationStack.organizationalUnitIds.Workloads },
    transitGatewayId,
    flowLogBucketArn,
  });
}

// 8. Administrator access to the Workloads accounts through Identity Center.
//    deploy.sh and vend-account.sh pass the accounts currently in Workloads.
if (identityCenterInstanceArn && identityStoreId) {
  new PermissionSetsStack(app, STACK_NAMES.permissionSets, {
    env,
    description: 'EUSC landing zone: Identity Center group and permission set for the Workloads accounts',
    instanceArn: identityCenterInstanceArn,
    identityStoreId,
    workloadAccountIds,
  });
}

// 9. Optional budget alert
if (budgetEmail) {
  new BudgetStack(app, STACK_NAMES.budget, {
    env,
    description: 'EUSC landing zone: monthly cost budget with email alerts',
    notificationEmail: budgetEmail,
    monthlyAmountEur: budgetAmount,
  });
}

app.synth();
