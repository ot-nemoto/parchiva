#!/usr/bin/env bash
# Updates the Basic Auth credentials and redeploys via the normal GitHub
# Actions pipeline (see README "デプロイする"). Does not run `cdk deploy`
# locally - it updates the secrets the deploy job reads (in the GitHub
# Environment "develop", not the repository-level ones), then
# triggers a workflow_dispatch run of ci.yml on develop and waits for it.
set -euo pipefail

REPO="ot-nemoto/parchiva"
WORKFLOW="ci.yml"
ENVIRONMENT="develop"
POLL_ATTEMPTS=60
POLL_INTERVAL_SECONDS=5

usage() {
  cat <<'USAGE'
使い方:
  scripts/set-basic-auth.sh <新ユーザー名> <新パスワード>

Basic認証の資格情報をGitHubのEnvironment「develop」のSecretsに設定し、GitHub Actions経由で再デプロイする。
完了(またはタイムアウト)まで実行結果を待って表示する。

再デプロイ完了後、古い資格情報は無効になる(ブラウザで再度ログインが必要)。
USAGE
}

fail() {
  echo "エラー: $1" >&2
  exit "$2"
}

case "${1:-}" in
  -h|--help)
    usage
    exit 0
    ;;
esac

if [ $# -ne 2 ]; then
  usage >&2
  fail "新ユーザー名と新パスワードの2つを指定してください" 1
fi
new_user="$1"
new_password="$2"

if [ -z "$new_user" ] || [ -z "$new_password" ]; then
  usage >&2
  fail "ユーザー名・パスワードは空にできません" 1
fi
case "$new_user" in
  *:*)
    usage >&2
    fail "ユーザー名に':'を含めることはできません(Basic認証のuser:pass形式では最初の':'までがユーザー名として解釈されるため)" 1
    ;;
esac

echo "GitHub Secretsを更新しています..."
if ! gh secret set BASIC_AUTH_USER --repo "$REPO" --env "$ENVIRONMENT" --body "$new_user"; then
  fail "BASIC_AUTH_USER の設定に失敗しました" 2
fi
if ! gh secret set BASIC_AUTH_PASSWORD --repo "$REPO" --env "$ENVIRONMENT" --body "$new_password"; then
  fail "BASIC_AUTH_PASSWORD の設定に失敗しました" 2
fi

# --event workflow_dispatch excludes runs from a concurrent push to develop -
# without it, a push landing around the same time could be mistaken for the
# run this script triggers, and its unrelated outcome reported instead.
before_run_id=$(gh run list --repo "$REPO" --workflow "$WORKFLOW" --branch develop --event workflow_dispatch --limit 1 --json databaseId --jq '.[0].databaseId // empty')

echo "再デプロイをトリガーしています..."
if ! gh workflow run "$WORKFLOW" --repo "$REPO" --ref develop; then
  fail "ワークフローのトリガーに失敗しました(GitHub Secretsは更新済みです。手動でworkflow_dispatchを実行してください)" 3
fi

echo "新しい実行を確認しています..."
run_id=""
for _ in $(seq 1 10); do
  candidate=$(gh run list --repo "$REPO" --workflow "$WORKFLOW" --branch develop --event workflow_dispatch --limit 1 --json databaseId --jq '.[0].databaseId // empty')
  if [ -n "$candidate" ] && [ "$candidate" != "$before_run_id" ]; then
    run_id="$candidate"
    break
  fi
  sleep 2
done

if [ -z "$run_id" ]; then
  fail "新しいワークフロー実行を確認できませんでした。GitHub Actionsを直接確認してください: https://github.com/$REPO/actions" 3
fi

echo "実行を待機しています... (https://github.com/$REPO/actions/runs/$run_id)"
status="unknown"
for _ in $(seq 1 "$POLL_ATTEMPTS"); do
  status=$(gh run view "$run_id" --repo "$REPO" --json status --jq '.status')
  [ "$status" = "completed" ] && break
  sleep "$POLL_INTERVAL_SECONDS"
done

if [ "$status" != "completed" ]; then
  echo "タイムアウトしました。GitHub Actionsで手動確認してください: https://github.com/$REPO/actions/runs/$run_id"
  exit 0
fi

# The deploy job's own result, not the run's: a run whose deploy job was
# skipped still concludes as "success" without having changed anything.
conclusion=$(gh run view "$run_id" --repo "$REPO" --json jobs --jq '[.jobs[] | select(.name == "deploy") | .conclusion][0] // "not found"')
if [ "$conclusion" = "success" ]; then
  echo "再デプロイに成功しました。新しい資格情報が有効になっています。"
else
  fail "再デプロイされていません(deployジョブの結果: $conclusion)。https://github.com/$REPO/actions/runs/$run_id を確認してください" 4
fi
