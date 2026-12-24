import assert from "node:assert/strict";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import request from "supertest";
import bcrypt from "bcryptjs";
import { pathToFileURL } from "node:url";
import {
  assertStagingDatabaseConfig,
  assertStagingExternalServicesDisabled,
  assertStagingSecrets,
} from "../config/staging-safety.js";
assertStagingDatabaseConfig();
assertStagingExternalServicesDisabled();
for (const name of ["JWT_SECRET", "TOTP_ENCRYPTION_KEY", "EMAIL_CREDENTIALS_ENCRYPTION_KEY"]) delete process.env[name];
assertStagingSecrets();
process.env.JWT_SECRET = process.env.STAGING_JWT_SECRET;
process.env.TOTP_ENCRYPTION_KEY = process.env.STAGING_TOTP_ENCRYPTION_KEY;
process.env.EMAIL_CREDENTIALS_ENCRYPTION_KEY = process.env.STAGING_EMAIL_CREDENTIALS_ENCRYPTION_KEY;
process.env.APP_ENV = "test";
process.env.STAGING_MODE = "false";
const { AI_TOOL_DECLARATIONS } = await import("../services/ai-tools.js");

const nativeFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = (input, init = {}) => {
  const rawUrl = input instanceof Request ? input.url : String(input);
  const url = new URL(rawUrl);
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname)
      || (url.port || "80") !== "5000") {
    throw new Error("HTTP egress blocked by update-report validation harness: " + url.origin);
  }
  return nativeFetch(input, { ...init, redirect: "manual" });
};

const { app } = await import(pathToFileURL(process.env.INTERVIUM_SERVER_MODULE).href);
const { default: pool } = await import(pathToFileURL(process.env.INTERVIUM_DATABASE_MODULE).href);
const resultFile = process.env.INTERVIUM_RESULTS_FILE;
const logFile = process.env.INTERVIUM_TEST_LOG;
const eventsFile = process.env.INTERVIUM_ADAPTER_REPORT;
const report = { referenceSha: process.env.INTERVIUM_REFERENCE_SHA, migrationStatus: "VALIDÉ", adapter: "NON EXÉCUTÉ", scenarios: [], securityChecks: [] };

function save() { writeFileSync(resultFile, JSON.stringify(report, null, 2) + "\n"); }
function log(s) { appendFileSync(logFile, s + "\n"); console.log(s); }
function events() { return readFileSync(eventsFile, "utf8").split("\n").filter(Boolean).map(x => JSON.parse(x)); }
function output(marker) {
  const e = events().findLast(x => x.event === "tool-response" && x.marker.includes(marker));
  assert.ok(e, "No tool response captured for " + marker);
  return e.output;
}
async function scenario(name, fn) {
  try { const details = await fn(); report.scenarios.push({ name, status: "VALIDÉ", details }); log("[VALIDÉ] " + name + " — " + details); }
  catch (e) { report.scenarios.push({ name, status: "ÉCHEC", details: e?.stack || String(e) }); log("[ÉCHEC] " + name + " — " + (e?.message || e)); }
  save();
}
async function security(name, fn) {
  try { const details = await fn(); report.securityChecks.push({ name, status: "VALIDÉ", details }); log("[SÉCURITÉ VALIDÉE] " + name + " — " + details); }
  catch (e) { report.securityChecks.push({ name, status: "ÉCHEC", details: e?.stack || String(e) }); log("[SÉCURITÉ ÉCHEC] " + name + " — " + (e?.message || e)); }
  save();
}
async function login(agent, email, password) {
  const r = await agent.post("/api/auth/login").send({ email, password });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  if (r.body.setup_token) await agent.post("/api/auth/totp/skip").send({ setup_token: r.body.setup_token }).expect(204);
  await agent.get("/api/auth/me").expect(200);
}
async function ask(agent, marker) {
  const r = await agent.post("/api/ai/chat").send({ message: marker });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.reply, "FAKE_GEMINI_TOOL_OK", JSON.stringify(r.body));
  return output(marker);
}
async function askText(agent, marker) {
  const r = await agent.post("/api/ai/chat").send({ message: marker });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.reply;
}
async function configureAi(agent, permissions = true) {
  await agent.put("/api/ai/settings").send({
    mode: "allow_all",
    category_permissions: { clients: true, equipements: true, interventions: permissions, modeles: true, documents: true, equipe: true, parametres: true },
  }).expect(200);
}
async function createClient(agent, name) {
  const r = await agent.post("/api/clients").send({ nom: name });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return Number(r.body.id);
}
async function createReport(agent, clientId, title) {
  const today = await pool.query("SELECT CURRENT_DATE::text AS today");
  const r = await agent.post("/api/interventions").send({
    client_id: clientId, creation_type: "PLANIFIEE", statut: "PLANIFIEE",
    titre: title, date_intervention: today.rows[0].today, donnees_rapport: {},
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return Number(r.body.id);
}
async function prepare(agent, marker) {
  const result = await ask(agent, marker);
  assert.equal(result?.confirmation_required, true, JSON.stringify(result));
  assert.equal(result.status, "PENDING");
  return result.action_id;
}
async function main() {
  const declaration = AI_TOOL_DECLARATIONS.find(x => x.name === "update_report");
  assert.ok(declaration, "update_report declaration missing");
  assert.deepEqual(declaration.parametersJsonSchema.required, ["id"]);
  assert.equal(declaration.parametersJsonSchema.additionalProperties, undefined);
  assert.ok(declaration.parametersJsonSchema.properties.compte_rendu);
  assert.ok(declaration.parametersJsonSchema.properties.expected_version);

  const db = await pool.query("SELECT current_database() AS name");
  assert.equal(db.rows[0].name, "intervium_validation");
  const company = await pool.query("INSERT INTO entreprises(nom) VALUES('AI Update Report Validation') RETURNING id");
  const companyId = Number(company.rows[0].id);
  const password = "Update-Report-Workflow-Password-42!";
  const hash = await bcrypt.hash(password, 4);
  await pool.query("INSERT INTO utilisateurs(entreprise_id,nom,email,password,role,conditions_version) VALUES($1,'Update Validation Admin','update-admin@example.test',$2,'ADMIN','2026-07-17')", [companyId, hash]);
  const admin = request.agent(app);
  await login(admin, "update-admin@example.test", password);
  await configureAi(admin);

  const preflight = await admin.post("/api/ai/chat").send({ message: "__PREFLIGHT_UPDATE_REPORT_FAKE_PROVIDER__" });
  assert.equal(preflight.status, 201, JSON.stringify(preflight.body));
  assert.equal(preflight.body.reply, "FAKE_GEMINI_OK:__PREFLIGHT_UPDATE_REPORT_FAKE_PROVIDER__");
  const loader = readFileSync(process.env.INTERVIUM_LOADER_REPORT, "utf8").split("\n").filter(Boolean);
  assert.equal(loader.length, 1, "The real AI route import must be intercepted exactly once.");
  assert.equal(events().filter(x => x.event === "adapter-loaded").length, 1);
  report.adapter = "VALIDÉ — route /api/ai/chat réelle, generateAiReply réel, clientOverride simulé, aucun appel Gemini.";
  save();

  const clientId = await createClient(admin, "Client Update Validation");
  const targetId = await createReport(admin, clientId, "AIU_TARGET_REPORT");
  const techOwnId = await createReport(admin, clientId, "AIU_TECH_OWN_REPORT");
  const techOtherId = await createReport(admin, clientId, "AIU_TECH_OTHER_REPORT");
  const lockedId = await createReport(admin, clientId, "AIU_LOCKED_REPORT");
  const initial = await pool.query("SELECT report_version,compte_rendu,titre FROM interventions WHERE id=$1 AND entreprise_id=$2", [targetId, companyId]);
  const initialVersion = Number(initial.rows[0].report_version);
  process.env.INTERVIUM_UPDATE_TARGET_ID = String(targetId);
  process.env.INTERVIUM_UPDATE_INITIAL_VERSION = String(initialVersion);
  process.env.INTERVIUM_UPDATE_VERSION = String(initialVersion);
  process.env.INTERVIUM_UPDATE_LOCKED_VERSION = String((await pool.query("SELECT report_version FROM interventions WHERE id=$1", [lockedId])).rows[0].report_version);
  process.env.INTERVIUM_UPDATE_TECH_OWN_ID = String(techOwnId);
  process.env.INTERVIUM_UPDATE_TECH_OTHER_ID = String(techOtherId);
  process.env.INTERVIUM_UPDATE_LOCKED_ID = String(lockedId);

  await scenario("1. Demande de modification partielle", async () => {
    const actionId = await prepare(admin, "SCENARIO_1_UPDATE_REPORT");
    const action = await pool.query("SELECT tool_name,request->'args' AS args FROM ai_actions WHERE id=$1 AND entreprise_id=$2", [actionId, companyId]);
    assert.equal(action.rows[0].tool_name, "update_report");
    assert.equal(Number(action.rows[0].args.id), targetId);
    assert.equal(action.rows[0].args.compte_rendu, "AIU_UPDATED_AFTER_CONFIRMATION");
    assert.equal(Number(action.rows[0].args.expected_version), initialVersion);
    return "L'IA prépare uniquement les champs demandés et enregistre une action PENDING.";
  });

  let rejectedActionId;
  await scenario("2. Refus explicite sans modification", async () => {
    rejectedActionId = await prepare(admin, "SCENARIO_2_UPDATE_REPORT_REJECT");
    const before = await pool.query("SELECT compte_rendu,report_version FROM interventions WHERE id=$1", [targetId]);
    const reject = await admin.post("/api/ai/actions/" + rejectedActionId + "/reject").send({});
    assert.equal(reject.status, 200, JSON.stringify(reject.body));
    assert.equal(reject.body.action.status, "REJECTED");
    const after = await pool.query("SELECT compte_rendu,report_version FROM interventions WHERE id=$1", [targetId]);
    assert.deepEqual(after.rows[0], before.rows[0]);
    return "L'action passe à REJECTED et les données métier restent strictement identiques.";
  });

  let updateActionId;
  await scenario("3. Aucune modification avant confirmation", async () => {
    updateActionId = await prepare(admin, "SCENARIO_1_UPDATE_REPORT");
    const before = await pool.query("SELECT compte_rendu,report_version FROM interventions WHERE id=$1 AND entreprise_id=$2", [targetId, companyId]);
    assert.equal(before.rows[0].compte_rendu, initial.rows[0].compte_rendu);
    assert.equal(Number(before.rows[0].report_version), initialVersion);
    return "Vérification SQL avant confirmation : contenu inchangé et report_version inchangé.";
  });

  let updatedVersion;
  await scenario("4. Confirmation HTTP et exécution réelle", async () => {
    const confirm = await admin.post("/api/ai/actions/" + updateActionId + "/confirm").send({});
    assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
    assert.equal(confirm.body.action.status, "EXECUTED");
    const row = await pool.query("SELECT compte_rendu,report_version FROM interventions WHERE id=$1 AND entreprise_id=$2", [targetId, companyId]);
    assert.equal(row.rows[0].compte_rendu, "AIU_UPDATED_AFTER_CONFIRMATION");
    updatedVersion = Number(row.rows[0].report_version);
    process.env.INTERVIUM_UPDATE_VERSION = String(updatedVersion);
    assert.equal(updatedVersion, initialVersion + 1);
    const action = await pool.query("SELECT status FROM ai_actions WHERE id=$1", [updateActionId]);
    assert.equal(action.rows[0].status, "EXECUTED");
    const métier = await admin.get("/api/interventions/" + targetId);
    assert.equal(métier.status, 200, JSON.stringify(métier.body));
    assert.equal(métier.body.compte_rendu, "AIU_UPDATED_AFTER_CONFIRMATION");
    return "POST confirmation retourne EXECUTED; SQL et GET métier confirment la modification, version incrémentée une fois.";
  });

  await scenario("5. Rejeu de confirmation sans seconde modification", async () => {
    const replay = await admin.post("/api/ai/actions/" + updateActionId + "/confirm").send({});
    assert.equal(replay.status, 404, JSON.stringify(replay.body));
    const row = await pool.query("SELECT compte_rendu,report_version FROM interventions WHERE id=$1", [targetId]);
    assert.equal(row.rows[0].compte_rendu, "AIU_UPDATED_AFTER_CONFIRMATION");
    assert.equal(Number(row.rows[0].report_version), updatedVersion);
    return "Le rejeu est refusé et report_version ne progresse pas une seconde fois.";
  });

  await scenario("6. Conflit de version concurrente", async () => {
    const actionId = await prepare(admin, "SCENARIO_3_UPDATE_REPORT_STALE_VERSION");
    const before = await pool.query("SELECT compte_rendu,report_version FROM interventions WHERE id=$1", [targetId]);
    const confirm = await admin.post("/api/ai/actions/" + actionId + "/confirm").send({});
    assert.equal(confirm.status, 409, JSON.stringify(confirm.body));
    const after = await pool.query("SELECT compte_rendu,report_version FROM interventions WHERE id=$1", [targetId]);
    assert.deepEqual(after.rows[0], before.rows[0]);
    const action = await pool.query("SELECT status FROM ai_actions WHERE id=$1", [actionId]);
    assert.equal(action.rows[0].status, "FAILED");
    return "expected_version obsolète produit HTTP 409; aucune donnée n'est écrasée.";
  });

  await scenario("7. Rapport verrouillé", async () => {
    await pool.query("UPDATE interventions SET report_locked_at=NOW() WHERE id=$1 AND entreprise_id=$2", [lockedId, companyId]);
    const actionId = await prepare(admin, "SCENARIO_4_UPDATE_REPORT_LOCKED");
    const before = await pool.query("SELECT compte_rendu,report_version FROM interventions WHERE id=$1", [lockedId]);
    const confirm = await admin.post("/api/ai/actions/" + actionId + "/confirm").send({});
    assert.equal(confirm.status, 423, JSON.stringify(confirm.body));
    const after = await pool.query("SELECT compte_rendu,report_version FROM interventions WHERE id=$1", [lockedId]);
    assert.deepEqual(after.rows[0], before.rows[0]);
    return "Le verrou métier est réévalué lors de la confirmation et bloque la modification.";
  });

  const tech = await pool.query("INSERT INTO utilisateurs(entreprise_id,nom,email,password,role,conditions_version,permissions) VALUES($1,'AI Update Technician','update-tech@example.test',$2,'TECHNICIEN',$3,$4::jsonb) RETURNING id", [companyId, hash, "2026-07-17", JSON.stringify({ edit_own_reports: true, edit_all_reports: false })]);
  const otherTech = await pool.query("INSERT INTO utilisateurs(entreprise_id,nom,email,password,role,conditions_version,permissions) VALUES($1,'AI Other Update Technician','update-other-tech@example.test',$2,'TECHNICIEN',$3,$4::jsonb) RETURNING id", [companyId, hash, "2026-07-17", JSON.stringify({ edit_own_reports: true, edit_all_reports: false })]);
  await pool.query("UPDATE interventions SET technicien_id=$1 WHERE id=$2", [tech.rows[0].id, techOwnId]);
  await pool.query("UPDATE interventions SET technicien_id=$1 WHERE id=$2", [otherTech.rows[0].id, techOtherId]);
  process.env.INTERVIUM_UPDATE_TECH_OWN_VERSION = String((await pool.query("SELECT report_version FROM interventions WHERE id=$1", [techOwnId])).rows[0].report_version);
  const techAgent = request.agent(app);
  await login(techAgent, "update-tech@example.test", password);
  await configureAi(techAgent);

  await security("Technicien : modification de sa propre intervention autorisée", async () => {
    const actionId = await prepare(techAgent, "SECURITY_TECH_UPDATE_OWN");
    const confirm = await techAgent.post("/api/ai/actions/" + actionId + "/confirm").send({});
    assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
    const row = await pool.query("SELECT compte_rendu FROM interventions WHERE id=$1", [techOwnId]);
    assert.equal(row.rows[0].compte_rendu, "AIU_TECH_OWN_UPDATED");
    return "edit_own_reports autorise la modification de l'intervention attribuée au technicien.";
  });

  await security("Technicien : champs réservés administrateur interdits", async () => {
    process.env.INTERVIUM_UPDATE_TECH_OWN_VERSION = String((await pool.query("SELECT report_version FROM interventions WHERE id=$1", [techOwnId])).rows[0].report_version);
    const before = await pool.query("SELECT titre,compte_rendu,report_version FROM interventions WHERE id=$1", [techOwnId]);
    const actionId = await prepare(techAgent, "SECURITY_TECH_UPDATE_FORBIDDEN_FIELD");
    const confirm = await techAgent.post("/api/ai/actions/" + actionId + "/confirm").send({});
    assert.equal(confirm.status, 403, JSON.stringify(confirm.body));
    const after = await pool.query("SELECT titre,compte_rendu,report_version FROM interventions WHERE id=$1", [techOwnId]);
    assert.deepEqual(after.rows[0], before.rows[0]);
    return "La route métier refuse les champs administrateur (ex. titre) au technicien, sans modifier la ligne.";
  });

  await security("Technicien : intervention d'un autre technicien interdite", async () => {
    const denied = await ask(techAgent, "SECURITY_TECH_UPDATE_OTHER");
    assert.match(denied?.error || "", /pas autorisé|inaccessible/);
    const count = await pool.query("SELECT COUNT(*)::int AS n FROM ai_actions WHERE utilisateur_id=$1 AND tool_name='update_report' AND request->'args'->>'id'=$2 AND status='PENDING'", [tech.rows[0].id, String(techOtherId)]);
    assert.equal(count.rows[0].n, 0);
    return "edit_own_reports ne donne aucun accès à une intervention attribuée à un autre technicien.";
  });

  await security("Technicien : permissions retirées entre préparation et confirmation", async () => {
    await pool.query("UPDATE utilisateurs SET permissions=$1::jsonb WHERE id=$2", [JSON.stringify({ edit_own_reports: true, edit_all_reports: false }), tech.rows[0].id]);
    process.env.INTERVIUM_UPDATE_TECH_OWN_VERSION = String((await pool.query("SELECT report_version FROM interventions WHERE id=$1", [techOwnId])).rows[0].report_version);
  const actionId = await prepare(techAgent, "SECURITY_TECH_UPDATE_REVOKED");
    await pool.query("UPDATE utilisateurs SET permissions=$1::jsonb WHERE id=$2", [JSON.stringify({ edit_own_reports: false, edit_all_reports: false }), tech.rows[0].id]);
    const before = await pool.query("SELECT compte_rendu,report_version FROM interventions WHERE id=$1", [techOwnId]);
    const confirm = await techAgent.post("/api/ai/actions/" + actionId + "/confirm").send({});
    assert.equal(confirm.status, 403, JSON.stringify(confirm.body));
    const after = await pool.query("SELECT compte_rendu,report_version FROM interventions WHERE id=$1", [techOwnId]);
    assert.deepEqual(after.rows[0], before.rows[0]);
    return "La route métier revérifie edit_own_reports à la confirmation et refuse l'action préparée avant révocation.";
  });

  await security("Compte CLIENT : modification interdite", async () => {
    const clientHash = await bcrypt.hash("Update-Report-Client-Password-42!", 4);
    const user = await pool.query("INSERT INTO utilisateurs(entreprise_id,nom,email,password,role,conditions_version) VALUES($1,'Update Report Client','update-client@example.test',$2,'CLIENT','2026-07-17') RETURNING id", [companyId, clientHash]);
    await pool.query("UPDATE clients SET utilisateur_id=$1 WHERE id=$2 AND entreprise_id=$3", [user.rows[0].id, clientId, companyId]);
    const clientAgent = request.agent(app);
    await login(clientAgent, "update-client@example.test", "Update-Report-Client-Password-42!");
    await configureAi(clientAgent);
    const denied = await ask(clientAgent, "SECURITY_CLIENT_UPDATE");
    assert.match(denied?.error || "", /administrateurs et techniciens/);
    return "Un compte CLIENT ne peut ni préparer ni exécuter update_report.";
  });

  await security("Isolation inter-entreprises", async () => {
    const foreign = await pool.query("INSERT INTO entreprises(nom) VALUES('AI Update Foreign Tenant') RETURNING id");
    const foreignId = Number(foreign.rows[0].id);
    await pool.query("INSERT INTO utilisateurs(entreprise_id,nom,email,password,role,conditions_version) VALUES($1,'Foreign Update Admin','update-foreign-admin@example.test',$2,'ADMIN','2026-07-17')", [foreignId, hash]);
    const foreignAgent = request.agent(app);
    await login(foreignAgent, "update-foreign-admin@example.test", password);
    await configureAi(foreignAgent);
    const foreignClient = await createClient(foreignAgent, "Foreign Update Client");
    const foreignReportId = await createReport(foreignAgent, foreignClient, "AIU_FOREIGN_REPORT");
    process.env.INTERVIUM_UPDATE_FOREIGN_ID = String(foreignReportId);
    process.env.INTERVIUM_UPDATE_FOREIGN_VERSION = String((await pool.query("SELECT report_version FROM interventions WHERE id=$1", [foreignReportId])).rows[0].report_version);
    const before = await pool.query("SELECT titre,report_version FROM interventions WHERE id=$1 AND entreprise_id=$2", [foreignReportId, foreignId]);
    const denied = await ask(admin, "SECURITY_FOREIGN_UPDATE");
    assert.match(denied?.error || "", /introuvable ou inaccessible/);
    const pending = await pool.query("SELECT COUNT(*)::int AS n FROM ai_actions WHERE entreprise_id=$1 AND utilisateur_id=(SELECT id FROM utilisateurs WHERE email='update-admin@example.test') AND tool_name='update_report' AND request->'args'->>'id'=$2 AND status='PENDING'", [companyId, String(foreignReportId)]);
    assert.equal(pending.rows[0].n, 0);
    const after = await pool.query("SELECT titre,report_version FROM interventions WHERE id=$1 AND entreprise_id=$2", [foreignReportId, foreignId]);
    assert.deepEqual(after.rows[0], before.rows[0]);
    return "L'intervention d'un autre tenant est refusée avant la création d'une action en attente; aucune donnée étrangère n'est lue ou modifiée.";
  });

  await security("Confirmation par un autre utilisateur", async () => {
    await pool.query("INSERT INTO utilisateurs(entreprise_id,nom,email,password,role,conditions_version) VALUES($1,'Second Update Admin','update-admin-two@example.test',$2,'ADMIN','2026-07-17')", [companyId, hash]);
    const second = request.agent(app);
    await login(second, "update-admin-two@example.test", password);
    await configureAi(second);
    const actionId = await prepare(admin, "SECURITY_UPDATE_WRONG_OWNER");
    const wrong = await second.post("/api/ai/actions/" + actionId + "/confirm").send({});
    assert.equal(wrong.status, 404, JSON.stringify(wrong.body));
    const own = await admin.post("/api/ai/actions/" + actionId + "/confirm").send({});
    assert.equal(own.status, 200, JSON.stringify(own.body));
    return "Une action ne peut être confirmée que par son utilisateur propriétaire.";
  });

  await security("Confirmation expirée", async () => {
    process.env.INTERVIUM_UPDATE_VERSION = String(updatedVersion);
    const actionId = await prepare(admin, "SECURITY_UPDATE_EXPIRED");
    await pool.query("UPDATE ai_actions SET created_at=NOW()-INTERVAL '16 minutes' WHERE id=$1", [actionId]);
    const before = await pool.query("SELECT compte_rendu,report_version FROM interventions WHERE id=$1", [targetId]);
    const expired = await admin.post("/api/ai/actions/" + actionId + "/confirm").send({});
    assert.equal(expired.status, 410, JSON.stringify(expired.body));
    const after = await pool.query("SELECT compte_rendu,report_version FROM interventions WHERE id=$1", [targetId]);
    assert.deepEqual(after.rows[0], before.rows[0]);
    const action = await pool.query("SELECT status FROM ai_actions WHERE id=$1", [actionId]);
    assert.equal(action.rows[0].status, "EXPIRED");
    return "La confirmation expirée retourne HTTP 410, passe à EXPIRED et ne modifie rien.";
  });

  const calls = events();
  assert.ok(calls.filter(x => x.event === "route-service-wrapper-called").length >= 12);
  assert.ok(calls.filter(x => x.event === "fake-provider-called").length >= 12);
  report.overall = report.scenarios.every(x => x.status === "VALIDÉ") && report.securityChecks.every(x => x.status === "VALIDÉ") ? "VALIDÉ" : "ÉCHEC";
  report.counts = { scenarios: report.scenarios.length, scenariosPassed: report.scenarios.filter(x => x.status === "VALIDÉ").length, securityChecks: report.securityChecks.length, securityPassed: report.securityChecks.filter(x => x.status === "VALIDÉ").length, fakeProviderCalls: calls.filter(x => x.event === "fake-provider-called").length, toolResponses: calls.filter(x => x.event === "tool-response").length };
  save();
  log("[BILAN] " + report.counts.scenariosPassed + "/" + report.counts.scenarios + " scénarios; " + report.counts.securityPassed + "/" + report.counts.securityChecks + " contrôles sécurité; aucun appel Gemini réel.");
  if (report.overall !== "VALIDÉ") process.exitCode = 1;
}

let server;
try {
  server = await new Promise((resolve, reject) => {
    const instance = app.listen(5000, "127.0.0.1", () => resolve(instance));
    instance.once("error", reject);
  });
  await main();
} catch (error) {
  report.overall = "ÉCHEC";
  report.fatalError = error?.stack || String(error);
  save();
  log("[ARRÊT] " + (error?.stack || error));
  process.exitCode = 1;
} finally {
  if (server) await new Promise(resolve => server.close(resolve));
  await pool.end().catch(() => {});
}
const finalExitCode = report.overall === "VALIDÉ" ? 0 : 1;
log("[PROCESS EXIT CODE] " + finalExitCode);
process.exitCode = finalExitCode;
