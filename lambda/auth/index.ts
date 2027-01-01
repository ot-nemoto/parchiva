import { CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import { requireEnv } from "../common/env";
import { createHandler } from "./handler";

export const handler = createHandler({
  cognito: new CognitoIdentityProviderClient({}),
  clientId: requireEnv("USER_POOL_CLIENT_ID"),
  clientSecret: requireEnv("USER_POOL_CLIENT_SECRET"),
  adminEmail: requireEnv("ADMIN_EMAIL"),
});
