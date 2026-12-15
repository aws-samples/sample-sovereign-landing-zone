import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ram from 'aws-cdk-lib/aws-ram';
import { Construct } from 'constructs';
import { TRANSIT_GATEWAY } from './shared/config';

export interface NetworkStackProps extends cdk.StackProps {
  /** Organization ID (o-xxxx), part of the OU ARNs. */
  readonly organizationId: string;
  /** Management account ID, owner of the OU ARNs. */
  readonly managementAccountId: string;
  /**
   * IDs of the OUs the Transit Gateway is shared with (Infrastructure and
   * Workloads). With auto-accept on, the share scope decides who can attach.
   */
  readonly sharedOrganizationalUnitIds: string[];
}

/**
 * Network hub in the Network account: one Transit Gateway, shared with the
 * Infrastructure and Workloads OUs through AWS RAM. Nothing else. No egress VPC, no NAT, no
 * inspection; attach those later if you need them.
 *
 * The SovereignLandingZone-AccountBaseline StackSet creates a VPC in every
 * Workloads account and attaches it to this Transit Gateway. Attachments are
 * accepted automatically and propagate into the default route table, so every
 * attached VPC can reach every other one. Because of auto-accept, the RAM
 * share is limited to the Infrastructure and Workloads OUs: only accounts in
 * those OUs can attach. Accounts in the Security OU, the management account
 * and any other OU cannot. Tighten routing with route tables once you have
 * more than a handful of accounts.
 *
 * The stack is deployed into the Network account, not the management
 * account. scripts/deploy.sh bootstraps that account with trust for the
 * management account first.
 *
 * EUSC notes: inter-Region peering and policy-based routing are not
 * available for Transit Gateway. Neither is used here. RAM has no differences.
 */
export class NetworkStack extends cdk.Stack {
  public readonly transitGatewayId: string;

  constructor(scope: Construct, id: string, props: NetworkStackProps) {
    super(scope, id, props);

    const transitGateway = new ec2.CfnTransitGateway(this, 'TransitGateway', {
      description: 'Landing zone network hub',
      amazonSideAsn: TRANSIT_GATEWAY.amazonSideAsn,
      autoAcceptSharedAttachments: 'enable',
      defaultRouteTableAssociation: 'enable',
      defaultRouteTablePropagation: 'enable',
      dnsSupport: 'enable',
      vpnEcmpSupport: 'enable',
      tags: [{ key: 'Name', value: TRANSIT_GATEWAY.name }],
    });
    this.transitGatewayId = transitGateway.attrId;

    const organizationalUnitArns = props.sharedOrganizationalUnitIds.map(
      (ouId) => `arn:${cdk.Aws.PARTITION}:organizations::${props.managementAccountId}:ou/${props.organizationId}/${ouId}`,
    );
    new ram.CfnResourceShare(this, 'TransitGatewayShare', {
      name: `${TRANSIT_GATEWAY.name}-share`,
      resourceArns: [
        `arn:${cdk.Aws.PARTITION}:ec2:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:transit-gateway/${transitGateway.attrId}`,
      ],
      principals: organizationalUnitArns,
      allowExternalPrincipals: false,
    });

    new cdk.CfnOutput(this, 'TransitGatewayId', {
      value: transitGateway.attrId,
      description: 'Transit Gateway ID (read by scripts/deploy.sh for the account baseline StackSet)',
    });
  }
}
