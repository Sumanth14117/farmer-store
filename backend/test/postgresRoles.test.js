"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  provisionPostgresRoles,
  verifyPostgresRoles,
  buildRoleConnectionUrl,
} = require("../scripts/postgres-roles.cjs");

const ADMIN_URL = "postgresql://admin:admin-secret@db.example.test:5432/farmer_store?application_name=farmer-store";
const MIGRATOR_ROLE = "farmer_store_migrator";
const RUNTIME_ROLE = "farmer_store_runtime";

function createFakeCluster(options = {}) {
  const events = [];
  const queries = { admin: [], migrator: [] };
  const roles = new Map();
  const connectedClients = [];
  let migratorFailuresRemaining = options.migratorFailureCount || 0;
  let adminQueryFailure = options.adminQueryFailure || null;

  const migratorRole = options.migratorRole || MIGRATOR_ROLE;
  const runtimeRole = options.runtimeRole || RUNTIME_ROLE;
  const adminMemberOf = new Set(options.adminMemberOf || []);

  function isMemberOfRole(currentUser, targetRole) {
    if (currentUser === targetRole) return true;
    if (currentUser === "admin") return adminMemberOf.has(targetRole);
    return false;
  }

  function createClient(config) {
    const parsed = new URL(config.connectionString);
    const username = decodeURIComponent(parsed.username);
    const password = decodeURIComponent(parsed.password);
    const kind = username === migratorRole || username === runtimeRole ? "migrator" : "admin";
    const clientState = {
      kind,
      username,
      password,
      connected: false,
      ended: false,
      inTransaction: false,
    };

    const client = {
      async connect() {
        if (kind === "admin" && options.adminConnectionError) {
          throw options.adminConnectionError;
        }
        if (kind === "migrator" && options.migratorConnectionError) {
          throw options.migratorConnectionError;
        }
        clientState.connected = true;
        events.push({ type: "connect", kind, username });
      },
      async end() {
        clientState.ended = true;
        events.push({ type: "end", kind, username });
      },
      async query(sql, params) {
        const text = String(sql);
        queries[kind].push(text);
        events.push({ type: "query", kind, username, sql: text });

        const trimmed = text.trim();
        const normalized = trimmed.replace(/\s+/g, " ").toUpperCase();
        if (normalized === "BEGIN") {
          clientState.inTransaction = true;
          return { rows: [] };
        }
        if (normalized === "COMMIT") {
          clientState.inTransaction = false;
          return { rows: [] };
        }
        if (normalized === "ROLLBACK") {
          clientState.inTransaction = false;
          return { rows: [] };
        }

        // PostgreSQL rejects ALTER DEFAULT PRIVILEGES FOR ROLE unless the
        // session role is the target role or a member of it. A Neon
        // administrator is not a member of application roles.
        const defaultPrivileges = /^ALTER DEFAULT PRIVILEGES FOR ROLE "?([A-Za-z_][A-Za-z0-9_]*)"?/i.exec(trimmed);
        if (defaultPrivileges) {
          const targetRole = defaultPrivileges[1];
          if (!isMemberOfRole(username, targetRole)) {
            const error = new Error("permission denied to change default privileges");
            error.code = "42501";
            throw error;
          }
          events.push({ type: "default-privileges", kind, targetRole });
        }

        if (kind === "admin" && adminQueryFailure && adminQueryFailure.test(text)) {
          const error = new Error("simulated administrator permission failure");
          error.code = "42501";
          throw error;
        }
        if (kind === "migrator" && options.migratorFailurePattern && options.migratorFailurePattern.test(text) && migratorFailuresRemaining > 0) {
          migratorFailuresRemaining -= 1;
          const error = new Error("simulated migrator failure");
          error.code = "XX000";
          throw error;
        }

        if (normalized.startsWith("SELECT CURRENT_USER")) {
          return { rows: [{ role: username }] };
        }
        if (normalized.startsWith("SELECT 1 FROM PG_ROLES")) {
          return { rows: roles.has(params[0]) ? [{ "?column?": 1 }] : [] };
        }
        if (normalized.startsWith("CREATE ROLE")) {
          const match = /^CREATE ROLE "([^"]+)"/i.exec(trimmed);
          roles.set(match[1], true);
          return { rows: [] };
        }
        if (normalized.startsWith("ALTER ROLE")) {
          return { rows: [] };
        }
        if (normalized.startsWith("SELECT CURRENT_DATABASE")) {
          return { rows: [{ name: "farmer_store" }] };
        }
        return { rows: [] };
      },
    };
    clientState.client = client;
    connectedClients.push(clientState);
    return client;
  }

  return {
    createClient,
    events,
    queries,
    roles,
    connectedClients,
  };
}

test("regression: administrator that is not a member cannot alter migrator default privileges, and provisioning uses the migrator session instead", async () => {
  const cluster = createFakeCluster();
  const adminClient = cluster.createClient({ connectionString: ADMIN_URL });
  await adminClient.connect();
  await assert.rejects(
    () => adminClient.query(`ALTER DEFAULT PRIVILEGES FOR ROLE "${MIGRATOR_ROLE}" IN SCHEMA "public" GRANT SELECT ON TABLES TO "${RUNTIME_ROLE}"`),
    (error) => error.code === "42501" && /permission denied to change default privileges/.test(error.message)
  );

  const secondCluster = createFakeCluster();
  const result = await provisionPostgresRoles({
    adminUrl: ADMIN_URL,
    migratorPassword: "migrator:p@ss/word?#",
    runtimePassword: "runtime-secret-value",
    createClient: secondCluster.createClient,
  });
  assert.deepEqual(result, {
    migratorRole: MIGRATOR_ROLE,
    runtimeRole: RUNTIME_ROLE,
    schema: "public",
  });

  const adminDefaultPrivileges = secondCluster.queries.admin.filter((sql) => /ALTER DEFAULT PRIVILEGES/i.test(sql));
  assert.deepEqual(adminDefaultPrivileges, [], "the administrator session must not change migrator default privileges");
  assert.equal(
    secondCluster.queries.admin.some((sql) => /ON ALL (TABLES|SEQUENCES|FUNCTIONS)/i.test(sql)),
    false,
    "object grants on migrator-owned objects must not run in the administrator session"
  );

  const migratorDefaultPrivileges = secondCluster.queries.migrator.filter((sql) => /ALTER DEFAULT PRIVILEGES/i.test(sql));
  assert.equal(migratorDefaultPrivileges.length, 4);
  assert.ok(migratorDefaultPrivileges.some((sql) => sql.includes("GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES")));
  assert.ok(migratorDefaultPrivileges.some((sql) => sql.includes("GRANT USAGE, SELECT ON SEQUENCES")));
  assert.ok(migratorDefaultPrivileges.some((sql) => sql.includes("GRANT EXECUTE ON FUNCTIONS")));
  assert.ok(migratorDefaultPrivileges.some((sql) => sql.includes("REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC")));
  assert.equal(
    secondCluster.queries.migrator.some((sql) => /ALTER DEFAULT PRIVILEGES FOR ROLE "farmer_store_migrator"/.test(sql)),
    true
  );

  const adminSession = secondCluster.connectedClients.find((entry) => entry.kind === "admin");
  const migratorSession = secondCluster.connectedClients.find((entry) => entry.kind === "migrator");
  assert.equal(adminSession.username, "admin");
  assert.equal(migratorSession.username, MIGRATOR_ROLE);
  assert.equal(migratorSession.password, "migrator:p@ss/word?#");

  const adminCommitIndex = secondCluster.events.findIndex((entry) => entry.kind === "admin" && /^COMMIT$/i.test(entry.sql || ""));
  const migratorConnectIndex = secondCluster.events.findIndex((entry) => entry.type === "connect" && entry.kind === "migrator");
  assert.ok(adminCommitIndex >= 0);
  assert.ok(migratorConnectIndex > adminCommitIndex, "the migrator session starts only after the administrator transaction commits");
  assert.ok(secondCluster.queries.migrator.some((sql) => /^\s*BEGIN\s*$/i.test(sql)));
  assert.ok(secondCluster.queries.migrator.some((sql) => /^\s*COMMIT\s*$/i.test(sql)));
  assert.ok(secondCluster.connectedClients.every((entry) => entry.ended));
});

test("provisioning creates least-privilege roles and preserves runtime migration-history restrictions", async () => {
  const cluster = createFakeCluster();
  await provisionPostgresRoles({
    adminUrl: ADMIN_URL,
    migratorPassword: "migrator-secret",
    runtimePassword: "runtime-secret",
    createClient: cluster.createClient,
  });

  const adminQueries = cluster.queries.admin.join("\n");
  assert.match(adminQueries, /CREATE ROLE "farmer_store_migrator" WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION/);
  assert.match(adminQueries, /CREATE ROLE "farmer_store_runtime" WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION/);
  assert.match(adminQueries, /GRANT CREATE ON DATABASE "farmer_store" TO "farmer_store_migrator"/);
  assert.match(adminQueries, /REVOKE CREATE ON DATABASE "farmer_store" FROM "farmer_store_runtime"/);
  assert.match(adminQueries, /REVOKE CREATE ON SCHEMA "public" FROM "farmer_store_runtime"/);
  assert.doesNotMatch(adminQueries, /GRANT (SUPERUSER|CREATEDB|CREATEROLE)|ALTER ROLE .* SUPERUSER/i);

  const migratorQueries = cluster.queries.migrator.join("\n");
  assert.match(migratorQueries, /GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I\.%I TO %I/);
  assert.match(migratorQueries, /table_name <> 'postgres_schema_migrations'/);
  assert.match(migratorQueries, /REVOKE ALL ON TABLE %I\.%I FROM %I/);
  assert.match(migratorQueries, /GRANT SELECT ON TABLE %I\.%I TO %I/);
  assert.match(migratorQueries, /GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA "public" TO "farmer_store_runtime"/);
  assert.match(migratorQueries, /GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA "public" TO "farmer_store_runtime"/);
  assert.match(migratorQueries, /REVOKE ALL ON FUNCTION/);
});

test("provisioning rolls back migrator changes on failure and safely retries after partial failure", async () => {
  const cluster = createFakeCluster({
    migratorFailurePattern: /ALTER DEFAULT PRIVILEGES/i,
    migratorFailureCount: 1,
  });
  await assert.rejects(
    () => provisionPostgresRoles({
      adminUrl: ADMIN_URL,
      migratorPassword: "migrator-secret",
      runtimePassword: "runtime-secret",
      createClient: cluster.createClient,
    }),
    (error) => error.code === "XX000"
  );

  const migratorQueries = cluster.queries.migrator;
  assert.ok(migratorQueries.some((sql) => /^\s*ROLLBACK\s*$/i.test(sql)));
  assert.equal(migratorQueries.some((sql) => /^\s*COMMIT\s*$/i.test(sql)), false);
  assert.ok(cluster.connectedClients.every((entry) => entry.ended));

  const result = await provisionPostgresRoles({
    adminUrl: ADMIN_URL,
    migratorPassword: "migrator-secret",
    runtimePassword: "runtime-secret",
    createClient: cluster.createClient,
  });
  assert.equal(result.migratorRole, MIGRATOR_ROLE);
  assert.equal(cluster.queries.admin.filter((sql) => /ALTER DEFAULT PRIVILEGES/i.test(sql)).length, 0);
  assert.ok(cluster.queries.admin.some((sql) => /^ALTER ROLE\b/i.test(sql.trim())), "retry updates existing roles idempotently");
  assert.equal(cluster.queries.migrator.filter((sql) => /^\s*ROLLBACK\s*$/i.test(sql)).length, 1);
  assert.equal(cluster.queries.migrator.filter((sql) => /^\s*COMMIT\s*$/i.test(sql)).length, 1);
  assert.equal(
    cluster.events.filter((entry) => entry.type === "default-privileges" && entry.kind === "migrator").length,
    5,
    "the failed attempt plus four successful default privilege statements ran as the migrator"
  );
});

test("administrator transaction rollback avoids starting the migrator session", async () => {
  const cluster = createFakeCluster({ adminQueryFailure: /GRANT USAGE, CREATE ON SCHEMA/i });
  await assert.rejects(
    () => provisionPostgresRoles({
      adminUrl: ADMIN_URL,
      migratorPassword: "migrator-secret",
      runtimePassword: "runtime-secret",
      createClient: cluster.createClient,
    }),
    (error) => error.code === "42501"
  );
  assert.ok(cluster.queries.admin.some((sql) => /^\s*ROLLBACK\s*$/i.test(sql)));
  assert.equal(cluster.connectedClients.some((entry) => entry.kind === "migrator"), false);
  assert.ok(cluster.connectedClients.every((entry) => entry.ended));
});

test("migrator connection failures use a safe error and never expose credentials", async () => {
  const cluster = createFakeCluster({ migratorConnectionError: Object.assign(new Error("connect failed"), { code: "28000" }) });
  await assert.rejects(
    () => provisionPostgresRoles({
      adminUrl: ADMIN_URL,
      migratorPassword: "secret-migrator-password",
      runtimePassword: "secret-runtime-password",
      createClient: cluster.createClient,
    }),
    (error) => {
      assert.equal(error.code, "MIGRATOR_CONNECTION_FAILED");
      assert.equal(error.message.includes("secret-migrator-password"), false);
      assert.equal(error.message.includes("secret-runtime-password"), false);
      assert.match(error.message, /\(28000\)/);
      return true;
    }
  );
});

test("buildRoleConnectionUrl preserves connection options and encodes role credentials", () => {
  const url = buildRoleConnectionUrl(ADMIN_URL, MIGRATOR_ROLE, "p@ss:/?#");
  const parsed = new URL(url);
  assert.equal(parsed.protocol, "postgresql:");
  assert.equal(parsed.username, MIGRATOR_ROLE);
  assert.equal(decodeURIComponent(parsed.password), "p@ss:/?#");
  assert.equal(parsed.hostname, "db.example.test");
  assert.equal(parsed.port, "5432");
  assert.equal(parsed.pathname, "/farmer_store");
  assert.equal(parsed.searchParams.get("application_name"), "farmer-store");
});

function createVerifyFake(options = {}) {
  const globalFunctionDefaultCount = options.globalFunctionDefaultCount ?? 1;
  const globalPublicExecuteCount = options.globalPublicExecuteCount ?? 0;
  const defaultRows = options.defaultRows || [
    { objtype: "r", grants: [`${RUNTIME_ROLE}:SELECT`, `${RUNTIME_ROLE}:INSERT`, `${RUNTIME_ROLE}:UPDATE`, `${RUNTIME_ROLE}:DELETE`] },
    { objtype: "S", grants: [`${RUNTIME_ROLE}:USAGE`, `${RUNTIME_ROLE}:SELECT`] },
    { objtype: "f", grants: [`${RUNTIME_ROLE}:EXECUTE`] },
  ];
  const client = {
    async connect() {},
    async end() {},
    async query(sql) {
      const text = String(sql);
      if (/FROM pg_roles WHERE rolname = ANY/i.test(text)) {
        return {
          rows: [
            { rolname: MIGRATOR_ROLE, rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolcanlogin: true, rolreplication: false },
            { rolname: RUNTIME_ROLE, rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolcanlogin: true, rolreplication: false },
          ],
        };
      }
      if (/AS public_execute|AS n\s+FROM pg_proc p/i.test(text)) {
        return { rows: [{ n: 0 }] };
      }
      if (/AS runtime_usage/i.test(text)) {
        return {
          rows: [{
            runtime_usage: true,
            runtime_create: false,
            migrator_usage: true,
            migrator_create: true,
            runtime_db_create: false,
            migrator_db_create: true,
          }],
        };
      }
      if (/has_table_privilege\(\$2.*INSERT|tablePrivilege|AND NOT \(/is.test(text) && /count\(\*\)::int AS n/i.test(text) && /information_schema\.tables t/i.test(text) && !/postgres_schema_migrations.*SELECT/i.test(text) && !/table_name = 'postgres_schema_migrations'/i.test(text)) {
        return { rows: [{ n: 0 }] };
      }
      if (/table_schema = \$1 AND table_type = 'BASE TABLE' AND table_name = 'postgres_schema_migrations'/i.test(text)) {
        return { rows: [] };
      }
      if (/AND NOT has_function_privilege/i.test(text)) {
        return { rows: [{ n: 0 }] };
      }
      if (/a\.grantee = 0/i.test(text) && /d\.defaclnamespace = 0/i.test(text) && /d\.defaclobjtype = 'f'/i.test(text)) {
        return { rows: [{ n: globalPublicExecuteCount }] };
      }
      if (/d\.defaclnamespace = 0/i.test(text) && /d\.defaclobjtype = 'f'/i.test(text)) {
        return { rows: [{ n: globalFunctionDefaultCount }] };
      }
      if (/FROM pg_default_acl d/i.test(text)) {
        return { rows: defaultRows };
      }
      if (/SELECT count\(\*\)::int AS n FROM information_schema\.tables WHERE table_schema = \$1/i.test(text)) {
        return { rows: [{ n: 0 }] };
      }
      if (/has_table_privilege.*postgres_schema_migrations/i.test(text)) {
        return { rows: [{ can_select: true, can_insert: false, can_update: false, can_delete: false, can_truncate: false }] };
      }
      return { rows: [] };
    },
  };
  return { async createClient() { return client; } };
}

test("verification accepts complete runtime default privileges and rejects gaps", async () => {
  const ok = await verifyPostgresRoles({
    adminUrl: ADMIN_URL,
    createClient: createVerifyFake().createClient,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.migratorDefaultPrivileges, true);

  await assert.rejects(
    () => verifyPostgresRoles({
      adminUrl: ADMIN_URL,
      createClient: createVerifyFake({ globalFunctionDefaultCount: 0 }).createClient,
    }),
    (error) => error.code === "GLOBAL_DEFAULT_FUNCTION_ACL_MISSING"
  );

  await assert.rejects(
    () => verifyPostgresRoles({
      adminUrl: ADMIN_URL,
      createClient: createVerifyFake({ globalPublicExecuteCount: 1 }).createClient,
    }),
    (error) => error.code === "GLOBAL_DEFAULT_FUNCTION_PUBLIC_EXECUTE"
  );

  await assert.rejects(
    () => verifyPostgresRoles({
      adminUrl: ADMIN_URL,
      createClient: createVerifyFake({
        defaultRows: [
          { objtype: "r", grants: [`${RUNTIME_ROLE}:SELECT`] },
          { objtype: "S", grants: [`${RUNTIME_ROLE}:USAGE`, `${RUNTIME_ROLE}:SELECT`] },
          { objtype: "f", grants: [`${RUNTIME_ROLE}:EXECUTE`] },
        ],
      }).createClient,
    }),
    (error) => error.code === "RUNTIME_DEFAULT_PRIVILEGE"
  );

  await assert.rejects(
    () => verifyPostgresRoles({
      adminUrl: ADMIN_URL,
      createClient: createVerifyFake({
        defaultRows: [
          { objtype: "r", grants: [`${RUNTIME_ROLE}:SELECT`, `${RUNTIME_ROLE}:INSERT`, `${RUNTIME_ROLE}:UPDATE`, `${RUNTIME_ROLE}:DELETE`] },
          { objtype: "S", grants: [`${RUNTIME_ROLE}:USAGE`, `${RUNTIME_ROLE}:SELECT`] },
          { objtype: "f", grants: [`${RUNTIME_ROLE}:EXECUTE`, "PUBLIC:EXECUTE"] },
        ],
      }).createClient,
    }),
    (error) => error.code === "PUBLIC_DEFAULT_FUNCTION_EXECUTE"
  );
});
