#!/usr/bin/env node
import { App } from "aws-cdk-lib";
import { requireEnv } from "../../lambda/common/env";
import { CertificateStack } from "../lib/certificate-stack";
import { CicdStack } from "../lib/cicd-stack";
import {
  CERTIFICATE_REGION,
  NAMING_PREFIX,
  PRIMARY_REGION,
} from "../lib/config";
import { PdfArchiveStack } from "../lib/pdf-archive-stack";

const app = new App();
const account = process.env.CDK_DEFAULT_ACCOUNT;

// CloudFront requires ACM certificates from us-east-1 regardless of the
// distribution's own region, so this lives in its own stack/region.
const certificateStack = new CertificateStack(
  app,
  `${NAMING_PREFIX}-certificate-stack`,
  {
    env: { account, region: CERTIFICATE_REGION },
    crossRegionReferences: true,
  },
);

new PdfArchiveStack(app, `${NAMING_PREFIX}-stack`, {
  env: { account, region: PRIMARY_REGION },
  crossRegionReferences: true,
  certificate: certificateStack.certificate,
  // Never committed: set these in the shell before running `cdk deploy`
  // yourself (see README). GitHub Actions instead injects these from
  // repository Secrets - see docs/cd-design.md.
  basicAuthUsername: requireEnv("BASIC_AUTH_USER"),
  basicAuthPassword: requireEnv("BASIC_AUTH_PASSWORD"),
});

// Deliberately excluded from GitHub Actions' automated deploy (see
// docs/cd-design.md section 2 "IaC化"): this stack defines the pipeline's
// own deploy permissions, so the pipeline must never be able to modify it
// itself. Deploy changes to this stack manually, the same as certificateStack.
new CicdStack(app, `${NAMING_PREFIX}-cicd-stack`, {
  env: { account, region: PRIMARY_REGION },
});
