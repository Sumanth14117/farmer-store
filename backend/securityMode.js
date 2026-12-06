"use strict";

function validateSecurityMode(env = process.env) {
  const nodeEnv = env.NODE_ENV || "development";
  const deploymentEnv = env.DEPLOYMENT_ENV || nodeEnv;
  const bypass = env.M3_TEST_SECURITY_BYPASS ?? "false";
  if (!new Set(["development", "test", "staging", "production"]).has(deploymentEnv)) {
    throw new Error("DEPLOYMENT_ENV must be development, test, staging, or production");
  }
  if (nodeEnv === "test" && deploymentEnv !== "test") {
    throw new Error("NODE_ENV=test requires DEPLOYMENT_ENV=test");
  }
  if (deploymentEnv === "test" && nodeEnv !== "test") {
    throw new Error("DEPLOYMENT_ENV=test requires NODE_ENV=test");
  }
  if (!["true", "false"].includes(bypass)) throw new Error("M3_TEST_SECURITY_BYPASS must be true or false");
  if (deploymentEnv === "production" && nodeEnv === "test") {
    throw new Error("Production deployment cannot start with NODE_ENV=test");
  }
  if (deploymentEnv === "production" && bypass === "true") {
    throw new Error("M3_TEST_SECURITY_BYPASS is prohibited in production");
  }
  if (bypass === "true" && nodeEnv !== "test") {
    throw new Error("M3_TEST_SECURITY_BYPASS is available only with NODE_ENV=test");
  }
  return { nodeEnv, deploymentEnv, testSecurityBypass: nodeEnv === "test" && bypass === "true" && deploymentEnv !== "production" };
}

const mode = validateSecurityMode();
module.exports = { ...mode, validateSecurityMode, testSecurityBypassEnabled: () => mode.testSecurityBypass };
