#!/usr/bin/env node
import { App } from "aws-cdk-lib";
import { NAMING_PREFIX, PRIMARY_REGION } from "../lib/config";
import { PdfArchiveStack } from "../lib/pdf-archive-stack";

const app = new App();

new PdfArchiveStack(app, `${NAMING_PREFIX}-stack`, {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: PRIMARY_REGION,
  },
});
