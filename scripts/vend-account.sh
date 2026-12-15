#!/bin/bash

# Creates a member account, moves it into a Control Tower governed OU and
# enrols it. For the Workloads OU, the account baseline StackSet then gives it
# a VPC on the hub and the WorkloadAdmins group gets access to it.
#
#   ./scripts/vend-account.sh <account-name> <root-email> <Workloads|Infrastructure>
#
# Idempotent: if an account with that email already exists it is reused, so a
# failed run can simply be repeated. Closing accounts is slow and quota-limited
# in every partition, so reuse is also the recommended way to test.

set -euo pipefail

cd "$(dirname "$0")/.."

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

REGION="eusc-de-east-1"
PROFILE="${AWS_PROFILE:-default}"
EXECUTION_ROLE="AWSControlTowerExecution"
# Passed to cdk deploy --require-approval. --yes switches it to "never".
REQUIRE_APPROVAL="broadening"

usage() {
  echo "Usage: $0 [--profile <name>] [--yes] <account-name> <root-email> <ou-name>"
  echo ""
  echo "Arguments:"
  echo "  account-name   Name shown in the Organizations console, e.g. workload-dev"
  echo "  root-email     Unique root user email for the new account"
  echo "  ou-name        Governed OU directly under the root: Workloads or Infrastructure"
  echo ""
  echo "Options:"
  echo "  --profile <name>   AWS CLI profile for the EUSC management account (default: \$AWS_PROFILE or 'default')"
  echo "  --yes              Deploy without asking to confirm IAM changes. For unattended runs; see the README."
}

POSITIONAL=()
while [[ $# -gt 0 ]]; do
  case $1 in
    --profile) PROFILE="$2"; shift 2 ;;
    --yes) REQUIRE_APPROVAL="never"; shift ;;
    --help) usage; exit 0 ;;
    *) POSITIONAL+=("$1"); shift ;;
  esac
done

if [[ ${#POSITIONAL[@]} -ne 3 ]]; then
  usage
  exit 1
fi

ACCOUNT_NAME="${POSITIONAL[0]}"
ACCOUNT_EMAIL="${POSITIONAL[1]}"
OU_NAME="${POSITIONAL[2]}"

# Both values end up in JMESPath queries and CLI calls, so accept plain OU
# names and plain email addresses only (no quotes, backslashes or spaces).
# Whether the OU is governed by Control Tower is checked in step 1.
if [[ ! "$OU_NAME" =~ ^[A-Za-z0-9_-]+$ ]]; then
  echo -e "${RED}Error: '${OU_NAME}' is not a plain OU name (letters, digits, - and _ only)${NC}"
  exit 1
fi
if [[ ! "$ACCOUNT_EMAIL" =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$ ]]; then
  echo -e "${RED}Error: '${ACCOUNT_EMAIL}' is not a plain email address${NC}"
  exit 1
fi

export AWS_PROFILE="$PROFILE"
export AWS_DEFAULT_REGION="$REGION"
export AWS_REGION="$REGION"

echo -e "${BLUE}╔════════════════════════════════════════════════════════════╗${NC}"
echo -e "${BLUE}║   EUSC Landing Zone - Vend Account                         ║${NC}"
echo -e "${BLUE}╚════════════════════════════════════════════════════════════╝${NC}\n"
echo -e "${GREEN}Configuration:${NC}"
echo -e "  Account name: $ACCOUNT_NAME"
echo -e "  Root email:   $ACCOUNT_EMAIL"
echo -e "  OU:           $OU_NAME\n"

# Step 1: Resolve the target OU and its Control Tower baseline
echo -e "${YELLOW}Step 1: Resolving OU '${OU_NAME}'...${NC}"
ROOT_ID=$(aws organizations list-roots --query 'Roots[0].Id' --output text)
OU_ID=$(aws organizations list-organizational-units-for-parent --parent-id "$ROOT_ID" \
  --query "OrganizationalUnits[?Name=='${OU_NAME}'].Id | [0]" --output text)
if [[ -z "$OU_ID" || "$OU_ID" == "None" ]]; then
  echo -e "${RED}Error: no OU named '${OU_NAME}' under root ${ROOT_ID}. Run ./scripts/deploy.sh first.${NC}"
  exit 1
fi
OU_ARN=$(aws organizations describe-organizational-unit --organizational-unit-id "$OU_ID" \
  --query 'OrganizationalUnit.Arn' --output text)
OU_BASELINE_ARN=$(aws controltower list-enabled-baselines --filter "targetIdentifiers=${OU_ARN}" \
  --query 'enabledBaselines[0].arn' --output text)
if [[ -z "$OU_BASELINE_ARN" || "$OU_BASELINE_ARN" == "None" ]]; then
  echo -e "${RED}Error: OU ${OU_NAME} is not governed by Control Tower. Use Workloads or Infrastructure.${NC}"
  exit 1
fi
echo -e "${GREEN}✓ OU ${OU_NAME} = ${OU_ID}, governed${NC}\n"

# Step 2: Create the account (or reuse an existing one with the same email)
echo -e "${YELLOW}Step 2: Creating account...${NC}"
ACCOUNT_ID=$(aws organizations list-accounts \
  --query "Accounts[?Email=='${ACCOUNT_EMAIL}'].Id | [0]" --output text)

if [[ -n "$ACCOUNT_ID" && "$ACCOUNT_ID" != "None" ]]; then
  echo -e "  Account with email ${ACCOUNT_EMAIL} already exists: ${ACCOUNT_ID}, reusing it"
else
  # Control Tower enrols accounts through this role; creating it here is what
  # makes the enrolment in step 4 possible.
  REQUEST_ID=$(aws organizations create-account \
    --account-name "$ACCOUNT_NAME" \
    --email "$ACCOUNT_EMAIL" \
    --role-name "$EXECUTION_ROLE" \
    --iam-user-access-to-billing DENY \
    --query 'CreateAccountStatus.Id' --output text)
  echo -e "  Request ${REQUEST_ID} submitted, waiting for the account..."

  # Account creation is asynchronous and usually takes a minute or two.
  while true; do
    STATE=$(aws organizations describe-create-account-status --create-account-request-id "$REQUEST_ID" \
      --query 'CreateAccountStatus.State' --output text)
    case $STATE in
      SUCCEEDED) break ;;
      FAILED)
        REASON=$(aws organizations describe-create-account-status --create-account-request-id "$REQUEST_ID" \
          --query 'CreateAccountStatus.FailureReason' --output text)
        echo -e "${RED}Error: account creation failed: ${REASON}${NC}"
        exit 1
        ;;
      *) echo -e "  ...${STATE}"; sleep 10 ;;
    esac
  done
  ACCOUNT_ID=$(aws organizations describe-create-account-status --create-account-request-id "$REQUEST_ID" \
    --query 'CreateAccountStatus.AccountId' --output text)
fi
echo -e "${GREEN}✓ Account ${ACCOUNT_ID}${NC}\n"

# Step 3: Move it into the OU
echo -e "${YELLOW}Step 3: Moving account into ${OU_NAME}...${NC}"
CURRENT_PARENT=$(aws organizations list-parents --child-id "$ACCOUNT_ID" --query 'Parents[0].Id' --output text)
if [[ "$CURRENT_PARENT" == "$OU_ID" ]]; then
  echo -e "  Already in ${OU_NAME}"
else
  aws organizations move-account --account-id "$ACCOUNT_ID" \
    --source-parent-id "$CURRENT_PARENT" --destination-parent-id "$OU_ID"
fi
echo -e "${GREEN}✓ Account is in OU ${OU_NAME}${NC}\n"

# Step 4: Enrol the account with Control Tower
echo -e "${YELLOW}Step 4: Enrolling the account with Control Tower...${NC}"
# Moving an account into a governed OU does not enrol it. Re-applying the OU
# baseline does: Control Tower sets up CloudTrail, Config, the execution role
# and Identity Center access in every account of the OU, new ones included.
OPERATION_ID=$(aws controltower reset-enabled-baseline --enabled-baseline-identifier "$OU_BASELINE_ARN" \
  --query 'operationIdentifier' --output text)
while true; do
  STATUS=$(aws controltower get-baseline-operation --operation-identifier "$OPERATION_ID" \
    --query 'baselineOperation.status' --output text)
  case $STATUS in
    SUCCEEDED) break ;;
    FAILED)
      MESSAGE=$(aws controltower get-baseline-operation --operation-identifier "$OPERATION_ID" \
        --query 'baselineOperation.statusMessage' --output text)
      echo -e "${RED}Error: enrolment failed: ${MESSAGE}${NC}"
      exit 1
      ;;
    *) echo -e "  ...${STATUS}"; sleep 20 ;;
  esac
done
echo -e "${GREEN}✓ Account enrolled; Control Tower assigned its Identity Center groups to it${NC}\n"

# Step 5: Give the WorkloadAdmins group access. Identity Center assignments
# target accounts, not OUs, so the permission sets stack is redeployed with
# every account that is in Workloads now.
if [[ "$OU_NAME" == "Workloads" ]]; then
  echo -e "${YELLOW}Step 5: Assigning the WorkloadAdmins group to the Workloads accounts...${NC}"
  [ -d node_modules ] || npm ci
  npm run build
  read -r INSTANCE_ARN IDENTITY_STORE_ID <<< "$(aws sso-admin list-instances \
    --query 'Instances[0].[InstanceArn,IdentityStoreId]' --output text)"
  WORKLOAD_ACCOUNT_IDS=$(aws organizations list-accounts-for-parent --parent-id "$OU_ID" \
    --query "Accounts[?Status=='ACTIVE'].Id" --output text | tr -s '[:space:]' ',' | sed 's/,$//')
  npx cdk deploy SovereignLandingZone-PermissionSets --require-approval "$REQUIRE_APPROVAL" \
    -c "identityCenterInstanceArn=${INSTANCE_ARN}" -c "identityStoreId=${IDENTITY_STORE_ID}" \
    -c "workloadAccountIds=${WORKLOAD_ACCOUNT_IDS}"
  echo -e "${GREEN}✓ WorkloadAdmins has WorkloadAdministrator on ${ACCOUNT_ID}${NC}\n"
fi

# The VPC and its Transit Gateway attachment come from the
# SovereignLandingZone-AccountBaseline StackSet, which deploys automatically
# into every account of the Workloads OU. Give it a few minutes.
echo -e "${BLUE}╔════════════════════════════════════════════════════════════╗${NC}"
echo -e "${BLUE}║              Account Ready!                                ║${NC}"
echo -e "${BLUE}╚════════════════════════════════════════════════════════════╝${NC}\n"
echo -e "  Account ID: ${GREEN}${ACCOUNT_ID}${NC}"
echo -e "  OU:         ${OU_NAME} (${OU_ID})"
echo -e "  VPC:        deployed by the AccountBaseline StackSet within a few minutes"
echo -e "  Access:     the root email user ${ACCOUNT_EMAIL} has AWSAdministratorAccess here"
if [[ "$OU_NAME" == "Workloads" ]]; then
  echo -e "              and the WorkloadAdmins group has WorkloadAdministrator"
fi
echo ""
