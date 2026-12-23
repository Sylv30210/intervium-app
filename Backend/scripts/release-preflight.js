import { readFile } from "node:fs/promises";

const [rootPackage, backendPackage, migration, server, render, frontend, workflow, reportModule, clientModule, documentModule, netlify] = await Promise.all([
    readFile("package.json", "utf8").then(JSON.parse),
    readFile("Backend/package.json", "utf8").then(JSON.parse),
    readFile("Backend/database/migrations/015_super_developer.sql", "utf8"),
    readFile("Backend/server.js", "utf8"),
    readFile("render.yaml", "utf8"),
    readFile("Frontend/app.js", "utf8"),
    readFile(".github/workflows/ci.yml", "utf8"),
    readFile("Frontend/reports/signature-canvas.js", "utf8"),
    readFile("Frontend/clients/forms.js", "utf8"),
    readFile("Frontend/documents/totals.js", "utf8"),
    readFile("netlify.toml", "utf8"),
]);

const checks = [
    [rootPackage.version === backendPackage.version, "versions racine/backend identiques"],
    [!/@|\$2[aby]\$|INSERT INTO utilisateurs/i.test(migration), "aucun compte ou hash dans la migration 015"],
    [!server.includes("unsafe-inline"), "CSP sans unsafe-inline"],
    [/name: intervium[\s\S]*?autoDeployTrigger: off/.test(render), "déploiement production manuel"],
    [render.includes("name: intervium-staging") && render.includes("branch: feat/intervium-ai-actions") && render.includes("autoDeployTrigger: off"), "staging épinglé à la branche de validation et déploiement manuel"],
    [(() => { const staging = render.split("name: intervium-staging")[1] || ""; return staging.includes("APP_ENV") && staging.includes("value: staging") && staging.includes("STAGING_MODE") && staging.includes('value: "true"') && staging.includes("STAGING_DATABASE_ALLOWED_HOSTS") && staging.includes("STAGING_DATABASE_NAME") && staging.includes("STAGING_JWT_SECRET") && staging.includes("STAGING_TOTP_ENCRYPTION_KEY") && staging.includes("STAGING_EMAIL_CREDENTIALS_ENCRYPTION_KEY") && staging.includes("value: local") && staging.includes("EMAIL_SENDING_ENABLED") && staging.includes("GMAIL_SENDING_ENABLED") && staging.includes("NEON_BACKUPS_CONFIRMED") && !staging.includes("CLOUDINARY_URL") && !staging.includes("SENTRY_DSN") && !staging.includes("GOOGLE_CLIENT_SECRET") && !staging.includes("MICROSOFT_CLIENT_SECRET"); })(), "staging utilise des secrets, une base, un stockage local et des e-mails isolés"],
    [netlify.includes('publish = "Frontend"') && netlify.includes('from = "/api/*"') && netlify.includes("intervium-app.onrender.com/api/:splat"), "proxy Netlify vers l’API Render"],
    [frontend.includes('/auth/consent') && frontend.includes('/conditions.html'), "consentement aux conditions avant accès"],
    [workflow.includes("postgres:16") && workflow.includes("RUN_INTEGRATION_TESTS"), "tests PostgreSQL actifs dans la CI"],
    [reportModule.includes("bindSignatureCanvas") && clientModule.includes("parseEmailList") && documentModule.includes("calculateDocumentTotals"), "modules rapports/clients/documents séparés"],
];

const requiredSecrets = ["DATABASE_URL", "JWT_SECRET", "TOTP_ENCRYPTION_KEY"];
if (process.env.RELEASE_ENV_CHECK === "true") {
    for (const name of requiredSecrets) checks.push([Boolean(process.env[name]), `secret ${name} configuré`]);
}

let failed = false;
for (const [valid, label] of checks) {
    console.log(`${valid ? "OK" : "ÉCHEC"} — ${label}`);
    if (!valid) failed = true;
}
if (failed) process.exitCode = 1;
