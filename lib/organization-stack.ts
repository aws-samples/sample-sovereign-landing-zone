import * as cdk from 'aws-cdk-lib';
import * as organizations from 'aws-cdk-lib/aws-organizations';
import { Construct } from 'constructs';
import { ORGANIZATIONAL_UNITS, OrganizationalUnitName } from './shared/config';

export interface OrganizationStackProps extends cdk.StackProps {
  /**
   * Root ID (r-xxxx) and organization ID (o-xxxx) of an organization this
   * account already belongs to. When set, the stack does not create an
   * organization and only adds the OUs. Leave both undefined for a fresh
   * management account. deploy.sh refuses to start in an organization this
   * sample did not create; it only passes these values to keep updating a
   * stack that was first deployed into an existing organization.
   */
  readonly existingRootId?: string;
  readonly existingOrganizationId?: string;
}

/**
 * Enables AWS Organizations with all features and creates the OU structure.
 *
 * The core accounts (LogArchive, Audit, Network) are deliberately NOT created
 * here. AWS::Organizations::Account gives up after a fixed wait, and account
 * creation in the EUSC regularly takes longer than that, which fails the stack
 * and leaves a rollback that cannot delete the OUs. scripts/deploy.sh creates
 * the accounts with the Organizations API and polls until they are ready.
 *
 * EUSC notes:
 * - AWS Organizations is available in the EUSC. Backup, tag, AI services opt-out
 *   and chat application policies are not, so this sample only uses SCPs.
 * - Organizations email notifications are disabled in the EUSC. Check the
 *   Organizations console to confirm actions instead of waiting for mail.
 */
export class OrganizationStack extends cdk.Stack {
  /** Root ID of the organization (r-xxxx). */
  public readonly rootId: string;
  /** Organization ID (o-xxxx), needed to build OU and organization ARNs. */
  public readonly organizationId: string;
  /** OU IDs and ARNs keyed by OU name. */
  public readonly organizationalUnitIds: Record<OrganizationalUnitName, string>;
  public readonly organizationalUnitArns: Record<OrganizationalUnitName, string>;

  constructor(scope: Construct, id: string, props: OrganizationStackProps = {}) {
    super(scope, id, props);

    // The other stacks import the root ID and OU IDs/ARNs from this stack.
    // deploy.sh synthesizes the app with only the context known at each step,
    // so on a re-run those consumers may be absent and CDK would drop the
    // exports they rely on, which CloudFormation refuses while they are in use.
    // exportValue() below keeps every export in the template regardless.

    if (props.existingRootId && props.existingOrganizationId) {
      this.rootId = props.existingRootId;
      this.organizationId = props.existingOrganizationId;
    } else {
      const organization = new organizations.CfnOrganization(this, 'Organization', {
        featureSet: 'ALL',
      });
      // Deleting an organization with member accounts fails anyway. Retaining
      // the resource keeps a stack rollback or teardown from trying.
      organization.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
      this.rootId = organization.attrRootId;
      this.organizationId = organization.attrId;
      // No stack imports the root ID any more, but Guardrails stacks deployed
      // before the custom SCPs moved to the OUs still do. deploy.sh updates
      // this stack first, so the export has to stay.
      this.exportValue(organization.attrRootId);
    }

    this.organizationalUnitIds = {} as Record<OrganizationalUnitName, string>;
    this.organizationalUnitArns = {} as Record<OrganizationalUnitName, string>;
    for (const ouName of ORGANIZATIONAL_UNITS) {
      const ou = new organizations.CfnOrganizationalUnit(this, `${ouName}Ou`, {
        name: ouName,
        parentId: this.rootId,
      });
      // An OU with accounts in it cannot be deleted. Retain it so a rollback
      // or teardown does not get stuck; deploy.sh and the README cover cleanup.
      ou.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
      this.organizationalUnitIds[ouName] = ou.attrId;
      this.organizationalUnitArns[ouName] = ou.attrArn;
      this.exportValue(ou.attrId);
      this.exportValue(ou.attrArn);

      new cdk.CfnOutput(this, `${ouName}OuId`, {
        value: ou.attrId,
        description: `ID of the ${ouName} organizational unit`,
      });
    }

    new cdk.CfnOutput(this, 'RootId', { value: this.rootId, description: 'Root ID of the organization' });
    new cdk.CfnOutput(this, 'OrganizationId', { value: this.organizationId, description: 'Organization ID' });
  }
}
