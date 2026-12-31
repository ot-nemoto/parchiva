import { Aws, CfnOutput, Duration, Stack, type StackProps } from "aws-cdk-lib";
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
// "ot-nemoto/parchiva" as GitHub's own docs examples show. Confirmed by
// reading the actual rejected AssumeRoleWithWebIdentity call in CloudTrail
// during the first real deploy attempt, and cross-checked against
// `gh api repos/ot-nemoto/parchiva --jq '{owner_id: .owner.id, repo_id: .id}'`
// (41175383 / 1358757701). The IDs survive a rename, but the names next to
// them are matched too: before renaming the repo, deploy this stack with
// both the old and new names allowed, or every deploy will be rejected.
export const GITHUB_REPO = "ot-nemoto@41175383/parchiva@1358757701";
export const GITHUB_REF = "refs/heads/develop";
// GitHub Environment the deploy job will run in (issue #163).
export const GITHUB_ENVIRONMENT = "develop";
// `name:` of the only workflow allowed to deploy (.github/workflows/ci.yml).
export const GITHUB_DEPLOY_WORKFLOW = "CI";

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
    // role's ARN is copied out-of-band into a GitHub repo secret, not an
    // Fn::ImportValue), so an accidental `cdk destroy`/wrong-stack deploy
    // would otherwise delete it silently - breaking every subsequent
    // automated deploy until someone notices and manually restores it.
    super(scope, id, { ...props, terminationProtection: true });

    // Referenced, not created: an AWS account can only have one provider per
    // URL, and other projects' deploy roles in this account trust the same
    // one, so no single project's stack should be able to delete it.
    const provider = OidcProviderNative.fromOidcProviderArn(
      this,
      "GitHubOidcProvider",
      `arn:${Aws.PARTITION}:iam::${this.account}:oidc-provider/token.actions.githubusercontent.com`,
    );

    const deployRole = new Role(this, "GitHubActionsDeployRole", {
      roleName: `${NAMING_PREFIX}-github-actions-deploy`,
      // Restricted to this repo's develop branch: covers both a push to
      // develop and a workflow_dispatch run started from develop, but not
      // pull_request runs (whose sub claim has no ref) or any other branch.
      // The branch alone is not enough: claude.yml also runs on develop with
      // id-token: write, so the workflow name is checked as well.
      //
      // Both sub formats are allowed while the deploy job moves to a GitHub
      // Environment (issue #163): a job with `environment:` gets a sub with
      // the environment's name in place of the ref. That form no longer says
      // which branch ran, so the environment itself must be limited to
      // develop in GitHub's settings. Drop the ref form after the move.
      assumedBy: new OpenIdConnectPrincipal(provider, {
        StringEquals: {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          "token.actions.githubusercontent.com:workflow":
            GITHUB_DEPLOY_WORKFLOW,
        },
        StringLike: {
          "token.actions.githubusercontent.com:sub": [
            `repo:${GITHUB_REPO}:ref:${GITHUB_REF}`,
            `repo:${GITHUB_REPO}:environment:${GITHUB_ENVIRONMENT}`,
          ],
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
        "Set this as the AWS_DEPLOY_ROLE_ARN repository secret in GitHub Actions",
    });
  }
}
