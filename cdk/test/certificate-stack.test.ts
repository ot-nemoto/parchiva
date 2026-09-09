import assert from "node:assert/strict";
import { test } from "node:test";
import { App } from "aws-cdk-lib";
import { CertificateStack } from "../lib/certificate-stack";

test("certificate stack has termination protection enabled", () => {
  // crossRegionReferences links this stack to PdfArchiveStack only via a
  // synth-time SSM Parameter Store handshake, not a same-region
  // Fn::ImportValue, so CloudFormation won't otherwise block deleting it
  // out from under the distribution that still references its certificate.
  const app = new App();
  const certStack = new CertificateStack(app, "TestCertStack", {
    env: { account: "123456789012", region: "us-east-1" },
  });

  const assembly = app.synth();
  const artifact = assembly.getStackArtifact(certStack.artifactId);

  assert.equal(artifact.terminationProtection, true);
});
