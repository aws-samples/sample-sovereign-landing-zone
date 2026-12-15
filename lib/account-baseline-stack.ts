import * as cdk from 'aws-cdk-lib';
import * as cloudformation from 'aws-cdk-lib/aws-cloudformation';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Construct } from 'constructs';
import { ACCOUNT_BASELINE, OrganizationalUnitName } from './shared/config';

export interface AccountBaselineStackProps extends cdk.StackProps {
  /** IDs of the OUs that receive the baseline, keyed by OU name. */
  readonly organizationalUnitIds: Partial<Record<OrganizationalUnitName, string>>;
  /** ID of the shared Transit Gateway from the Network stack. */
  readonly transitGatewayId: string;
  /** ARN of the flow log bucket in the LogArchive account, from the FlowLogArchive stack. */
  readonly flowLogBucketArn: string;
}

/**
 * The per-account baseline, deployed to every account in the target OUs with
 * a service-managed CloudFormation StackSet.
 *
 * This is the CloudFormation answer to "what Account Factory Customization
 * or CfCT would do": any account that is in, or later joins, a target OU gets
 * the baseline automatically. Today the baseline is one VPC with a private
 * subnet per Availability Zone, attached to the shared Transit Gateway, with
 * a route to the hub, and a flow log that delivers the VPC's traffic records to
 * the central bucket in the LogArchive account. Add more resources to
 * `BaselineTemplate` as you need.
 *
 * Limits worth knowing:
 * - A StackSet deploys the same parameters everywhere, so every account gets
 *   the same VPC CIDR. VPCs with identical CIDRs cannot route to each other
 *   through the Transit Gateway. Give accounts distinct CIDRs (edit the stack
 *   instance parameters, or use IPAM) before you need VPC-to-VPC traffic.
 * - Service-managed StackSets need trusted access for
 *   member.org.stacksets.cloudformation.amazonaws.com; the Control Tower
 *   landing zone enables that.
 */
export class AccountBaselineStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: AccountBaselineStackProps) {
    super(scope, id, props);

    const ouIds = Object.values(props.organizationalUnitIds).filter((v): v is string => !!v);

    // The template deployed into each member account.
    const template = new BaselineTemplate(this, 'Template');

    new cloudformation.CfnStackSet(this, 'StackSet', {
      stackSetName: ACCOUNT_BASELINE.stackSetName,
      description: 'Landing zone baseline for every account in the governed OUs: VPC attached to the Transit Gateway, with a flow log',
      permissionModel: 'SERVICE_MANAGED',
      autoDeployment: { enabled: true, retainStacksOnAccountRemoval: false },
      templateBody: cdk.Stack.of(this).toJsonString(template.toCloudFormation()),
      parameters: [
        { parameterKey: 'TransitGatewayId', parameterValue: props.transitGatewayId },
        { parameterKey: 'VpcCidr', parameterValue: ACCOUNT_BASELINE.defaultVpcCidr },
        { parameterKey: 'FlowLogBucketArn', parameterValue: props.flowLogBucketArn },
      ],
      operationPreferences: {
        failureToleranceCount: 0,
        maxConcurrentCount: 5,
        regionConcurrencyType: 'PARALLEL',
      },
      stackInstancesGroup: [
        {
          deploymentTargets: { organizationalUnitIds: ouIds },
          regions: [cdk.Aws.REGION],
        },
      ],
    });
  }
}

/**
 * The member-account template, written as a standalone CDK stack so it reads
 * like the rest of the sample. It is never deployed on its own; the StackSet
 * above carries its synthesized JSON.
 */
class BaselineTemplate extends cdk.Stack {
  constructor(scope: Construct, id: string) {
    // A separate app keeps this template out of the parent stack's resources
    // and out of cdk.out. Analytics reporting is off so the template has no
    // CDK metadata resource.
    super(new cdk.App({ outdir: '.scratch/baseline-template', analyticsReporting: false }), id, {
      synthesizer: new cdk.BootstraplessSynthesizer(),
    });

    const transitGatewayId = new cdk.CfnParameter(this, 'TransitGatewayId', {
      type: 'String',
      description: 'Shared Transit Gateway to attach the VPC to',
    });
    const vpcCidr = new cdk.CfnParameter(this, 'VpcCidr', {
      type: 'String',
      default: ACCOUNT_BASELINE.defaultVpcCidr,
      description: 'CIDR of the account VPC',
    });
    const flowLogBucketArn = new cdk.CfnParameter(this, 'FlowLogBucketArn', {
      type: 'String',
      description: 'S3 bucket the VPC flow log delivers to (the central bucket in the LogArchive account)',
    });

    const vpc = new ec2.CfnVPC(this, 'Vpc', {
      cidrBlock: vpcCidr.valueAsString,
      enableDnsHostnames: true,
      enableDnsSupport: true,
      tags: [{ key: 'Name', value: ACCOUNT_BASELINE.vpcName }],
    });

    // One private subnet per AZ so the attachment covers every AZ. Subnets are
    // carved out of the VPC CIDR with Fn::Cidr; accounts in the EUSC see two AZs.
    const subnetCidrs = cdk.Fn.cidr(vpc.attrCidrBlock, ACCOUNT_BASELINE.availabilityZones, '8');
    const subnetIds: string[] = [];
    for (let i = 0; i < ACCOUNT_BASELINE.availabilityZones; i++) {
      const subnet = new ec2.CfnSubnet(this, `Subnet${i}`, {
        vpcId: vpc.ref,
        availabilityZone: cdk.Fn.select(i, cdk.Fn.getAzs()),
        cidrBlock: cdk.Fn.select(i, subnetCidrs),
        tags: [{ key: 'Name', value: `${ACCOUNT_BASELINE.vpcName}-${i}` }],
      });
      subnetIds.push(subnet.ref);
    }

    const attachment = new ec2.CfnTransitGatewayAttachment(this, 'TransitGatewayAttachment', {
      transitGatewayId: transitGatewayId.valueAsString,
      vpcId: vpc.ref,
      subnetIds,
      tags: [{ key: 'Name', value: `${ACCOUNT_BASELINE.vpcName}-attachment` }],
    });

    // Send all other private traffic to the hub. Narrow this once you have a plan.
    const routeTable = new ec2.CfnRouteTable(this, 'RouteTable', {
      vpcId: vpc.ref,
      tags: [{ key: 'Name', value: `${ACCOUNT_BASELINE.vpcName}-private` }],
    });
    const route = new ec2.CfnRoute(this, 'RouteToHub', {
      routeTableId: routeTable.ref,
      destinationCidrBlock: '10.0.0.0/8',
      transitGatewayId: transitGatewayId.valueAsString,
    });
    route.addResourceDependency(attachment);
    subnetIds.forEach((subnetId, i) => {
      new ec2.CfnSubnetRouteTableAssociation(this, `RouteTableAssociation${i}`, {
        routeTableId: routeTable.ref,
        subnetId,
      });
    });

    // Record all traffic of the VPC, including the Transit Gateway attachment's
    // network interfaces, from the moment the VPC exists. The VPC Flow Logs
    // service delivers straight to the bucket in the LogArchive account; the
    // bucket policy there accepts deliveries from this organization only, and
    // no IAM role is needed in this account.
    new ec2.CfnFlowLog(this, 'FlowLog', {
      resourceId: vpc.ref,
      resourceType: 'VPC',
      trafficType: 'ALL',
      logDestinationType: 's3',
      logDestination: flowLogBucketArn.valueAsString,
      tags: [{ key: 'Name', value: `${ACCOUNT_BASELINE.vpcName}-flow-log` }],
    });

    new cdk.CfnOutput(this, 'VpcId', { value: vpc.ref });
    new cdk.CfnOutput(this, 'TransitGatewayAttachmentId', { value: attachment.ref });
  }

  /** The synthesized CloudFormation template as a plain object. */
  toCloudFormation(): Record<string, unknown> {
    return (this.node.root as cdk.App).synth().getStackByName(this.stackName).template;
  }
}
