const STAGING = (env = process.env) =>
    String(env.APP_ENV || "").trim().toLowerCase() === "staging"
    || String(env.STAGING_MODE || "").trim().toLowerCase() === "true";

const SECRET_BINDINGS = [
    ["STAGING_JWT_SECRET", "JWT_SECRET"],
    ["STAGING_TOTP_ENCRYPTION_KEY", "TOTP_ENCRYPTION_KEY"],
    ["STAGING_EMAIL_CREDENTIALS_ENCRYPTION_KEY", "EMAIL_CREDENTIALS_ENCRYPTION_KEY"],
];

const FORBIDDEN_STAGING_VARIABLES = [
    "CLOUDINARY_URL", "SENTRY_DSN", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET",
    "GOOGLE_REDIRECT_URI", "GOOGLE_TOKEN_ENCRYPTION_KEY", "MICROSOFT_CLIENT_ID",
    "MICROSOFT_CLIENT_SECRET", "MICROSOFT_REDIRECT_URI", "BACKUP_DATABASE_URL",
    "BACKUP_ENCRYPTION_KEY", "AWS_ROLE_ARN", "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY", "S3_BACKUP_BUCKET", "NEON_API_KEY", "NEON_API_TOKEN",
    "NEON_PROJECT_ID", "NEON_DATABASE_URL", "SUPABASE_URL", "SUPABASE_ANON_KEY",
    "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_ACCESS_TOKEN", "SUPABASE_DB_URL", "SUPABASE_SERVICE_KEY",
];

function fail(code) { throw new Error(code); }

function parsePostgresUrl(value, label) {
    let parsed;
    try { parsed = new URL(String(value || "")); }
    catch { fail(`STAGING_${label}_DATABASE_URL_INVALID`); }
    if (!["postgres:", "postgresql:"].includes(parsed.protocol) || !parsed.hostname || !parsed.pathname || parsed.pathname === "/") {
        fail(`STAGING_${label}_DATABASE_URL_INVALID`);
    }
    return {
        host: parsed.hostname.toLowerCase().replace(/\.$/, ""),
        port: parsed.port || "5432",
        database: decodeURIComponent(parsed.pathname.slice(1)),
    };
}

export function isStagingEnvironment(env = process.env) { return STAGING(env); }

export function assertStagingDatabaseConfig(env = process.env) {
    if (!STAGING(env)) return true;
    const allowedHosts = String(env.STAGING_DATABASE_ALLOWED_HOSTS || "")
        .split(",").map((host) => host.trim().toLowerCase().replace(/\.$/, "")).filter(Boolean);
    const expectedDatabase = String(env.STAGING_DATABASE_NAME || "").trim();
    if (!allowedHosts.length || !expectedDatabase) fail("STAGING_DATABASE_ALLOWLIST_REQUIRED");
    if (!/(staging|validation|test)/i.test(expectedDatabase)) fail("STAGING_DATABASE_NAME_MUST_BE_TEST");
    for (const name of ["DATABASE_URL", "MIGRATION_DATABASE_URL"]) {
        if (!String(env[name] || "").trim()) fail(`STAGING_${name}_REQUIRED`);
    }
    if (["DB_HOST", "DB_PORT", "DB_USER", "DB_PASSWORD", "DB_NAME"].some((name) => String(env[name] || "").trim())) {
        fail("STAGING_DB_FALLBACK_FORBIDDEN");
    }
    const app = parsePostgresUrl(env.DATABASE_URL, "APP");
    const migration = parsePostgresUrl(env.MIGRATION_DATABASE_URL, "MIGRATION");
    for (const [label, target] of [["APP", app], ["MIGRATION", migration]]) {
        if (!allowedHosts.includes(target.host) || target.host === "intervium-app.onrender.com" || target.host.endsWith(".neon.tech") || target.host.endsWith(".supabase.co")) fail(`STAGING_${label}_DATABASE_HOST_FORBIDDEN`);
        if (target.database !== expectedDatabase) fail(`STAGING_${label}_DATABASE_NAME_FORBIDDEN`);
    }
    if (app.host !== migration.host || app.port !== migration.port || app.database !== migration.database) fail("STAGING_DATABASE_TARGET_MISMATCH");
    return true;
}

export function assertStagingExternalServicesDisabled(env = process.env) {
    if (!STAGING(env)) return true;
    for (const name of FORBIDDEN_STAGING_VARIABLES) {
        if (String(env[name] || "").trim()) fail(`STAGING_EXTERNAL_SERVICE_FORBIDDEN:${name}`);
    }
    if (String(env.STORAGE_DRIVER || "").trim().toLowerCase() !== "local") fail("STAGING_STORAGE_MUST_BE_LOCAL");
    if (String(env.EMAIL_SENDING_ENABLED || "").trim().toLowerCase() !== "false") fail("STAGING_EMAIL_MUST_BE_EXPLICITLY_DISABLED");
    if (String(env.GMAIL_SENDING_ENABLED || "").trim().toLowerCase() !== "false") fail("STAGING_GMAIL_MUST_BE_EXPLICITLY_DISABLED");
    if (String(env.NEON_BACKUPS_CONFIRMED || "").trim().toLowerCase() === "true") fail("STAGING_BACKUPS_FORBIDDEN");
    return true;
}

export function assertStagingSecrets(env = process.env) {
    if (!STAGING(env)) return true;
    const values = SECRET_BINDINGS.map(([source]) => String(env[source] || ""));
    if (values.some((value) => value.length < 32)) fail("STAGING_SECRETS_REQUIRED_AND_MUST_BE_32_CHARS");
    if (new Set(values).size !== values.length) fail("STAGING_SECRETS_MUST_BE_DISTINCT");
    for (const [, target] of SECRET_BINDINGS) {
        if (String(env[target] || "").trim()) fail(`STAGING_GENERIC_SECRET_FORBIDDEN:${target}`);
    }
    return true;
}

export function assertStagingHttpDestination(input, env = process.env) {
    if (!STAGING(env)) return true;
    let url;
    try { url = new URL(input instanceof URL ? input.href : String(input)); }
    catch { fail("STAGING_EGRESS_DESTINATION_INVALID"); }
    const localPort = String(env.PORT || "5000");
    const local = url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname)
        && (url.port || "80") === localPort;
    const gemini = url.protocol === "https:" && url.hostname === "generativelanguage.googleapis.com"
        && (!url.port || url.port === "443");
    if (url.username || url.password || (!local && !gemini)) fail("STAGING_EGRESS_DESTINATION_BLOCKED");
    return true;
}

export async function assertConnectedStagingDatabase(client, label = "APP", env = process.env) {
    if (!STAGING(env)) return true;
    const result = await client.query("SELECT current_database() AS database_name");
    if (result.rows?.[0]?.database_name !== env.STAGING_DATABASE_NAME) fail(`STAGING_${label}_DATABASE_IDENTITY_MISMATCH`);
    return true;
}

export function assertStagingBackupsDisabled(env = process.env) {
    if (STAGING(env)) fail("STAGING_BACKUPS_DISABLED");
    return true;
}

let fetchGuardInstalled = false;
export function initializeStagingSafety(env = process.env) {
    if (!STAGING(env)) return false;
    assertStagingDatabaseConfig(env);
    assertStagingExternalServicesDisabled(env);
    assertStagingSecrets(env);
    for (const [source, target] of SECRET_BINDINGS) env[target] = env[source];

    // Défense HTTP applicative seulement. Elle ne remplace jamais un pare-feu egress
    // plateforme : les sockets TCP/UDP et bibliothèques natives doivent aussi être filtrés.
    if (env === process.env && !fetchGuardInstalled && typeof globalThis.fetch === "function") {
        const nativeFetch = globalThis.fetch.bind(globalThis);
        globalThis.fetch = (input, init = {}) => {
            const requestUrl = input instanceof Request ? input.url : input;
            assertStagingHttpDestination(requestUrl, process.env);
            return nativeFetch(input, { ...init, redirect: "manual" });
        };
        fetchGuardInstalled = true;
    }
    return true;
}
