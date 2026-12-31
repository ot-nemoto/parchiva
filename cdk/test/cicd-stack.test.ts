import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { CicdStack, GITHUB_DEPLOY_WORKFLOW } from "../lib/cicd-stack";

function synthTemplate(): Template {
  const app = new App();
  const stack = new CicdStack(app, "TestStack", {
    env: { account: "123456789012", region: "ap-northeast-1" },
  });
  return Template.fromStack(stack);
}

test("cicd stack has termination protection enabled", () => {
  // Nothing in CloudFormation cross-references this stack (the deploy
  // role's ARN is copied out-of-band into a GitHub repo variable), so
  // CloudFormation won't otherwise block deleting it out from under the
  // GitHub Actions workflow that depends on it.
  const app = new App();
  const stack = new CicdStack(app, "TestStack", {
    env: { account: "123456789012", region: "ap-northeast-1" },
  });

  const assembly = app.synth();
  const artifact = assembly.getStackArtifact(stack.artifactId);

  assert.equal(artifact.terminationProtection, true);
});

test("does not own the account-wide GitHub OIDC provider, which other projects also use", () => {
  synthTemplate().resourceCountIs("AWS::IAM::OIDCProvider", 0);
});

test("the deploy role allows a session longer than IAM's 1-hour default, for a slow deploy", () => {
  const template = synthTemplate();

  template.hasResourceProperties(
    "AWS::IAM::Role",
    Match.objectLike({
      RoleName: "parchiva-github-actions-deploy",
      MaxSessionDuration: 7200,
    }),
  );
});

test("the deploy role's trust policy is scoped to this repo's CI workflow on the develop branch or environment only", () => {
  const template = synthTemplate();

  template.hasResourceProperties(
    "AWS::IAM::Role",
    Match.objectLike({
      RoleName: "parchiva-github-actions-deploy",
      AssumeRolePolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: "Allow",
            Action: "sts:AssumeRoleWithWebIdentity",
            Condition: {
              StringEquals: {
                "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
                "token.actions.githubusercontent.com:workflow": "CI",
              },
              StringLike: {
                "token.actions.githubusercontent.com:sub": [
                  "repo:ot-nemoto@41175383/parchiva@1358757701:ref:refs/heads/develop",
                  "repo:ot-nemoto@41175383/parchiva@1358757701:environment:develop",
                ],
              },
            },
          }),
        ]),
      }),
    }),
  );
});

test("the deploy role may only assume CDK bootstrap deploy/file-publishing/lookup roles, in the primary region, and nothing else", () => {
  const template = synthTemplate();

  const policies = template.findResources("AWS::IAM::Policy", {
    Properties: Match.objectLike({
      PolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          Match.objectLike({ Action: "sts:AssumeRole" }),
        ]),
      }),
    }),
  });
  const [policy] = Object.values(policies);
  assert.ok(policy, "expected a policy granting sts:AssumeRole");

  const resources = policy.Properties.PolicyDocument.Statement.flatMap(
    (statement: { Resource: string | string[] }) =>
      Array.isArray(statement.Resource)
        ? statement.Resource
        : [statement.Resource],
  ) as string[];

  const expectedRoles = ["deploy-role", "file-publishing-role", "lookup-role"];
  const expected = expectedRoles.map(
    (role) =>
      `arn:aws:iam::123456789012:role/cdk-hnb659fds-${role}-123456789012-ap-northeast-1`,
  );

  assert.deepEqual(new Set(resources), new Set(expected));

  // cfn-exec-role and image-publishing-role must never be assumable directly
  // by GitHub Actions - deploy-role already assumes cfn-exec-role
  // internally, and image-publishing-role is unused (no Docker assets here).
  for (const excluded of ["cfn-exec-role", "image-publishing-role"]) {
    assert.ok(
      !resources.some((arn) => arn.includes(excluded)),
      `${excluded} must not be in the AssumeRole allow-list`,
    );
  }
});

test("outputs the deploy role's ARN", () => {
  const template = synthTemplate();

  template.hasOutput("DeployRoleArn", {});
});

test("only ci.yml carries the workflow name the deploy role trusts", () => {
  const dir = join(__dirname, "../../.github/workflows");
  const trusted = readdirSync(dir).filter((file) =>
    readFileSync(join(dir, file), "utf8")
      .split("\n")
      .includes(`name: ${GITHUB_DEPLOY_WORKFLOW}`),
  );
  assert.deepEqual(trusted, ["ci.yml"]);
});
