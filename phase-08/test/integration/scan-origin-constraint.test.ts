import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { PrismaClient } from "@prisma/client";

// Explicit opt-in: this test creates only a transaction-local temporary table.
// It never applies the migration or writes to CloudPilot application tables.
const databaseUrl = process.env.CLOUDPILOT_SCAN_ORIGIN_CONSTRAINT_TEST_DATABASE_URL;

test("PostgreSQL enforces the pending scan-origin CHECK for every NULL/value combination", {
  skip: !databaseUrl
}, async (t) => {
  let target: URL;
  try { target = new URL(databaseUrl!); } catch { throw new Error("Invalid constraint-test database target."); }
  assert.ok(["postgres:", "postgresql:"].includes(target.protocol), "PostgreSQL is required.");
  assert.ok(["localhost", "127.0.0.1"].includes(target.hostname), "Only the approved loopback target is permitted.");
  assert.equal(target.port || "5432", "56443", "Dedicated isolated constraint-test port 56443 is required; live dev port 5432 is forbidden.");
  assert.equal(target.pathname, "/cloudpilot_scan_origin_test", "Unexpected database name; dedicated isolated database required.");
  assert.equal(target.username, "cloudpilot_migrator", "The dedicated migration role is required.");
  assert.ok(target.search === "" || target.search === "?schema=public", "Only the public schema query parameter is permitted.");
  assert.equal(target.hash, "", "Connection fragments are not permitted.");

  const migration = await readFile(resolve("prisma/migrations/20261112120000_scan_origin_provenance/migration.sql"), "utf8");
  const expression = migration.match(/ADD CONSTRAINT "ck_scans_record_origin"\s+CHECK\s*\(([\s\S]*)\);\s*$/)?.[1];
  assert.ok(expression, "The test must exercise the constraint extracted from the actual migration.");
  const table = `scan_origin_test_${randomUUID().replaceAll("-", "")}`;
  const client = new PrismaClient({ datasources: { db: { url: databaseUrl } }, log: [] });
  const rollback = new Error("Intentional rollback of temporary constraint fixture.");
  try {
    try { await client.$connect(); } catch { throw new Error("Constraint-test database connection failed; details suppressed."); }
    await assert.rejects(client.$transaction(async (tx) => {
      const [identity] = await tx.$queryRaw<Array<{ database: string; role: string; superuser: boolean }>>`
        SELECT current_database() AS database, current_user AS role, rolsuper AS superuser
        FROM pg_catalog.pg_roles WHERE rolname = current_user`;
      assert.deepEqual(identity, { database: "cloudpilot_scan_origin_test", role: "cloudpilot_migrator", superuser: false });
      await tx.$executeRawUnsafe(`CREATE TEMPORARY TABLE "${table}" (
        record_origin TEXT, source_scan_id UUID,
        CONSTRAINT ck_scan_origin_test CHECK (${expression})
      ) ON COMMIT DROP`);

      const origins = [null, "execution", "organization_adoption", "unexpected", "", "EXECUTION", " execution"];
      const sources = [null, "11111111-1111-4111-8111-111111111111"];
      for (const origin of origins) for (const source of sources) {
        const expected = (origin === null && source === null) ||
          (origin === "execution" && source === null) ||
          (origin === "organization_adoption" && source !== null);
        await t.test(`origin=${JSON.stringify(origin)}, source=${source === null ? "NULL" : "UUID"}: ${expected ? "accept" : "reject"}`, async () => {
          await tx.$executeRawUnsafe("SAVEPOINT constraint_case");
          let failureCode: string | undefined;
          try {
            await tx.$executeRawUnsafe(`INSERT INTO pg_temp."${table}" (record_origin, source_scan_id) VALUES ($1, $2::uuid)`, origin, source);
          } catch (error) {
            failureCode = (error as { meta?: { code?: string } }).meta?.code ?? "unexpected_database_error";
          } finally {
            await tx.$executeRawUnsafe("ROLLBACK TO SAVEPOINT constraint_case");
            await tx.$executeRawUnsafe("RELEASE SAVEPOINT constraint_case");
          }
          assert.equal(failureCode, expected ? undefined : "23514", "Expected actual INSERT acceptance or CHECK violation.");
        });
      }
      throw rollback;
    }, { timeout: 30_000 }), (error) => error === rollback);
    const [remaining] = await client.$queryRawUnsafe<Array<{ absent: boolean }>>(
      "SELECT to_regclass($1) IS NULL AS absent", `pg_temp.${table}`);
    assert.equal(remaining.absent, true, "The temporary fixture must be removed by transaction rollback.");
  } finally {
    await client.$disconnect();
  }
});
