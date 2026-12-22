"use strict";

const URL_SSL_PARAMETERS = Object.freeze([
  "sslmode",
  "ssl",
  "sslcert",
  "sslkey",
  "sslrootcert",
  "uselibpqcompat",
  "sslnegotiation",
]);

function sslError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * Parse and validate a PostgreSQL TLS mode from an explicit environment variable.
 * Default when unset or blank is verified TLS ("verify-full").
 * Only "verify-full", "true", "disable", and "false" are accepted; insecure or
 * ambiguous modes ("require", "no-verify", "verify-none", "prefer", "allow",
 * "verify-ca", etc.) are rejected.
 */
function parsePostgresSslMode(raw, options = {}) {
  const envName = options.envName || "DATABASE_SSL";
  const invalidCode = options.invalidCode || `${envName}_INVALID`;
  const insecureCode = options.insecureCode || invalidCode;
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return { enabled: true, mode: "verify-full", option: Object.freeze({ rejectUnauthorized: true }) };
  }
  const value = String(raw).trim().toLowerCase();
  if (value === "verify-full" || value === "true") {
    return { enabled: true, mode: "verify-full", option: Object.freeze({ rejectUnauthorized: true }) };
  }
  if (value === "disable" || value === "false") {
    return { enabled: false, mode: "disabled", option: false };
  }
  if (value === "no-verify" || value === "verify-none") {
    throw sslError(
      insecureCode,
      `${envName} must be verify-full, true, disable, or false.`
    );
  }
  throw sslError(
    invalidCode,
    `${envName} must be verify-full, true, disable, or false.`
  );
}

/**
 * Validate a PostgreSQL connection URL without ever echoing it or its credentials.
 * Any SSL query parameter in the URL is rejected outright rather than stripped
 * or merged with the explicit TLS environment variable.
 */
function validatePostgresConnectionUrl(raw, options = {}) {
  const envName = options.envName || "DATABASE_URL";
  const sslEnvName = options.sslEnvName || "DATABASE_SSL";
  const requiredCode = options.requiredCode || `${envName}_REQUIRED`;
  const invalidCode = options.invalidCode || `${envName}_INVALID`;
  const sslParamCode = options.sslParamCode || `${envName}_SSL_PARAMETER`;

  if (typeof raw !== "string" || raw.trim() === "") {
    throw sslError(
      requiredCode,
      options.requiredMessage || `${envName} is required.`
    );
  }

  let parsed;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw sslError(
      invalidCode,
      `${envName} must be a valid postgres:// or postgresql:// URL.`
    );
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw sslError(
      invalidCode,
      `${envName} must be a valid postgres:// or postgresql:// URL.`
    );
  }
  if (!parsed.hostname) {
    throw sslError(
      invalidCode,
      `${envName} must include a PostgreSQL host.`
    );
  }

  for (const name of URL_SSL_PARAMETERS) {
    if (parsed.searchParams.has(name)) {
      throw sslError(
        sslParamCode,
        `Remove SSL query parameters from ${envName} and configure TLS with ${sslEnvName} instead.`
      );
    }
  }

  return parsed.toString();
}

module.exports = {
  URL_SSL_PARAMETERS,
  parsePostgresSslMode,
  validatePostgresConnectionUrl,
};
