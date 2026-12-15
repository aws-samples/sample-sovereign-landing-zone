import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import {
  ACCESS_LOG_RETENTION_DAYS,
  FLOW_LOG_ACCESS_LOG_BUCKET_PREFIX,
  FLOW_LOG_BUCKET_PREFIX,
  FLOW_LOG_KEY_ALIAS,
  FLOW_LOG_NONCURRENT_DAYS,
  LOG_RETENTION_DAYS,
} from './shared/config';

export interface FlowLogArchiveStackProps extends cdk.StackProps {
  /** Organization ID (o-xxxx). Only flow logs from accounts in it are accepted. */
  readonly organizationId: string;
}

/**
 * Central S3 bucket for VPC flow logs, deployed into the LogArchive account.
 *
 * The AccountBaseline StackSet creates a flow log on every Workloads VPC that
 * delivers straight to this bucket. The VPC Flow Logs service writes the
 * files itself (principal delivery.logs.amazonaws.com), so the member
 * accounts need no IAM role and no access to this account. With object
 * ownership enforced, the LogArchive account owns every file: workload
 * administrators cannot read, change or delete delivered logs.
 *
 * Control Tower's own log bucket is not reused. Control Tower manages its
 * policy, so changing it would be drift and a landing zone update could undo it.
 *
 * A second bucket receives the flow log bucket's S3 server access logs, the
 * same pattern as Control Tower's log and access-log buckets.
 *
 * The bucket and key policies follow the vended-logs documentation:
 * https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/AWS-logs-infrastructure-S3.html
 * The documented aws:SourceAccount list is replaced with aws:SourceOrgID, so
 * accounts vended later can deliver without a policy change.
 */
export class FlowLogArchiveStack extends cdk.Stack {
  public readonly bucketArn: string;

  constructor(scope: Construct, id: string, props: FlowLogArchiveStackProps) {
    super(scope, id, props);

    // Only the log delivery service, only for log sources in this partition
    // and Region, only on behalf of accounts in our organization.
    const fromOrganization = {
      StringEquals: { 'aws:SourceOrgID': props.organizationId },
      ArnLike: { 'aws:SourceArn': `arn:${cdk.Aws.PARTITION}:logs:${cdk.Aws.REGION}:*:*` },
    };
    const logDelivery = new iam.ServicePrincipal('delivery.logs.amazonaws.com');

    const key = new kms.Key(this, 'FlowLogKey', {
      description: 'Encrypts the VPC flow logs of the EUSC landing zone',
      alias: FLOW_LOG_KEY_ALIAS,
      enableKeyRotation: true,
      // Deleting the key makes the archived logs unreadable.
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    key.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowLogDeliveryToUseTheKey',
        principals: [logDelivery],
        actions: ['kms:Encrypt', 'kms:Decrypt', 'kms:ReEncrypt*', 'kms:GenerateDataKey*', 'kms:DescribeKey'],
        resources: ['*'],
        conditions: fromOrganization,
      }),
    );

    // S3 server access logs of the flow log bucket: who read, changed or
    // deleted a log file. S3 cannot deliver access logs to an SSE-KMS bucket,
    // so this bucket uses SSE-S3. With the
    // @aws-cdk/aws-s3:serverAccessLogsUseBucketPolicy flag in cdk.json, CDK
    // grants logging.s3.amazonaws.com write access in this bucket's policy,
    // limited to the flow log bucket and this account.
    const accessLogBucket = new s3.Bucket(this, 'FlowLogAccessLogBucket', {
      bucketName: `${FLOW_LOG_ACCESS_LOG_BUCKET_PREFIX}-${this.account}-${this.region}`,
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      versioned: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      lifecycleRules: [
        {
          expiration: cdk.Duration.days(ACCESS_LOG_RETENTION_DAYS),
          noncurrentVersionExpiration: cdk.Duration.days(FLOW_LOG_NONCURRENT_DAYS),
        },
        { expiredObjectDeleteMarker: true },
      ],
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    // A log target bucket does not log to another bucket, or every bucket
    // would need one more behind it. S3 also advises against logging a
    // target bucket to itself.
    cdk.Validations.of(accessLogBucket).acknowledge({
      id: 'AwsSolutions-S1',
      reason: 'This bucket is the server access log target of the flow log bucket; a log target bucket does not log to another bucket.',
    });

    const bucket = new s3.Bucket(this, 'FlowLogBucket', {
      // A readable, fixed name. The account ID and Region keep it unique in
      // the partition. The bucket is retained when the stack is deleted, so
      // delete it before you redeploy into the same account.
      bucketName: `${FLOW_LOG_BUCKET_PREFIX}-${this.account}-${this.region}`,
      encryption: s3.BucketEncryption.KMS,
      encryptionKey: key,
      bucketKeyEnabled: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      versioned: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      serverAccessLogsBucket: accessLogBucket,
      lifecycleRules: [
        // The bucket is versioned, so expiring a file only adds a delete
        // marker and keeps the file as a noncurrent version. Noncurrent
        // versions (from expiry or a deletion) stay recoverable for 30 days.
        {
          expiration: cdk.Duration.days(LOG_RETENTION_DAYS),
          noncurrentVersionExpiration: cdk.Duration.days(FLOW_LOG_NONCURRENT_DAYS),
        },
        // Remove delete markers once no versions are left behind them. S3
        // does not allow this in the same rule as an expiration in days.
        { expiredObjectDeleteMarker: true },
      ],
      // Logs outlive the stack; delete the bucket by hand when you are done.
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    bucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AWSLogDeliveryWrite',
        principals: [logDelivery],
        actions: ['s3:PutObject'],
        resources: [bucket.arnForObjects('AWSLogs/*')],
        conditions: {
          ...fromOrganization,
          StringEquals: { ...fromOrganization.StringEquals, 's3:x-amz-acl': 'bucket-owner-full-control' },
        },
      }),
    );
    bucket.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AWSLogDeliveryAclCheck',
        principals: [logDelivery],
        actions: ['s3:GetBucketAcl', 's3:ListBucket'],
        resources: [bucket.bucketArn],
        conditions: fromOrganization,
      }),
    );
    this.bucketArn = bucket.bucketArn;

    new cdk.CfnOutput(this, 'FlowLogBucketArn', {
      value: bucket.bucketArn,
      description: 'S3 bucket the Workloads VPC flow logs are delivered to',
    });
  }
}
