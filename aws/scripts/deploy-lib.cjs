// Decisions shared by deploy.cjs and deploy.js, kept free of AWS calls so they
// can be unit-tested (tests/aws/deploy-lib.test.ts).

// The region the removed aws/deploy.sh always deployed to.
const LEGACY_REGION = "us-east-1";

/**
 * Which MCP auth token the Lambda should end up with.
 *   exported   - process.env.MCP_AUTH_TOKEN, if any
 *   existing   - the env variables on the deployed Lambda, or null if there is none
 *   generate   - () => a new random token
 * An exported token wins; otherwise a redeploy keeps the token already on the
 * Lambda (so it never silently rotates and strands clients); otherwise a new
 * one is generated.
 */
function chooseAuthToken(exported, existing, generate) {
  if (exported) return { token: exported, source: "provided" };
  const current = existing && existing.MCP_AUTH_TOKEN;
  if (current && current.length >= 32) return { token: current, source: "kept" };
  return { token: generate(), source: "generated" };
}

/**
 * The Lambda's environment for this deploy. UpdateFunctionConfiguration
 * replaces the whole variable set, so anything not carried over is deleted:
 * start from what is already there, and only overwrite the TeamSnap client
 * credentials when they are exported in this shell. A redeploy with nothing
 * exported must not blank them.
 */
function lambdaEnvironment({ existing, env, tableName, token }) {
  const variables = { ...(existing || {}) };
  variables.DYNAMODB_TABLE = tableName;
  variables.MCP_AUTH_TOKEN = token;
  for (const name of ["TEAMSNAP_CLIENT_ID", "TEAMSNAP_CLIENT_SECRET"]) {
    if (env[name]) variables[name] = env[name];
    else if (!variables[name]) variables[name] = "";
  }
  const missing = ["TEAMSNAP_CLIENT_ID", "TEAMSNAP_CLIENT_SECRET"].filter((name) => !variables[name]);
  return { variables, missing };
}

/**
 * Lines to print about the token. Called as soon as the token is on the
 * Lambda, not at the end of the deploy: if a later step fails, a generated
 * token must already have been shown.
 */
function authTokenMessage(authToken, isTTY) {
  if (authToken.source === "provided") {
    return ["🔑 MCP auth token: using the MCP_AUTH_TOKEN you provided."];
  }
  if (authToken.source === "kept") {
    return [
      "🔑 MCP auth token: unchanged (kept the token already on the Lambda).",
      "   If you no longer have it, read MCP_AUTH_TOKEN from the Lambda's configuration.",
      "   To rotate it, export a new MCP_AUTH_TOKEN and deploy again.",
    ];
  }
  if (isTTY) {
    return ["🔑 MCP auth token (generated, shown once; save it now):", `   ${authToken.token}`];
  }
  // Not a terminal: this output is probably being captured in a build log,
  // so don't write a full-access credential into it.
  return [
    "🔑 MCP auth token: generated, but not printed because output is not a terminal.",
    "   Read MCP_AUTH_TOKEN from the Lambda's configuration, or export one and deploy again.",
  ];
}

module.exports = { LEGACY_REGION, chooseAuthToken, lambdaEnvironment, authTokenMessage };
