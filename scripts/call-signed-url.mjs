#!/usr/bin/env node
// Calls an AWS_IAM-authenticated URL (e.g. a Lambda Function URL) with a
// SigV4-signed request, using the caller's default AWS credential chain.
//
// Usage:
//   node scripts/call-signed-url.mjs <url> [json-body]
//
// Examples:
//   node scripts/call-signed-url.mjs "$FUNCTION_URL" '{"title":"Test PDF"}'
//   node scripts/call-signed-url.mjs "$FUNCTION_URL"   # GET, no body

import { createHash } from "node:crypto";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { SignatureV4 } from "@smithy/signature-v4";

class NodeSha256 {
  #hash = createHash("sha256");
  update(data) {
    this.#hash.update(data);
  }
  digest() {
    return this.#hash.digest();
  }
  reset() {
    this.#hash = createHash("sha256");
  }
}

const [, , urlArg, bodyArg] = process.argv;
if (!urlArg) {
  console.error("Usage: node scripts/call-signed-url.mjs <url> [json-body]");
  process.exit(1);
}

const url = new URL(urlArg);
const region = process.env.AWS_REGION ?? "ap-northeast-1";
const body = bodyArg ?? "";

const signer = new SignatureV4({
  service: "lambda",
  region,
  credentials: defaultProvider(),
  sha256: NodeSha256,
});

const request = {
  method: body ? "POST" : "GET",
  protocol: url.protocol,
  hostname: url.hostname,
  path: url.pathname || "/",
  query: Object.fromEntries(url.searchParams),
  headers: {
    host: url.hostname,
    ...(body ? { "content-type": "application/json" } : {}),
  },
  body: body || undefined,
};

const signed = await signer.sign(request);

const response = await fetch(url, {
  method: signed.method,
  headers: signed.headers,
  body: body || undefined,
});

console.log("status:", response.status);
console.log(await response.text());
