import { Stack, type StackProps } from "aws-cdk-lib";
import {
  Certificate,
  CertificateValidation,
  type ICertificate,
} from "aws-cdk-lib/aws-certificatemanager";
import type { Construct } from "constructs";
import { SUBDOMAIN } from "./config";

/**
 * CloudFront only accepts ACM certificates from us-east-1, regardless of
 * where the distribution's stack is deployed - hence this separate stack
 * (deployed to us-east-1 via its own `env`, see cdk/bin/pdf-archive.ts).
 *
 * No Route53 hosted zone: validation is manual (a CNAME added to
 * Cloudflare's nemoto.click zone once `cdk deploy` prints the pending
 * validation record). See docs/pdf-distribution-design.md section 6 and
 * issue #2.
 */
export class CertificateStack extends Stack {
  public readonly certificate: ICertificate;

  constructor(scope: Construct, id: string, props?: StackProps) {
    // crossRegionReferences links this to PdfArchiveStack only via a
    // synth-time SSM Parameter Store handshake, not a same-region
    // Fn::ImportValue - so CloudFormation won't block deleting this stack
    // just because the distribution still references its certificate.
    // Require an explicit console/CLI override before that can happen.
    super(scope, id, { ...props, terminationProtection: true });

    this.certificate = new Certificate(this, "Certificate", {
      domainName: SUBDOMAIN,
      validation: CertificateValidation.fromDns(),
    });
  }
}
