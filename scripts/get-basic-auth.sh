#!/usr/bin/env bash
# Retrieves the currently deployed Basic Auth credentials by reading them
# back out of the live CloudFront Function (see README "Basic認証の資格情報
# を確認する"). There is no other way to recover them - they are never
# stored anywhere in plaintext (not in this repo, not in Secrets, which are
# write-only).
set -euo pipefail

FUNCTION_NAME="pdf-archive-basic-auth"

usage() {
  cat <<'USAGE'
使い方:
  scripts/get-basic-auth.sh

現在デプロイされているBasic認証の資格情報を取得し、以下の形式で標準出力に出す。

  export BASIC_AUTH_USER="..."
  export BASIC_AUTH_PASSWORD="..."

シェルにそのまま反映したい場合:
  eval "$(scripts/get-basic-auth.sh)"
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

scratch_dir=$(mktemp -d)
trap 'rm -rf "$scratch_dir"' EXIT

code_file="$scratch_dir/basic-auth-function.js"
if ! aws cloudfront get-function \
  --name "$FUNCTION_NAME" \
  --stage LIVE \
  "$code_file" >/dev/null 2>"$scratch_dir/get-function-error.log"; then
  cat "$scratch_dir/get-function-error.log" >&2
  fail "CloudFront Functionのコード取得に失敗しました" 1
fi

b64_value=$(grep -o 'expectedCredentials = "[^"]*"' "$code_file" | sed 's/.*"\(.*\)"/\1/')
if [ -z "$b64_value" ]; then
  fail "コード内にexpectedCredentialsが見つかりませんでした(Functionの実装が変わった可能性があります)" 2
fi

decoded=$(echo "$b64_value" | base64 -d)
user="${decoded%%:*}"
password="${decoded#*:}"

# %q shell-escapes the value so this is safe to eval even if the credential
# contains quotes, `$`, backticks, etc. (unescaped interpolation here would
# let such a credential break out of the quotes and inject shell commands
# into whatever runs `eval "$(./get-basic-auth.sh)"`).
printf 'export BASIC_AUTH_USER=%q\n' "$user"
printf 'export BASIC_AUTH_PASSWORD=%q\n' "$password"
