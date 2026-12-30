import { CfnOutput, Duration, Stack, type StackProps } from "aws-cdk-lib";
import {
  Effect,
  OidcProviderNative,
  OpenIdConnectPrincipal,
  PolicyStatement,
  Role,
} from "aws-cdk-lib/aws-iam";
import type { Construct } from "constructs";
import { NAMING_PREFIX, PRIMARY_REGION } from "./config";

// See docs/cd-design.md for the design behind this stack.
//
// GitHub's OIDC token `sub` claim for this repo/account includes the
// immutable numeric owner/repo IDs appended via "@" (hardening against a
// renamed/transferred repo inheriting an old trust relationship), not just
// "ot-nemoto/xxxapp" as GitHub's own docs examples show. Confirmed by
// reading the actual rejected AssumeRoleWithWebIdentity call in CloudTrail
// during the first real deploy attempt, and cross-checked against
// `gh api repos/ot-nemoto/xxxapp --jq '{owner_id: .owner.id, repo_id: .id}'`
// (41175383 / 1358757701). The IDs survive a rename, but the names next to
// them are matched too, so a renamed repo needs its new name listed here.
//
// Both names are trusted while the repo is being renamed from xxxapp to
// parchiva, so deploys keep working on either side of the rename. Drop the
// xxxapp entry once the rename is done.
export const GITHUB_REPOS = [
  "ot-nemoto@41175383/xxxapp@1358757701",
  "ot-nemoto@41175383/parchiva@1358757701",
];
export const GITHUB_REF = "refs/heads/develop";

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
    // Nothing in CloudFormation cross-references this stack (the deploy
    // role's ARN is copied out-of-band into a GitHub repo variable, not an
    // Fn::ImportValue), so an accidental `cdk destroy`/wrong-stack deploy
    // would otherwise delete it silently - breaking every subsequent
    // automated deploy until someone notices and manually restores it.
    super(scope, id, { ...props, terminationProtection: true });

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
          "token.actions.githubusercontent.com:sub": GITHUB_REPOS.map(
            (repo) => `repo:${repo}:ref:${GITHUB_REF}`,
          ),
        },
      }),
      // IAM's own default (1 hour) is what aws-actions/configure-aws-
      // credentials's session actually runs at unless the workflow requests
      // longer, but that request is capped by this role's own max - raising
      // it gives headroom for a slow deploy (e.g. a large CloudFront change)
      // without needing to redeploy this stack first.
      maxSessionDuration: Duration.hours(2),
    });

    deployRole.addToPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["sts:AssumeRole"],
        resources: ASSUMABLE_BOOTSTRAP_ROLES.map(
          (role) =>
            `arn:aws:iam::${this.account}:role/cdk-hnb659fds-${role}-${this.account}-${PRIMARY_REGION}`,
        ),
      }),
    );

    new CfnOutput(this, "DeployRoleArn", {
      value: deployRole.roleArn,
      description:
        "Set this as the AWS_DEPLOY_ROLE_ARN repository variable in GitHub Actions",
    });
  }
}
