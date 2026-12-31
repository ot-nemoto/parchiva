#!/usr/bin/env node
import { App } from "aws-cdk-lib";
import { requireEnv } from "../../lambda/common/env";
import { CicdStack } from "../lib/cicd-stack";
import { NAMING_PREFIX, PRIMARY_REGION } from "../lib/config";
import { ParchivaStack } from "../lib/parchiva-stack";

const app = new App();
const account = process.env.CDK_DEFAULT_ACCOUNT;

new ParchivaStack(app, `${NAMING_PREFIX}-stack`, {
  env: { account, region: PRIMARY_REGION },
  // Never committed: set these in the shell before running `cdk deploy`
  // yourself (see README). GitHub Actions instead injects these from
  // the "develop" Environment's secrets - see docs/cd-design.md.
  basicAuthUsername: requireEnv("BASIC_AUTH_USER"),
  basicAuthPassword: requireEnv("BASIC_AUTH_PASSWORD"),
  adminEmail: requireEnv("ADMIN_EMAIL"),
});

// Deliberately excluded from GitHub Actions' automated deploy (see
// docs/cd-design.md section 2 "IaC化"): this stack defines the pipeline's
// own deploy permissions, so the pipeline must never be able to modify it
// itself. Deploy changes to this stack manually.
new CicdStack(app, `${NAMING_PREFIX}-cicd-stack`, {
  env: { account, region: PRIMARY_REGION },
});
