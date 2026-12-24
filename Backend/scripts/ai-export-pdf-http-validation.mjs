import assert from "node:assert/strict";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import request from "supertest";
import bcrypt from "bcryptjs";
import { pathToFileURL } from "node:url";
import { assertStagingDatabaseConfig, assertStagingExternalServicesDisabled, assertStagingSecrets } from "../config/staging-safety.js";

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
const pdfRequests = [];
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname) || (url.port || "80") !== "5000") {
    throw new Error("HTTP egress blocked by PDF validation harness: " + url.origin);
  }
  const response = await nativeFetch(input, { ...init, redirect: "manual" });
  if (/^\/api\/interventions\/\d+\/pdf$/.test(url.pathname)) {
    const entry = { method: init.method || "GET", path: url.pathname, status: response.status, contentType: response.headers.get("content-type"), contentLength: response.headers.get("content-length") };
    pdfRequests.push(entry);
    appendFileSync(process.env.INTERVIUM_PDF_HTTP_LOG, JSON.stringify(entry) + "\n");
  }
  return response;
};

const { app } = await import(pathToFileURL(process.env.INTERVIUM_SERVER_MODULE).href);
const { default: pool } = await import(pathToFileURL(process.env.INTERVIUM_DATABASE_MODULE).href);
const report = { referenceSha: process.env.INTERVIUM_REFERENCE_SHA, migrationStatus: "VALIDÉ", adapter: "NON EXÉCUTÉ", scenarios: [], securityChecks: [], pdfEvidence: {} };
function save() { writeFileSync(process.env.INTERVIUM_RESULTS_FILE, JSON.stringify(report, null, 2) + "\n"); }
function log(message) { appendFileSync(process.env.INTERVIUM_TEST_LOG, message + "\n"); console.log(message); }
function events() { return readFileSync(process.env.INTERVIUM_ADAPTER_REPORT, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)); }
function output(marker, name) {
  const entry = events().findLast(item => item.event === "tool-response" && item.marker.includes(marker) && (!name || item.toolName === name));
  assert.ok(entry, "No tool response for " + marker + " / " + name);
  return entry.output;
}
async function scenario(name, fn) {
  try { const details = await fn(); report.scenarios.push({ name, status: "VALIDÉ", details }); log("[VALIDÉ] " + name + " — " + details); }
  catch (error) { report.scenarios.push({ name, status: "ÉCHEC", details: error?.stack || String(error) }); log("[ÉCHEC] " + name + " — " + (error?.message || error)); }
  save();
}
async function security(name, fn) {
  try { const details = await fn(); report.securityChecks.push({ name, status: "VALIDÉ", details }); log("[SÉCURITÉ VALIDÉE] " + name + " — " + details); }
  catch (error) { report.securityChecks.push({ name, status: "ÉCHEC", details: error?.stack || String(error) }); log("[SÉCURITÉ ÉCHEC] " + name + " — " + (error?.message || error)); }
  save();
}
async function login(agent, email, password) {
  const response = await agent.post("/api/auth/login").send({ email, password });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  if (response.body.setup_token) await agent.post("/api/auth/totp/skip").send({ setup_token: response.body.setup_token }).expect(204);
  await agent.get("/api/auth/me").expect(200);
}
async function configureAi(agent, mode = "allow_all", documents = true) {
  await agent.put("/api/ai/settings").send({ mode, category_permissions: { clients: true, equipements: true, interventions: true, modeles: true, documents, equipe: true, parametres: true } }).expect(200);
}
async function createClient(agent, name) {
  const response = await agent.post("/api/clients").send({ nom: name });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return Number(response.body.id);
}
async function createReport(agent, clientId, title, options = {}) {
  const today = await pool.query("SELECT CURRENT_DATE::text AS today");
  const response = await agent.post("/api/interventions").send({
    client_id: clientId, creation_type: "RAPPORT_DIRECT", statut: "TERMINEE", titre: title,
    date_intervention: today.rows[0].today, modele_rapport_id: options.templateId || null,
    donnees_rapport: options.data || {}, ...(options.technicianId ? { technicien_id: options.technicianId } : {}),
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return Number(response.body.id);
}
async function createUser(companyId, name, email, passwordHash, role, permissions = {}) {
  const result = await pool.query(
    "INSERT INTO utilisateurs(entreprise_id,nom,email,password,role,conditions_version,permissions) VALUES($1,$2,$3,$4,$5,'2026-07-17',$6::jsonb) RETURNING id",
    [companyId, name, email, passwordHash, role, JSON.stringify(permissions)],
  );
  return Number(result.rows[0].id);
}
function binaryParser(response, callback) {
  response.setEncoding("binary");
  let data = "";
  response.on("data", chunk => { data += chunk; });
  response.on("end", () => callback(null, Buffer.from(data, "binary")));
}
async function main() {
  assert.ok(AI_TOOL_DECLARATIONS.some(tool => tool.name === "export_report_pdf"));
  assert.equal((await pool.query("SELECT current_database() AS name")).rows[0].name, "intervium_validation");
  const companyId = Number((await pool.query("INSERT INTO entreprises(nom) VALUES('AI PDF Validation Company') RETURNING id")).rows[0].id);
  const password = "AI-PDF-Validation-Password-42!";
  const hash = await bcrypt.hash(password, 4);
  await createUser(companyId, "PDF Validation Admin", "pdf-admin@example.test", hash, "ADMIN");
  const admin = request.agent(app);
  await login(admin, "pdf-admin@example.test", password);
  await configureAi(admin, "ask_each", true);

  const preflight = await admin.post("/api/ai/chat").send({ message: "__PREFLIGHT_PDF_FAKE_PROVIDER__" });
  assert.equal(preflight.status, 201, JSON.stringify(preflight.body));
  assert.equal(preflight.body.reply, "FAKE_GEMINI_OK:__PREFLIGHT_PDF_FAKE_PROVIDER__");
  assert.equal(readFileSync(process.env.INTERVIUM_LOADER_REPORT, "utf8").split("\n").filter(Boolean).length, 1);
  assert.equal(events().filter(item => item.event === "adapter-loaded").length, 1);
  report.adapter = "VALIDÉ — /api/ai/chat réel, generateAiReply réel, clientOverride simulé, aucun appel Gemini.";
  save();

  const clientId = await createClient(admin, "Client PDF Validation");
  const templateResponse = await admin.post("/api/modeles").send({
    nom: "AI PDF Validation Template",
    description: "Template fixture for real PDF validation.",
    sections: [{ key: "pdf_marker", type: "textarea", label: "Contenu unique du modèle PDF", showWhenEmpty: true }],
    pdf_config: { footerText: "AI_PDF_FOOTER_MARKER", showPageNumbers: true },
  });
  assert.equal(templateResponse.status, 201, JSON.stringify(templateResponse.body));
  const templateId = Number(templateResponse.body.id);
  const targetId = await createReport(admin, clientId, "AI_PDF_TARGET_REPORT", { templateId, data: { pdf_marker: "AI_PDF_CONTENT_MARKER_2026" } });
  const lockedId = await createReport(admin, clientId, "AI_PDF_LOCKED_REPORT", { templateId, data: { pdf_marker: "AI_PDF_LOCKED_CONTENT_MARKER" } });
  await pool.query("UPDATE interventions SET report_locked_at=NOW() WHERE id=$1 AND entreprise_id=$2", [lockedId, companyId]);
  const otherClientId = await createClient(admin, "Other Client PDF Validation");
  const otherClientReportId = await createReport(admin, otherClientId, "AI_PDF_OTHER_CLIENT_REPORT");
  Object.assign(process.env, {
    INTERVIUM_PDF_TARGET_ID: String(targetId),
    INTERVIUM_PDF_LOCKED_ID: String(lockedId),
    INTERVIUM_PDF_CLIENT_ID: String(clientId),
    INTERVIUM_PDF_FOREIGN_CLIENT_REPORT_ID: String(otherClientReportId),
  });
  const initial = await pool.query("SELECT report_version,updated_at,modele_rapport_id FROM interventions WHERE id=$1 AND entreprise_id=$2", [targetId, companyId]);
  assert.equal(Number(initial.rows[0].modele_rapport_id), templateId);
  const reportNumber = (await pool.query("SELECT numero_rapport FROM interventions WHERE id=$1 AND entreprise_id=$2", [targetId, companyId])).rows[0].numero_rapport;

  await scenario("1. L'IA identifie l'intervention et récupère son modèle", async () => {
    const start = events().length;
    const response = await admin.post("/api/ai/chat").send({ message: "SCENARIO_EXPORT_CONFIRMED" });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    const toolEvents = events().slice(start).filter(item => item.event === "tool-response");
    const detail = toolEvents.find(item => item.toolName === "get_intervention");
    const exported = toolEvents.find(item => item.toolName === "export_report_pdf");
    assert.ok(detail, "get_intervention not called");
    assert.equal(Number(detail.output.intervention.id), targetId);
    assert.equal(detail.output.intervention.modele_rapport_nom, "AI PDF Validation Template");
    assert.ok(Array.isArray(detail.output.intervention.modele_rapport_sections));
    assert.ok(exported, "export_report_pdf not called");
    assert.equal(exported.output.confirmation_required, true);
    assert.equal(exported.output.status, "PENDING");
    assert.equal(pdfRequests.length, 0, "PDF generated before confirmation");
    return "get_intervention fournit le bon rapport et la structure du modèle; export_report_pdf reste PENDING sans générer le PDF.";
  });

  let actionId;
  await scenario("2. Aucune génération avant confirmation explicite", async () => {
    const action = await pool.query("SELECT id,status,tool_name,request->'args' AS args FROM ai_actions WHERE entreprise_id=$1 AND utilisateur_id=(SELECT id FROM utilisateurs WHERE email='pdf-admin@example.test') AND tool_name='export_report_pdf' ORDER BY created_at DESC LIMIT 1", [companyId]);
    assert.equal(action.rowCount, 1);
    actionId = action.rows[0].id;
    assert.equal(action.rows[0].status, "PENDING");
    assert.equal(Number(action.rows[0].args.id), targetId);
    assert.equal(pdfRequests.length, 0);
    const unchanged = await pool.query("SELECT report_version,updated_at FROM interventions WHERE id=$1 AND entreprise_id=$2", [targetId, companyId]);
    assert.equal(Number(unchanged.rows[0].report_version), Number(initial.rows[0].report_version));
    assert.equal(new Date(unchanged.rows[0].updated_at).getTime(), new Date(initial.rows[0].updated_at).getTime());
    return "SQL confirme PENDING, zéro requête PDF et aucune modification de l'intervention.";
  });

  let confirmationResult;
  await scenario("3. La confirmation HTTP génère réellement le PDF", async () => {
    const response = await admin.post("/api/ai/actions/" + actionId + "/confirm").send({});
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.body.action.status, "EXECUTED");
    confirmationResult = response.body.action.result;
    assert.equal(confirmationResult.http_status, 200);
    assert.equal(confirmationResult.result.download_path, "/api/interventions/" + targetId + "/pdf");
    assert.match(confirmationResult.result.filename, /\.pdf$/);
    assert.equal(pdfRequests.length, 1);
    assert.equal(pdfRequests[0].method, "GET");
    assert.equal(pdfRequests[0].status, 200);
    assert.match(pdfRequests[0].contentType || "", /application\/pdf/);
    const stored = await pool.query("SELECT status,result FROM ai_actions WHERE id=$1", [actionId]);
    assert.equal(stored.rows[0].status, "EXECUTED");
    assert.equal(stored.rows[0].result.result.download_path, "/api/interventions/" + targetId + "/pdf");
    return "La confirmation appelle GET /api/interventions/:id/pdf; action EXECUTED et chemin de téléchargement enregistrés.";
  });

  await scenario("4. Le PDF est téléchargeable, valide et lisible", async () => {
    const response = await admin.get("/api/interventions/" + targetId + "/pdf").buffer(true).parse(binaryParser);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.match(response.headers["content-type"] || "", /application\/pdf/);
    assert.match(response.headers["content-disposition"] || "", /attachment; filename="rapport-/);
    assert.ok(Buffer.isBuffer(response.body));
    assert.equal(response.body.subarray(0, 5).toString("ascii"), "%PDF-");
    writeFileSync(process.env.INTERVIUM_PDF_FILE, response.body);
    const extracted = spawnSync("pdftotext", ["-layout", process.env.INTERVIUM_PDF_FILE, "-"], { encoding: "utf8" });
    assert.equal(extracted.status, 0, extracted.stderr || "pdftotext failed");
    writeFileSync(process.env.INTERVIUM_PDF_TEXT_FILE, extracted.stdout);
    assert.match(extracted.stdout, /AI_PDF_CONTENT_MARKER_2026/);
    assert.match(extracted.stdout, /CONTENU UNIQUE DU MODÈLE PDF/i);
    assert.match(extracted.stdout, /AI_PDF_FOOTER_MARKER/);
    assert.match(extracted.stdout, new RegExp("RAPPORT N° " + reportNumber));
    assert.match(extracted.stdout, /AI PDF Validation Template/);
    const info = spawnSync("pdfinfo", [process.env.INTERVIUM_PDF_FILE], { encoding: "utf8" });
    assert.equal(info.status, 0, info.stderr || "pdfinfo failed");
    assert.match(info.stdout, /Title:\s+Rapport - AI_PDF_TARGET_REPORT/);
    report.pdfEvidence = { filename: confirmationResult.result.filename, downloadPath: confirmationResult.result.download_path, reportNumber, bytes: response.body.length, magic: response.body.subarray(0, 5).toString("ascii"), extractedText: extracted.stdout, metadata: info.stdout };
    return "Le téléchargement HTTP fournit un PDF valide; pdftotext retrouve le titre, le champ et les données du modèle ainsi que le pied de page.";
  });

  await scenario("5. Le mode allow_all exporte directement", async () => {
    await configureAi(admin, "allow_all", true);
    const before = pdfRequests.length;
    const response = await admin.post("/api/ai/chat").send({ message: "SCENARIO_EXPORT_ALLOW_ALL" });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    assert.ok(response.body.reply.includes("/api/interventions/" + targetId + "/pdf"), response.body.reply);
    assert.equal(pdfRequests.length, before + 1);
    assert.equal(pdfRequests.at(-1).status, 200);
    const action = await pool.query("SELECT status FROM ai_actions WHERE entreprise_id=$1 AND utilisateur_id=(SELECT id FROM utilisateurs WHERE email='pdf-admin@example.test') AND tool_name='export_report_pdf' ORDER BY created_at DESC LIMIT 1", [companyId]);
    assert.equal(action.rows[0].status, "EXECUTED");
    return "En mode allow_all, l'export en lecture seule est exécuté immédiatement et le lien apparaît dans la réponse IA.";
  });

  await scenario("6. Une intervention verrouillée reste exportable en lecture seule", async () => {
    const before = pdfRequests.length;
    const response = await admin.post("/api/ai/chat").send({ message: "SCENARIO_LOCKED_EXPORT" });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    assert.ok(response.body.reply.includes("/api/interventions/" + lockedId + "/pdf"), response.body.reply);
    assert.equal(pdfRequests.length, before + 1);
    assert.equal(pdfRequests.at(-1).status, 200);
    const row = await pool.query("SELECT report_locked_at,report_version FROM interventions WHERE id=$1", [lockedId]);
    assert.ok(row.rows[0].report_locked_at);
    return "Le verrouillage empêche les modifications, pas la lecture/export; le PDF est généré sans modifier le rapport.";
  });

  const techId = await createUser(companyId, "PDF Technician", "pdf-tech@example.test", hash, "TECHNICIEN", { view_all_reports: false });
  const otherTechId = await createUser(companyId, "PDF Other Technician", "pdf-other-tech@example.test", hash, "TECHNICIEN", { view_all_reports: false });
  const techOwnId = await createReport(admin, clientId, "AI_PDF_TECH_OWN", { templateId, data: { pdf_marker: "TECH_OWN_PDF_MARKER" }, technicianId: techId });
  const techOtherId = await createReport(admin, clientId, "AI_PDF_TECH_OTHER", { templateId, data: { pdf_marker: "TECH_OTHER_PDF_MARKER" }, technicianId: otherTechId });
  Object.assign(process.env, { INTERVIUM_PDF_TECH_OWN_ID: String(techOwnId), INTERVIUM_PDF_TECH_OTHER_ID: String(techOtherId) });
  const tech = request.agent(app);
  await login(tech, "pdf-tech@example.test", password);
  await configureAi(tech, "allow_all", true);

  await security("Technicien : export de sa propre intervention autorisé", async () => {
    const before = pdfRequests.length;
    const response = await tech.post("/api/ai/chat").send({ message: "SECURITY_TECH_OWN" });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    assert.ok(response.body.reply.includes("/api/interventions/" + techOwnId + "/pdf"));
    assert.equal(pdfRequests.length, before + 1);
    assert.equal(pdfRequests.at(-1).status, 200);
    return "Le technicien peut exporter le rapport qui lui est attribué.";
  });

  await security("Technicien : rapport d'un autre technicien interdit", async () => {
    const before = pdfRequests.length;
    await tech.post("/api/ai/chat").send({ message: "SECURITY_TECH_OTHER" }).expect(201);
    assert.equal(pdfRequests.length, before + 1);
    assert.equal(pdfRequests.at(-1).status, 404);
    const action = await pool.query("SELECT status,error_message FROM ai_actions WHERE utilisateur_id=$1 AND tool_name='export_report_pdf' AND request->'args'->>'id'=$2 ORDER BY created_at DESC LIMIT 1", [techId, String(techOtherId)]);
    assert.equal(action.rows[0].status, "FAILED");
    assert.match(action.rows[0].error_message, /introuvable/i);
    return "view_all_reports=false empêche l'export du rapport d'un autre technicien.";
  });

  const clientUserId = await createUser(companyId, "PDF Client User", "pdf-client@example.test", hash, "CLIENT");
  await pool.query("UPDATE clients SET utilisateur_id=$1 WHERE id=$2 AND entreprise_id=$3", [clientUserId, clientId, companyId]);
  const clientAgent = request.agent(app);
  await login(clientAgent, "pdf-client@example.test", password);
  await configureAi(clientAgent, "allow_all", true);

  await security("Compte CLIENT : export de son propre rapport autorisé", async () => {
    const before = pdfRequests.length;
    const response = await clientAgent.post("/api/ai/chat").send({ message: "SECURITY_CLIENT_OWN" });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    assert.ok(response.body.reply.includes("/api/interventions/" + targetId + "/pdf"));
    assert.equal(pdfRequests.length, before + 1);
    assert.equal(pdfRequests.at(-1).status, 200);
    return "Le compte CLIENT peut exporter un rapport rattaché à son client.";
  });

  await security("Compte CLIENT : rapport d'un autre client interdit", async () => {
    const before = pdfRequests.length;
    await clientAgent.post("/api/ai/chat").send({ message: "SECURITY_CLIENT_OTHER" }).expect(201);
    assert.equal(pdfRequests.length, before + 1);
    assert.equal(pdfRequests.at(-1).status, 404);
    return "La route PDF masque un rapport rattaché à un autre client.";
  });

  await security("Isolation inter-entreprises", async () => {
    const foreignCompanyId = Number((await pool.query("INSERT INTO entreprises(nom) VALUES('AI PDF Foreign Company') RETURNING id")).rows[0].id);
    await createUser(foreignCompanyId, "Foreign PDF Admin", "pdf-foreign-admin@example.test", hash, "ADMIN");
    const foreignAgent = request.agent(app);
    await login(foreignAgent, "pdf-foreign-admin@example.test", password);
    await configureAi(foreignAgent, "allow_all", true);
    const foreignClientId = await createClient(foreignAgent, "Foreign PDF Client");
    const foreignReportId = await createReport(foreignAgent, foreignClientId, "AI_PDF_FOREIGN_REPORT");
    process.env.INTERVIUM_PDF_FOREIGN_REPORT_ID = String(foreignReportId);
    const before = pdfRequests.length;
    await admin.post("/api/ai/chat").send({ message: "SECURITY_FOREIGN" }).expect(201);
    assert.equal(pdfRequests.length, before + 1);
    assert.equal(pdfRequests.at(-1).status, 404);
    return "Une session d'entreprise ne peut pas exporter le rapport d'une autre entreprise.";
  });

  await security("Permission IA Documents désactivée", async () => {
    await configureAi(admin, "allow_all", false);
    const before = pdfRequests.length;
    await admin.post("/api/ai/chat").send({ message: "SECURITY_DISABLED_CATEGORY" }).expect(201);
    assert.equal(pdfRequests.length, before);
    await configureAi(admin, "allow_all", true);
    return "La permission documents désactivée bloque l'outil avant toute requête PDF.";
  });

  report.counts = {
    scenarios: report.scenarios.length,
    scenariosPassed: report.scenarios.filter(item => item.status === "VALIDÉ").length,
    securityChecks: report.securityChecks.length,
    securityPassed: report.securityChecks.filter(item => item.status === "VALIDÉ").length,
    pdfRequests: pdfRequests.length,
    pdfRequestsSuccessful: pdfRequests.filter(item => item.status === 200).length,
    fakeProviderCalls: events().filter(item => item.event === "fake-provider-called").length,
    toolResponses: events().filter(item => item.event === "tool-response").length,
  };
  report.overall = report.scenarios.every(item => item.status === "VALIDÉ") && report.securityChecks.every(item => item.status === "VALIDÉ") ? "VALIDÉ" : "ÉCHEC";
  save();
  log("[BILAN] " + report.counts.scenariosPassed + "/" + report.counts.scenarios + " scénarios; " + report.counts.securityPassed + "/" + report.counts.securityChecks + " contrôles sécurité; " + report.counts.pdfRequestsSuccessful + "/" + report.counts.pdfRequests + " requêtes PDF HTTP réussies; aucun appel Gemini réel.");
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
} finally {
  if (server) await new Promise(resolve => server.close(resolve));
  await pool.end().catch(() => {});
}
const finalExitCode = report.overall === "VALIDÉ" ? 0 : 1;
log("[PROCESS EXIT CODE] " + finalExitCode);
process.exitCode = finalExitCode;
