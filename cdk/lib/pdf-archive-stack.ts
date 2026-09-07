import { Stack, StackProps } from "aws-cdk-lib";
import { Construct } from "constructs";

export class PdfArchiveStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    // Resources are added incrementally per issue (#4 S3, #5 CloudFront/ACM, #6-#8 Lambda).
  }
}
