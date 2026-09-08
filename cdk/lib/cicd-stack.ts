import { CfnOutput, Stack, type StackProps } from "aws-cdk-lib";
import {
  Effect,
  OidcProviderNative,
  OpenIdConnectPrincipal,
  PolicyStatement,
  Role,
} from "aws-cdk-lib/aws-iam";
import type { Construct } from "constructs";
import { CERTIFICATE_REGION, NAMING_PREFIX, PRIMARY_REGION } from "./config";

// See docs/cd-design.md for the design behind this stack.
const GITHUB_REPO = "ot-nemoto/xxxapp";
const GITHUB_REF = "refs/heads/develop";

// CDK bootstrap's own execution roles already hold the permissions `cdk
// deploy` actually needs; this stack only needs to let GitHub Actions assume
// them, not duplicate their permissions here (see docs/cd-design.md section 2).
const ASSUMABLE_BOOTSTRAP_ROLES = [
  "deploy-role",
  "file-publishing-role",
  "lookup-role",
];

export class CicdStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    const provider = new OidcProviderNative(this, "GitHubOidcProvider", {
      url: "https://token.actions.githubusercontent.com",
      clientIds: ["sts.amazonaws.com"],
    });

    const deployRole = new Role(this, "GitHubActionsDeployRole", {
      roleName: `${NAMING_PREFIX}-github-actions-deploy`,
      // Restricted to this repo's develop branch: covers both a push to
      // develop and a workflow_dispatch run started from develop, but not
      // pull_request runs (whose sub claim has no ref) or any other branch.
      assumedBy: new OpenIdConnectPrincipal(provider, {
        StringEquals: {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
        },
        StringLike: {
          "token.actions.githubusercontent.com:sub": `repo:${GITHUB_REPO}:ref:${GITHUB_REF}`,
        },
      }),
    });

    for (const region of [PRIMARY_REGION, CERTIFICATE_REGION]) {
      deployRole.addToPolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["sts:AssumeRole"],
          resources: ASSUMABLE_BOOTSTRAP_ROLES.map(
            (role) =>
              `arn:aws:iam::${this.account}:role/cdk-hnb659fds-${role}-${this.account}-${region}`,
          ),
        }),
      );
    }

    new CfnOutput(this, "DeployRoleArn", {
      value: deployRole.roleArn,
      description:
        "Set this as the AWS_DEPLOY_ROLE_ARN repository variable in GitHub Actions",
    });
  }
}
