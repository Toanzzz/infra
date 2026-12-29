import * as cloudflare from '@pulumi/cloudflare'
import * as pulumi from '@pulumi/pulumi'

export interface BackupBucketArgs {
  accountId: pulumi.Input<string>
  name?: pulumi.Input<string>
}

export class BackupBucket extends pulumi.ComponentResource {
  public readonly name: pulumi.Output<string>

  constructor(
    name: string,
    args: BackupBucketArgs,
    opts?: pulumi.ComponentResourceOptions
  ) {
    super('custom:cloudflare:BackupBucket', name, args, opts)

    const bucket = new cloudflare.R2Bucket(
      `${name}-bucket`,
      {
        accountId: args.accountId,
        name: args.name ?? 't-oracle-backups',
        location: 'apac',
        storageClass: 'Standard',
      },
      { parent: this }
    )

    this.name = bucket.name
    this.registerOutputs({ name: this.name })
  }
}
