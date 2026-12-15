#!/bin/bash

# Deploys the EUSC landing zone into the management account. After checking
# credentials (step 1), building (2) and bootstrapping CDK (3), it runs:
#   4. Organization and OUs               (CDK)
#   5. KMS key for IAM Identity Center    (CDK, selected when you enable Identity Center)
#   6. Core accounts                      (AWS CLI; CloudFormation times out on EUSC account creation)
#   7. Enable SCP policy type             (AWS CLI, CloudFormation cannot do this)
#   8. Control Tower landing zone         (CDK, up to an hour on first run)
#   9. Guardrails                         (CDK: OU registration, controls, custom SCPs)
#  10. Flow log bucket in LogArchive      (CDK: central S3 bucket for the Workloads VPC flow logs)
#  11. Network hub in the Network account (CDK: Transit Gateway shared via RAM)
#  12. Account baseline                   (CDK: StackSet giving every Workloads account a VPC on the hub, with a flow log)
#  13. Permission sets                    (CDK: Identity Center groups + permission sets, e.g. WorkloadAdmins)
#  14. Budget alert                       (CDK, optional, when --budget-email is given)
#
# Idempotent: re-run it after fixing anything and it continues where it left off.
#
# Refuses to run in an account that is already in an organization this sample
# did not create. By default CDK asks for confirmation before any change that
# broadens IAM permissions; --yes skips that for unattended runs.

set -euo pipefail

cd "$(dirname "$0")/.."

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

REGION="eusc-de-east-1"
PARTITION="aws-eusc"
PROFILE="${AWS_PROFILE:-default}"
LOG_ARCHIVE_EMAIL=""
AUDIT_EMAIL=""
NETWORK_EMAIL=""
BUDGET_EMAIL=""
BUDGET_AMOUNT=""
# Passed to cdk deploy --require-approval. --yes switches it to "never".
REQUIRE_APPROVAL="broadening"
EXECUTION_ROLE="AWSControlTowerExecution"
IDENTITY_CENTER_BASELINE_ID="LN25R72TTG6IGPTQ"

usage() {
  echo "Usage: $0 --log-archive-email <address> --audit-email <address> --network-email <address>"
  echo "          [--profile <name>] [--budget-email <address>] [--budget-amount <eur>] [--yes]"
  echo ""
  echo "Required (root user emails for the three core accounts, each unique across AWS):"
  echo "  --log-archive-email <address>  LogArchive account (Security OU)"
  echo "  --audit-email <address>        Audit account (Security OU)"
  echo "  --network-email <address>      Network account (Infrastructure OU)"
  echo ""
  echo "Options:"
  echo "  --profile <name>          AWS CLI profile for the EUSC management account (default: \$AWS_PROFILE or 'default')"
  echo "  --budget-email <address>  Also deploy a monthly cost budget that emails this address"
  echo "  --budget-amount <eur>     Monthly budget limit in EUR (default: 100)"
  echo "  --yes                     Deploy without asking to confirm IAM and security group changes."
  echo "                            For unattended runs of a version you have reviewed; see the README."
  echo "  --help                    Show this help message"
}

while [[ $# -gt 0 ]]; do
  case $1 in
    --profile) PROFILE="$2"; shift 2 ;;
    --log-archive-email) LOG_ARCHIVE_EMAIL="$2"; shift 2 ;;
    --audit-email) AUDIT_EMAIL="$2"; shift 2 ;;
    --network-email) NETWORK_EMAIL="$2"; shift 2 ;;
    --budget-email) BUDGET_EMAIL="$2"; shift 2 ;;
    --budget-amount) BUDGET_AMOUNT="$2"; shift 2 ;;
    --yes) REQUIRE_APPROVAL="never"; shift ;;
    --help) usage; exit 0 ;;
    *) echo -e "${RED}Unknown argument: $1${NC}"; usage; exit 1 ;;
  esac
done

if [[ -z "$LOG_ARCHIVE_EMAIL" || -z "$AUDIT_EMAIL" || -z "$NETWORK_EMAIL" ]]; then
  echo -e "${RED}Error: --log-archive-email, --audit-email and --network-email are required${NC}"
  usage
  exit 1
fi

# The emails end up in JMESPath queries and CLI calls, so accept plain
# addresses only (no quotes, backslashes or spaces).
EMAIL_PATTERN='^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$'
for email in "$LOG_ARCHIVE_EMAIL" "$AUDIT_EMAIL" "$NETWORK_EMAIL" ${BUDGET_EMAIL:+"$BUDGET_EMAIL"}; do
  if [[ ! "$email" =~ $EMAIL_PATTERN ]]; then
    echo -e "${RED}Error: '${email}' is not a plain email address${NC}"
    exit 1
  fi
done

export AWS_PROFILE="$PROFILE"
export AWS_DEFAULT_REGION="$REGION"
export AWS_REGION="$REGION"

# CDK context flags collected along the way
CDK_CONTEXT=()

cdk_deploy() {
  npx cdk deploy "$1" --require-approval "$REQUIRE_APPROVAL" ${CDK_CONTEXT[@]+"${CDK_CONTEXT[@]}"}
}

# ensure_account <name> <email> <ou-id>: create the account if no account with
# that email exists, wait until it is ready, move it into the OU. Prints the
# account ID. Account creation is asynchronous and can take several minutes in
# the EUSC, which is why this is not an AWS::Organizations::Account resource.
ensure_account() {
  local name="$1" email="$2" ou_id="$3" account_id request_id state reason parent
  account_id=$(aws organizations list-accounts --query "Accounts[?Email=='${email}'].Id | [0]" --output text)
  if [[ -z "$account_id" || "$account_id" == "None" ]]; then
    request_id=$(aws organizations create-account --account-name "$name" --email "$email" \
      --role-name "$EXECUTION_ROLE" --iam-user-access-to-billing DENY \
      --query 'CreateAccountStatus.Id' --output text)
    echo -e "  ${name}: request ${request_id} submitted, waiting..." >&2
    while true; do
      state=$(aws organizations describe-create-account-status --create-account-request-id "$request_id" \
        --query 'CreateAccountStatus.State' --output text)
      case $state in
        SUCCEEDED) break ;;
        FAILED)
          reason=$(aws organizations describe-create-account-status --create-account-request-id "$request_id" \
            --query 'CreateAccountStatus.FailureReason' --output text)
          echo -e "${RED}Error: creating account ${name} failed: ${reason}${NC}" >&2
          exit 1
          ;;
        *) sleep 15 ;;
      esac
    done
    account_id=$(aws organizations describe-create-account-status --create-account-request-id "$request_id" \
      --query 'CreateAccountStatus.AccountId' --output text)
    echo -e "  ${name}: created ${account_id}" >&2
  else
    echo -e "  ${name}: reusing existing account ${account_id} (${email})" >&2
  fi
  parent=$(aws organizations list-parents --child-id "$account_id" --query 'Parents[0].Id' --output text)
  if [[ "$parent" != "$ou_id" ]]; then
    aws organizations move-account --account-id "$account_id" --source-parent-id "$parent" --destination-parent-id "$ou_id"
  fi
  echo "$account_id"
}

stack_output() {
  aws cloudformation describe-stacks --stack-name "$1" \
    --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue | [0]" --output text
}

echo -e "${BLUE}╔════════════════════════════════════════════════════════════╗${NC}"
echo -e "${BLUE}║   EUSC Landing Zone - Deploy                               ║${NC}"
echo -e "${BLUE}╚════════════════════════════════════════════════════════════╝${NC}\n"

# Step 1: Verify we are talking to the EUSC
echo -e "${YELLOW}Step 1: Checking credentials...${NC}"
CALLER_ARN=$(aws sts get-caller-identity --query Arn --output text)
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
if [[ "$CALLER_ARN" != arn:${PARTITION}:* ]]; then
  echo -e "${RED}Error: profile '$PROFILE' is not in the ${PARTITION} partition (caller: $CALLER_ARN)${NC}"
  echo -e "Configure a profile for an AWS European Sovereign Cloud account with region ${REGION}."
  exit 1
fi
# The sample changes the whole organization it runs in (trusted access for
# RAM and StackSets, a Control Tower landing zone, the Identity Center
# instance, SCPs), so it only runs in an organization it created itself. An
# account that is in an organization while the Organization stack does not
# exist yet is someone else's organization: stop before changing anything.
ORG_STACK_EXISTS=false
if aws cloudformation describe-stacks --stack-name SovereignLandingZone-Organization > /dev/null 2>&1; then
  ORG_STACK_EXISTS=true
fi
CURRENT_ORG_ID=$(aws organizations describe-organization --query 'Organization.Id' --output text 2>/dev/null || true)
if [[ "$ORG_STACK_EXISTS" == "false" && -n "$CURRENT_ORG_ID" && "$CURRENT_ORG_ID" != "None" ]]; then
  echo -e "${RED}Error: account ${ACCOUNT_ID} is already in organization ${CURRENT_ORG_ID}, which this sample did not create.${NC}"
  echo -e "The sample changes the organization it runs in: it enables trusted access for RAM and"
  echo -e "StackSets, creates a Control Tower landing zone, adopts the Identity Center instance and"
  echo -e "attaches SCPs. Run it in a fresh management account that is not in an organization."
  exit 1
fi
echo -e "${GREEN}✓ Management account: $ACCOUNT_ID ($CALLER_ARN)${NC}\n"

# Step 2: Build
echo -e "${YELLOW}Step 2: Installing dependencies and compiling...${NC}"
if [ ! -d node_modules ]; then
  npm ci
fi
npm run build
echo -e "${GREEN}✓ CDK app compiled${NC}\n"

# Step 3: Bootstrap
echo -e "${YELLOW}Step 3: Bootstrapping CDK in ${ACCOUNT_ID}/${REGION}...${NC}"
npx cdk bootstrap "aws://${ACCOUNT_ID}/${REGION}"
echo -e "${GREEN}✓ CDK bootstrapped${NC}\n"

# Step 4: Organization and OUs
echo -e "${YELLOW}Step 4: Deploying organization and OUs...${NC}"
# A re-run. If the stack was first deployed into an existing organization (older
# versions of this script allowed that), it has no Organization resource; keep
# updating it that way. Otherwise the stack owns the organization: passing
# existingRootId would remove the resource and the exports other stacks import.
if [[ "$ORG_STACK_EXISTS" == "true" ]] && ! aws cloudformation describe-stack-resource \
    --stack-name SovereignLandingZone-Organization \
    --logical-resource-id Organization > /dev/null 2>&1; then
  EXISTING_ROOT_ID=$(aws organizations list-roots --query 'Roots[0].Id' --output text)
  CDK_CONTEXT+=(-c "existingRootId=${EXISTING_ROOT_ID}" -c "existingOrganizationId=${CURRENT_ORG_ID}")
fi
cdk_deploy SovereignLandingZone-Organization
ROOT_ID=$(aws organizations list-roots --query 'Roots[0].Id' --output text)
ORG_ID=$(aws organizations describe-organization --query 'Organization.Id' --output text)
SECURITY_OU_ID=$(stack_output SovereignLandingZone-Organization SecurityOuId)
INFRASTRUCTURE_OU_ID=$(stack_output SovereignLandingZone-Organization InfrastructureOuId)
WORKLOADS_OU_ID=$(stack_output SovereignLandingZone-Organization WorkloadsOuId)
echo -e "${GREEN}✓ Organization ${ORG_ID} ready (root ${ROOT_ID})${NC}\n"

# Step 5: Customer managed KMS key for IAM Identity Center. Deployed before
# the console step in Step 8 so you can select it when enabling Identity Center.
echo -e "${YELLOW}Step 5: Deploying the KMS key for IAM Identity Center...${NC}"
cdk_deploy SovereignLandingZone-IdentityCenterKey
IDC_KEY_ARN=$(stack_output SovereignLandingZone-IdentityCenterKey IdentityCenterKeyArn)
echo -e "${GREEN}✓ Identity Center key ${IDC_KEY_ARN}${NC}\n"

# Step 6: Core accounts
echo -e "${YELLOW}Step 6: Creating the LogArchive, Audit and Network accounts...${NC}"
LOG_ARCHIVE_ACCOUNT_ID=$(ensure_account LogArchive "$LOG_ARCHIVE_EMAIL" "$SECURITY_OU_ID")
AUDIT_ACCOUNT_ID=$(ensure_account Audit "$AUDIT_EMAIL" "$SECURITY_OU_ID")
NETWORK_ACCOUNT_ID=$(ensure_account Network "$NETWORK_EMAIL" "$INFRASTRUCTURE_OU_ID")
CDK_CONTEXT+=(-c "logArchiveAccountId=${LOG_ARCHIVE_ACCOUNT_ID}" -c "auditAccountId=${AUDIT_ACCOUNT_ID}")
echo -e "${GREEN}✓ LogArchive ${LOG_ARCHIVE_ACCOUNT_ID}, Audit ${AUDIT_ACCOUNT_ID}, Network ${NETWORK_ACCOUNT_ID}${NC}\n"

# Step 7: Enable service control policies on the root
echo -e "${YELLOW}Step 7: Enabling the SERVICE_CONTROL_POLICY policy type on the root...${NC}"
SCP_STATUS=$(aws organizations list-roots \
  --query "Roots[0].PolicyTypes[?Type=='SERVICE_CONTROL_POLICY'].Status | [0]" --output text)
if [[ "$SCP_STATUS" == "ENABLED" ]]; then
  echo -e "  Already enabled"
else
  aws organizations enable-policy-type --root-id "$ROOT_ID" --policy-type SERVICE_CONTROL_POLICY > /dev/null
fi
echo -e "${GREEN}✓ SCPs enabled${NC}\n"

# Step 8: Control Tower landing zone
echo -e "${YELLOW}Step 8: Deploying the Control Tower landing zone...${NC}"
INSTANCE_ARN=$(aws sso-admin list-instances --query 'Instances[0].InstanceArn' --output text 2>/dev/null || true)
if [[ -z "$INSTANCE_ARN" || "$INSTANCE_ARN" == "None" ]]; then
  echo -e "${RED}IAM Identity Center is not enabled yet.${NC}"
  echo -e "Control Tower manages Identity Center for this landing zone, but the organization"
  echo -e "instance can only be enabled in the console:"
  echo -e "  1. Sign in to the management account and open IAM Identity Center in ${REGION}"
  echo -e "  2. On the Enable page, keep the default Identity Center directory. Expand"
  echo -e "     ${BLUE}Encryption at rest${NC}, choose ${BLUE}Manage Encryption${NC}, then ${BLUE}Customer managed key${NC},"
  echo -e "     select or enter this key and choose ${BLUE}Save${NC}:"
  echo -e "       ${BLUE}${IDC_KEY_ARN}${NC}"
  echo -e "  3. Choose ${BLUE}Enable${NC}"
  echo -e "  4. Re-run ${BLUE}$0${NC} with the same arguments; it will continue from here"
  exit 1
fi
echo -e "  Creating a landing zone takes up to an hour. CloudFormation waits for it."
cdk_deploy SovereignLandingZone-ControlTower
echo -e "${GREEN}✓ Landing zone ready${NC}\n"

# Step 9: Guardrails (OU registration, controls, custom SCPs)
echo -e "${YELLOW}Step 9: Registering OUs with Control Tower and attaching SCPs...${NC}"
IDC_BASELINE_ARN=$(aws controltower list-enabled-baselines \
  --filter "baselineIdentifiers=arn:${PARTITION}:controltower:${REGION}::baseline/${IDENTITY_CENTER_BASELINE_ID}" \
  --query 'enabledBaselines[0].arn' --output text)
if [[ -z "$IDC_BASELINE_ARN" || "$IDC_BASELINE_ARN" == "None" ]]; then
  echo -e "${RED}Error: the landing zone has no IdentityCenterBaseline. Check the Control Tower console.${NC}"
  exit 1
fi
CDK_CONTEXT+=(-c "identityCenterEnabledBaselineArn=${IDC_BASELINE_ARN}")
cdk_deploy SovereignLandingZone-Guardrails
echo -e "${GREEN}✓ Infrastructure and Workloads OUs governed, SCPs attached to the Security, Infrastructure and Workloads OUs${NC}\n"

# in_account <account-id> <command...>: run a command in a member account with
# the execution role the account was created with. Used once per account for
# the CDK bootstrap and to read stack outputs; the bootstrap trusts the
# management account, so cdk deploy then works with the normal profile.
# AWS_PROFILE has to be unset, not empty: the AWS CLI treats an empty
# AWS_PROFILE as a profile name.
in_account() {
  local account_id="$1" creds key secret token
  shift
  creds=$(aws sts assume-role \
    --role-arn "arn:${PARTITION}:iam::${account_id}:role/${EXECUTION_ROLE}" \
    --role-session-name landing-zone-bootstrap \
    --query 'Credentials.[AccessKeyId,SecretAccessKey,SessionToken]' --output text)
  read -r key secret token <<< "$creds"
  env -u AWS_PROFILE AWS_ACCESS_KEY_ID="$key" AWS_SECRET_ACCESS_KEY="$secret" AWS_SESSION_TOKEN="$token" "$@"
}

# bootstrap_member <account-id>: CDK bootstrap in a member account, trusting
# the management account. The management account already controls the account
# through the execution role, so this grants no new privilege.
bootstrap_member() {
  in_account "$1" npx cdk bootstrap "aws://$1/${REGION}" \
    --trust "$ACCOUNT_ID" \
    --cloudformation-execution-policies "arn:${PARTITION}:iam::aws:policy/AdministratorAccess"
}

# Step 10: Flow log bucket in the LogArchive account
echo -e "${YELLOW}Step 10: Deploying the flow log bucket into the LogArchive account ${LOG_ARCHIVE_ACCOUNT_ID}...${NC}"
bootstrap_member "$LOG_ARCHIVE_ACCOUNT_ID"
CDK_CONTEXT+=(-c "organizationId=${ORG_ID}")
cdk_deploy SovereignLandingZone-FlowLogArchive
FLOW_LOG_BUCKET_ARN=$(in_account "$LOG_ARCHIVE_ACCOUNT_ID" aws cloudformation describe-stacks \
    --stack-name SovereignLandingZone-FlowLogArchive \
    --query "Stacks[0].Outputs[?OutputKey=='FlowLogBucketArn'].OutputValue | [0]" --output text)
echo -e "${GREEN}✓ Flow log bucket ${FLOW_LOG_BUCKET_ARN}${NC}\n"

# Step 11: Network hub in the Network account
echo -e "${YELLOW}Step 11: Deploying the Transit Gateway into the Network account ${NETWORK_ACCOUNT_ID}...${NC}"
# RAM has to be allowed to share with the organization, from the management
# account. The call is idempotent.
aws ram enable-sharing-with-aws-organization > /dev/null
bootstrap_member "$NETWORK_ACCOUNT_ID"
# The Transit Gateway auto-accepts attachments, so it is shared only with the
# Infrastructure and Workloads OUs, not with the whole organization.
CDK_CONTEXT+=(-c "networkAccountId=${NETWORK_ACCOUNT_ID}" -c "managementAccountId=${ACCOUNT_ID}" \
  -c "sharedOuIds=${INFRASTRUCTURE_OU_ID},${WORKLOADS_OU_ID}")
cdk_deploy SovereignLandingZone-Network
TGW_ID=$(in_account "$NETWORK_ACCOUNT_ID" aws cloudformation describe-stacks --stack-name SovereignLandingZone-Network \
    --query "Stacks[0].Outputs[?OutputKey=='TransitGatewayId'].OutputValue | [0]" --output text)
echo -e "${GREEN}✓ Transit Gateway ${TGW_ID} shared with the Infrastructure and Workloads OUs${NC}\n"

# Step 12: Account baseline StackSet
echo -e "${YELLOW}Step 12: Deploying the account baseline to the Workloads OU...${NC}"
# Service-managed StackSets need trusted access; the landing zone enabled it,
# this is a no-op safety net.
aws organizations enable-aws-service-access --service-principal member.org.stacksets.cloudformation.amazonaws.com > /dev/null 2>&1 || true
CDK_CONTEXT+=(-c "transitGatewayId=${TGW_ID}" -c "flowLogBucketArn=${FLOW_LOG_BUCKET_ARN}")
cdk_deploy SovereignLandingZone-AccountBaseline
echo -e "${GREEN}✓ Every account in Workloads gets a VPC attached to ${TGW_ID}, with a flow log to the LogArchive bucket${NC}\n"

# Step 13: Identity Center groups and permission sets
echo -e "${YELLOW}Step 13: Deploying the Identity Center groups and permission sets...${NC}"
# Assignments target accounts, so pass the accounts that are in Workloads now.
# vend-account.sh redeploys this stack for every account it adds.
IDENTITY_STORE_ID=$(aws sso-admin list-instances --query 'Instances[0].IdentityStoreId' --output text)
WORKLOAD_ACCOUNT_IDS=$(aws organizations list-accounts-for-parent --parent-id "$WORKLOADS_OU_ID" \
  --query "Accounts[?Status=='ACTIVE'].Id" --output text | tr -s '[:space:]' ',' | sed 's/,$//')
CDK_CONTEXT+=(-c "identityCenterInstanceArn=${INSTANCE_ARN}" -c "identityStoreId=${IDENTITY_STORE_ID}" \
  -c "workloadAccountIds=${WORKLOAD_ACCOUNT_IDS}")
cdk_deploy SovereignLandingZone-PermissionSets
echo -e "${GREEN}✓ WorkloadAdmins has WorkloadAdministrator on: ${WORKLOAD_ACCOUNT_IDS:-no accounts yet}${NC}\n"

# Step 14: Optional budget
if [[ -n "$BUDGET_EMAIL" ]]; then
  echo -e "${YELLOW}Step 14: Deploying budget alert to ${BUDGET_EMAIL}...${NC}"
  CDK_CONTEXT+=(-c "budgetEmail=${BUDGET_EMAIL}")
  if [[ -n "$BUDGET_AMOUNT" ]]; then
    CDK_CONTEXT+=(-c "budgetAmountEur=${BUDGET_AMOUNT}")
  fi
  cdk_deploy SovereignLandingZone-Budget
  echo -e "${GREEN}✓ Budget alert deployed${NC}\n"
else
  echo -e "${BLUE}Step 14: Skipping budget alert (pass --budget-email to enable)${NC}\n"
fi

echo -e "${BLUE}╔════════════════════════════════════════════════════════════╗${NC}"
echo -e "${BLUE}║              Deployment Complete!                          ║${NC}"
echo -e "${BLUE}╚════════════════════════════════════════════════════════════╝${NC}\n"

echo -e "${GREEN}Identity Center:${NC}"
echo -e "  Instance ARN:      $INSTANCE_ARN"
echo -e "  Access portal URL: see Settings in the IAM Identity Center console."
echo -e "                     EUSC pattern: https://<instance-id>.${REGION}.portal.amazonaws.eu\n"

echo -e "${GREEN}Next Steps:${NC}"
echo -e "  1. In the IAM Identity Center console, create your first user and add it to the"
echo -e "     ${YELLOW}AWSControlTowerAdmins${NC} group (administrator in the management, LogArchive and"
echo -e "     Audit accounts) and the ${YELLOW}WorkloadAdmins${NC} group (administrator in the Workloads accounts)."
echo -e "  2. Sign in through the access portal and stop using the root user."
echo -e "  3. Create member accounts: ${BLUE}./scripts/vend-account.sh <name> <email> Workloads${NC}\n"
