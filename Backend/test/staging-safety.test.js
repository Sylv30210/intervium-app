import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
    assertConnectedStagingDatabase, assertStagingBackupsDisabled, assertStagingDatabaseConfig,
    assertStagingExternalServicesDisabled, assertStagingHttpDestination, assertStagingSecrets,
} from "../config/staging-safety.js";
import { migrationPoolConfig } from "../database/migrate.js";

const valid = () => ({
    APP_ENV: "staging",
    DATABASE_URL: "postgresql://app:secret@staging-db.internal:5432/intervium_validation",
    MIGRATION_DATABASE_URL: "postgresql://migrator:secret@staging-db.internal:5432/intervium_validation",
    STAGING_DATABASE_ALLOWED_HOSTS: "staging-db.internal",
    STAGING_DATABASE_NAME: "intervium_validation",
    STAGING_JWT_SECRET: "j".repeat(48),
    STAGING_TOTP_ENCRYPTION_KEY: "t".repeat(48),
    STAGING_EMAIL_CREDENTIALS_ENCRYPTION_KEY: "e".repeat(48),
    STORAGE_DRIVER: "local", EMAIL_SENDING_ENABLED: "false",
    GMAIL_SENDING_ENABLED: "false", NEON_BACKUPS_CONFIRMED: "false", PORT: "5000",
});

test("staging requires both PostgreSQL URLs", () => {
    const env = valid(); delete env.MIGRATION_DATABASE_URL;
    assert.throws(() => assertStagingDatabaseConfig(env), /STAGING_MIGRATION_DATABASE_URL_REQUIRED/);
});
test("staging rejects an application database outside the explicit host allowlist", () => {
    const env = valid(); env.DATABASE_URL = "postgresql://app:secret@production-db.example:5432/intervium_validation";
    assert.throws(() => assertStagingDatabaseConfig(env), /STAGING_APP_DATABASE_HOST_FORBIDDEN/);
});
test("staging rejects a migration URL outside the allowlist", () => {
    const env = valid(); env.MIGRATION_DATABASE_URL = "postgresql://migrator:secret@production-db.example:5432/intervium_validation";
    assert.throws(() => assertStagingDatabaseConfig(env), /STAGING_MIGRATION_DATABASE_HOST_FORBIDDEN/);
});
test("staging rejects mismatched application and migration databases", () => {
    const env = valid(); env.MIGRATION_DATABASE_URL = "postgresql://migrator:secret@staging-db.internal:5432/other_database";
    assert.throws(() => assertStagingDatabaseConfig(env), /STAGING_MIGRATION_DATABASE_NAME_FORBIDDEN/);
});
test("staging rejects Neon hosts and database names that do not identify test data", () => {
    const neon = valid();
    neon.STAGING_DATABASE_ALLOWED_HOSTS = "ep-production.neon.tech";
    neon.DATABASE_URL = "postgresql://app:secret@ep-production.neon.tech:5432/intervium_validation";
    neon.MIGRATION_DATABASE_URL = neon.DATABASE_URL;
    assert.throws(() => assertStagingDatabaseConfig(neon), /STAGING_APP_DATABASE_HOST_FORBIDDEN/);
    const productionName = valid();
    productionName.STAGING_DATABASE_NAME = "neondb";
    productionName.DATABASE_URL = "postgresql://app:secret@staging-db.internal:5432/neondb";
    productionName.MIGRATION_DATABASE_URL = productionName.DATABASE_URL;
    assert.throws(() => assertStagingDatabaseConfig(productionName), /STAGING_DATABASE_NAME_MUST_BE_TEST/);
});
test("staging requires app and migration URLs to target the same host, port and database", () => {
    const env = valid();
    env.STAGING_DATABASE_ALLOWED_HOSTS = "staging-db.internal,other-db.internal";
    env.MIGRATION_DATABASE_URL = "postgresql://migrator:secret@other-db.internal:5432/intervium_validation";
    assert.throws(() => assertStagingDatabaseConfig(env), /STAGING_DATABASE_TARGET_MISMATCH/);
});
test("staging rejects DB_* fallbacks that could bypass URL validation", () => {
    const env = valid(); env.DB_HOST = "production-db.example";
    assert.throws(() => assertStagingDatabaseConfig(env), /STAGING_DB_FALLBACK_FORBIDDEN/);
});
test("staging requires distinct staging-only encryption and JWT secrets", () => {
    const env = valid(); delete env.STAGING_TOTP_ENCRYPTION_KEY;
    assert.throws(() => assertStagingSecrets(env), /STAGING_SECRETS_REQUIRED/);
    const reused = valid(); reused.STAGING_TOTP_ENCRYPTION_KEY = reused.STAGING_JWT_SECRET;
    assert.throws(() => assertStagingSecrets(reused), /STAGING_SECRETS_MUST_BE_DISTINCT/);
});
test("staging rejects generic secret variables", () => {
    const env = valid(); env.JWT_SECRET = "production-secret-must-not-be-used";
    assert.throws(() => assertStagingSecrets(env), /STAGING_GENERIC_SECRET_FORBIDDEN/);
});
test("staging rejects Cloudinary and external storage", () => {
    const env = valid(); env.STORAGE_DRIVER = "cloudinary";
    assert.throws(() => assertStagingExternalServicesDisabled(env), /STAGING_STORAGE_MUST_BE_LOCAL/);
    const cloud = valid(); cloud.CLOUDINARY_URL = "cloudinary://test";
    assert.throws(() => assertStagingExternalServicesDisabled(cloud), /STAGING_EXTERNAL_SERVICE_FORBIDDEN/);
});
test("staging requires explicit SMTP and Gmail disable flags", () => {
    const env = valid(); delete env.EMAIL_SENDING_ENABLED;
    assert.throws(() => assertStagingExternalServicesDisabled(env), /STAGING_EMAIL_MUST_BE_EXPLICITLY_DISABLED/);
    const gmail = valid(); gmail.GMAIL_SENDING_ENABLED = "true";
    assert.throws(() => assertStagingExternalServicesDisabled(gmail), /STAGING_GMAIL_MUST_BE_EXPLICITLY_DISABLED/);
});
test("staging rejects OAuth, Sentry and AWS backup credentials", () => {
    for (const name of ["GOOGLE_CLIENT_SECRET", "MICROSOFT_CLIENT_SECRET", "SENTRY_DSN", "AWS_ROLE_ARN", "BACKUP_DATABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "NEON_API_KEY"]) {
        const env = valid(); env[name] = "present";
        assert.throws(() => assertStagingExternalServicesDisabled(env), /STAGING_EXTERNAL_SERVICE_FORBIDDEN/);
    }
    assert.throws(() => assertStagingBackupsDisabled(valid()), /STAGING_BACKUPS_DISABLED/);
});
test("staging HTTP egress only allows Gemini and local loopback", () => {
    const env = valid();
    assert.equal(assertStagingHttpDestination("https://generativelanguage.googleapis.com/v1beta/models", env), true);
    assert.equal(assertStagingHttpDestination("http://127.0.0.1:5000/api/clients", env), true);
    for (const destination of [
        "https://intervium-app.onrender.com/api/clients",
        "https://api.cloudinary.com/v1_1/example",
        "https://oauth2.googleapis.com/token",
        "https://graph.microsoft.com/v1.0/me/sendMail",
        "https://production-db.example",
        "http://127.0.0.1:8080/admin",
    ]) assert.throws(() => assertStagingHttpDestination(destination, env), /STAGING_EGRESS_DESTINATION_BLOCKED/);
});

function withStagingEnvironment(env, callback) {
    const names = new Set([...Object.keys(env), "APP_ENV", "STAGING_MODE", "DB_HOST", "DB_PORT", "DB_USER", "DB_PASSWORD", "DB_NAME"]);
    const previous = new Map([...names].map((name) => [name, process.env[name]]));
    try {
        for (const name of names) delete process.env[name];
        Object.assign(process.env, env);
        return callback();
    } finally {
        for (const [name, value] of previous) {
            if (value === undefined) delete process.env[name]; else process.env[name] = value;
        }
    }
}

test("connected staging database identity is checked before use", async () => {
    const env = valid();
    const matching = { query: async () => ({ rows: [{ database_name: env.STAGING_DATABASE_NAME }] }) };
    const wrong = { query: async () => ({ rows: [{ database_name: "production" }] }) };
    assert.equal(await assertConnectedStagingDatabase(matching, "APP", env), true);
    await assert.rejects(assertConnectedStagingDatabase(wrong, "MIGRATION", env), /STAGING_MIGRATION_DATABASE_IDENTITY_MISMATCH/);
});
test("migration pool uses the separately validated migration URL", () => {
    const env = valid();
    withStagingEnvironment(env, () => {
        const config = migrationPoolConfig();
        assert.equal(config.connectionString, env.MIGRATION_DATABASE_URL);
        assert.equal(config.max, 1);
    });
});
test("migration pool refuses a migration URL outside the staging allowlist", () => {
    const env = valid();
    env.MIGRATION_DATABASE_URL = "postgresql://migrator:secret@production-db.example:5432/intervium_validation";
    withStagingEnvironment(env, () => {
        assert.throws(() => migrationPoolConfig(), /STAGING_MIGRATION_DATABASE_HOST_FORBIDDEN/);
    });
});

test("staging startup fails before creating a pool when the database allowlist is missing", () => {
    const env = { ...process.env, APP_ENV: "staging", STAGING_MODE: "true" };
    for (const name of ["DATABASE_URL", "MIGRATION_DATABASE_URL", "STAGING_DATABASE_ALLOWED_HOSTS", "STAGING_DATABASE_NAME", "DB_HOST", "DB_PORT", "DB_USER", "DB_PASSWORD", "DB_NAME"]) delete env[name];
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", 'await import("./config/database.js")'], {
        cwd: process.cwd(), env, encoding: "utf8",
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /STAGING_DATABASE_ALLOWLIST_REQUIRED/);
});

test("the installed staging fetch guard blocks production and permits only Gemini/local HTTP", () => {
    const env = {
        ...process.env,
        APP_ENV: "staging", STAGING_MODE: "true",
        DATABASE_URL: "postgresql://app:secret@staging-db.internal:5432/intervium_validation",
        MIGRATION_DATABASE_URL: "postgresql://migrator:secret@staging-db.internal:5432/intervium_validation",
        STAGING_DATABASE_ALLOWED_HOSTS: "staging-db.internal",
        STAGING_DATABASE_NAME: "intervium_validation",
        STAGING_JWT_SECRET: "j".repeat(48),
        STAGING_TOTP_ENCRYPTION_KEY: "t".repeat(48),
        STAGING_EMAIL_CREDENTIALS_ENCRYPTION_KEY: "e".repeat(48),
        STORAGE_DRIVER: "local", EMAIL_SENDING_ENABLED: "false",
        GMAIL_SENDING_ENABLED: "false", NEON_BACKUPS_CONFIRMED: "false", PORT: "5000",
    };
    for (const name of ["JWT_SECRET", "TOTP_ENCRYPTION_KEY", "EMAIL_CREDENTIALS_ENCRYPTION_KEY", "DB_HOST", "DB_PORT", "DB_USER", "DB_PASSWORD", "DB_NAME",
        "CLOUDINARY_URL", "SENTRY_DSN", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REDIRECT_URI",
        "GOOGLE_TOKEN_ENCRYPTION_KEY", "MICROSOFT_CLIENT_ID", "MICROSOFT_CLIENT_SECRET", "MICROSOFT_REDIRECT_URI",
        "BACKUP_DATABASE_URL", "BACKUP_ENCRYPTION_KEY", "AWS_ROLE_ARN", "AWS_ACCESS_KEY_ID",
        "AWS_SECRET_ACCESS_KEY", "S3_BACKUP_BUCKET", "NEON_API_KEY", "NEON_API_TOKEN", "NEON_PROJECT_ID",
        "NEON_DATABASE_URL", "SUPABASE_URL", "SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY",
        "SUPABASE_ACCESS_TOKEN", "SUPABASE_DB_URL", "SUPABASE_SERVICE_KEY"]) delete env[name];
    const script = `
        globalThis.fetch = async (_input, init) => init?.redirect === "manual" ? "mock-fetch" : "redirect-policy-missing";
        await import("./config/database.js");
        try {
            await fetch("https://intervium-app.onrender.com/api/health");
            process.exitCode = 2;
        } catch (error) {
            if (error.message !== "STAGING_EGRESS_DESTINATION_BLOCKED") process.exitCode = 3;
        }
        const allowed = await fetch("https://generativelanguage.googleapis.com/v1beta/models");
        if (allowed !== "mock-fetch") process.exitCode = 4;
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
        cwd: process.cwd(), env, encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
});
