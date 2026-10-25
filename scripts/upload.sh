#!/usr/bin/env bash
# See docs/upload-script-design.md for the design behind this script.
set -euo pipefail

FUNCTION_NAME="pdf-archive-issue-upload-url"
STACK_NAME="pdf-archive-stack"
POLL_ATTEMPTS=30
POLL_INTERVAL_SECONDS=1

usage() {
  cat <<'USAGE'
使い方:
  scripts/upload.sh <PDFファイルパス> --title <タイトル> [--category <値>] [--tag <値>]... [--description <値>] [--published-date <YYYY-MM-DD>]

例:
  scripts/upload.sh ./report.pdf --title "2026年度 予算計画" --category 経理 --tag 重要 --tag 2026年度 --description "第3四半期の実績を含む" --published-date 2026-09-01
USAGE
}

fail() {
  echo "エラー: $1" >&2
  exit "$2"
}

pdf_path=""
title=""
category=""
description=""
published_date=""
tags=()

require_value() {
  # $1: フラグ名(エラー表示用) $2: 渡された引数の個数($#)
  if [ "$2" -lt 2 ]; then
    usage >&2
    fail "$1 には値の指定が必要です" 1
  fi
}

while [ $# -gt 0 ]; do
  case "$1" in
    --title)
      require_value "$1" "$#"
      title="$2"
      shift 2
      ;;
    --category)
      require_value "$1" "$#"
      category="$2"
      shift 2
      ;;
    --tag)
      require_value "$1" "$#"
      tags+=("$2")
      shift 2
      ;;
    --description)
      require_value "$1" "$#"
      description="$2"
      shift 2
      ;;
    --published-date)
      require_value "$1" "$#"
      published_date="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --*)
      usage >&2
      fail "不明な引数: $1" 1
      ;;
    *)
      if [ -n "$pdf_path" ]; then
        usage >&2
        fail "PDFファイルパスは1つのみ指定してください" 1
      fi
      pdf_path="$1"
      shift
      ;;
  esac
done

if [ -z "$pdf_path" ] || [ ! -f "$pdf_path" ]; then
  usage >&2
  fail "PDFファイルパスを指定してください(存在するファイルであること)" 1
fi
if [ -z "$title" ]; then
  usage >&2
  fail "--title は必須です" 1
fi

scratch_dir=$(mktemp -d)
trap 'rm -rf "$scratch_dir"' EXIT

# --- attributes / body / payload の構築 ---

attributes_json="{}"
if [ -n "$category" ]; then
  attributes_json=$(jq -n --argjson base "$attributes_json" --arg v "$category" '$base + {category: $v}')
fi
if [ "${#tags[@]}" -gt 0 ]; then
  tags_json=$(jq -n --args '$ARGS.positional' "${tags[@]}")
  attributes_json=$(jq -n --argjson base "$attributes_json" --argjson tags "$tags_json" '$base + {tags: $tags}')
fi
if [ -n "$description" ]; then
  attributes_json=$(jq -n --argjson base "$attributes_json" --arg v "$description" '$base + {description: $v}')
fi
if [ -n "$published_date" ]; then
  attributes_json=$(jq -n --argjson base "$attributes_json" --arg v "$published_date" '$base + {publishedDate: $v}')
fi

body_json=$(jq -n --arg title "$title" --argjson attributes "$attributes_json" '{title: $title, attributes: $attributes}')
payload_json=$(jq -n --arg body "$body_json" '{body: $body, isBase64Encoded: false}')

# --- 1. presigned URL発行 ---

response_file="$scratch_dir/response.json"
if ! aws lambda invoke \
  --function-name "$FUNCTION_NAME" \
  --cli-binary-format raw-in-base64-out \
  --payload "$payload_json" \
  "$response_file" >/dev/null 2>"$scratch_dir/invoke-error.log"; then
  cat "$scratch_dir/invoke-error.log" >&2
  fail "presigned URLの発行に失敗しました($FUNCTION_NAME の呼び出し自体が失敗)" 2
fi

status=$(jq -r '.statusCode // empty' "$response_file")
if [ "$status" != "200" ]; then
  # 通常はLambdaハンドラ自身が返す {statusCode, body} だが、ハンドラに到達する前の
  # ランタイムエラー(コールドスタート失敗など)は .body を持たない別形状になりうるため、
  # try で吸収して両方のケースに対応する。
  message=$(jq -r 'try (.body | fromjson | .message) catch empty // .errorMessage // "unknown error"' "$response_file" 2>/dev/null || echo "unknown error")
  fail "presigned URLの発行に失敗しました ($message)" 2
fi

id=$(jq -r '.body | fromjson | .id' "$response_file")
key=$(jq -r '.body | fromjson | .key' "$response_file")
upload_url=$(jq -r '.body | fromjson | .uploadUrl' "$response_file")

# --- 2. PDFアップロード ---

if ! http_code=$(curl -sS -o /dev/null -w "%{http_code}" -T "$pdf_path" -H "Content-Type: application/pdf" "$upload_url"); then
  fail "アップロードに失敗しました(curlが接続できませんでした)" 3
fi
case "$http_code" in
  2??) ;;
  *) fail "アップロードに失敗しました(HTTP $http_code)" 3 ;;
esac

# --- 3. confirmed になるまでポーリング確認(CLIベース。失敗しても致命的エラーにはしない) ---

confirmed=false
manifest_file="$scratch_dir/manifest.json"
if data_bucket=$(aws s3api list-buckets --query "Buckets[?starts_with(Name, 'pdf-archive-data-')].Name" --output text 2>/dev/null) && [ -n "$data_bucket" ]; then
  for _ in $(seq 1 "$POLL_ATTEMPTS"); do
    if aws s3api get-object --bucket "$data_bucket" --key manifest.json "$manifest_file" >/dev/null 2>&1; then
      entry_status=$(jq -r --arg id "$id" '.items[] | select(.id == $id) | .status // empty' "$manifest_file" 2>/dev/null || echo "")
      if [ "$entry_status" = "confirmed" ]; then
        confirmed=true
        break
      fi
    fi
    sleep "$POLL_INTERVAL_SECONDS"
  done
fi

# --- 結果表示 ---

# サイトのドメイン(CloudFrontのデフォルトドメイン)はスタック出力から取得する。
# アップロード自体は成功しているので、取得できなくても失敗扱いにはしない。
if site_domain=$(aws cloudformation describe-stacks --stack-name "$STACK_NAME" \
  --query "Stacks[0].Outputs[?OutputKey=='DistributionDomainName'].OutputValue" \
  --output text 2>/dev/null) && [ -n "$site_domain" ] && [ "$site_domain" != "None" ]; then
  download_url="https://${site_domain}/${key}"
else
  download_url="(ドメインを取得できませんでした) /${key}"
fi

echo "アップロード成功"
echo "  id: $id"
echo "  ダウンロードURL: $download_url"
if [ "$confirmed" = "true" ]; then
  echo "  状態: confirmed"
else
  echo "  状態: 反映待ちの可能性があります。後ほど手動で確認してください。"
fi
