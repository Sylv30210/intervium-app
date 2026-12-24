import test from "node:test";
import assert from "node:assert/strict";

test("API CRUD et isolation multi-tenant sur PostgreSQL", { skip: process.env.RUN_INTEGRATION_TESTS !== "true" }, async (t) => {
    const [{ default: request }, { default: bcrypt }, { runMigrations }, { app }, { default: pool }, { default: sharp }, { createPersistentRateLimiter }, { generate, generateSecret }, { encryptSecret }] = await Promise.all([
        import("supertest"), import("bcryptjs"), import("../database/migrate.js"), import("../server.js"), import("../config/database.js"), import("sharp"), import("../middleware/security.js"), import("otplib"), import("../services/secret-box.js"),
    ]);
    const originalPoolQuery = pool.query.bind(pool);
    pool.query = async (sql, values, ...options) => {
        if (typeof sql === "string" && sql.includes("INSERT INTO rate_limits") && String(values?.[0] ?? "").startsWith("api:")) {
            return { rows: [{ request_count: 1, reset_at: new Date(Date.now() + 15 * 60 * 1000) }] };
        }
        return originalPoolQuery(sql, values, ...options);
    };
    await runMigrations();
    const limiterName = `integration-${Date.now()}-${Math.random()}`;
    const limiterOptions = { name: limiterName, windowMs: 60_000, max: 12, message: "Trop de requêtes." };
    const limiterA = createPersistentRateLimiter(limiterOptions);
    const limiterB = createPersistentRateLimiter(limiterOptions);
    const originalRandom = Math.random;
    Math.random = () => 1;
    try {
        let allowed = 0;
        let limited = 0;
        await Promise.all(Array.from({ length: 30 }, (_, index) => {
            const limiter = index % 2 ? limiterA : limiterB;
            const res = {
                set() { return this; },
                status(code) { this.statusCode = code; return this; },
                json() { return this; },
            };
            return limiter({ ip: "192.0.2.240", socket: {} }, res, () => { allowed += 1; })
                .then(() => { if (res.statusCode === 429) limited += 1; });
        }));
        assert.equal(allowed, 12);
        assert.equal(limited, 18);
    } finally {
        Math.random = originalRandom;
        await pool.query("DELETE FROM rate_limits WHERE limiter_key LIKE $1", [`${limiterName}:%`]);
    }

    const password = "Integration-Test-Password-42!";
    const hash = await bcrypt.hash(password, 4);
    process.env.TOTP_ENCRYPTION_KEY ||= "integration-test-totp-encryption-key-123456";
    const adminTotpSecret = generateSecret();
    const adminTotpEncrypted = encryptSecret(adminTotpSecret);
    const adminTotpCode = await generate({ secret: adminTotpSecret });
    const firstCompany = await pool.query("INSERT INTO entreprises(nom) VALUES('Tenant A') RETURNING id");
    const secondCompany = await pool.query("INSERT INTO entreprises(nom) VALUES('Tenant B') RETURNING id");
    const admin = await pool.query(
        `INSERT INTO utilisateurs(entreprise_id,nom,email,password,role,conditions_version,totp_secret_chiffre,totp_active)
         VALUES($1,'Admin A','admin-a@example.test',$2,'ADMIN','2026-07-17',$3,TRUE) RETURNING id`,
        [firstCompany.rows[0].id, hash, adminTotpEncrypted]
    );
    await pool.query(
        `INSERT INTO utilisateurs(entreprise_id,nom,email,password,role,conditions_version)
         VALUES($1,'Admin B','admin-b@example.test',$2,'ADMIN','2026-07-17')`,
        [secondCompany.rows[0].id, hash]
    );
    const setupAgent = request.agent(app);
    const setupStart = await setupAgent.post("/api/auth/login")
        .send({ email: "admin-b@example.test", password })
        .expect(200);
    assert.equal(setupStart.body.mfa_setup_required, true);
    await setupAgent.post("/api/auth/totp/skip")
        .send({ setup_token: setupStart.body.setup_token })
        .expect(204);
    await setupAgent.get("/api/auth/me").expect(200);

    const optionalSetupStart = await request.agent(app).post("/api/auth/login")
        .send({ email: "admin-b@example.test", password })
        .expect(200);
    const setupSecret = await request.agent(app).post("/api/auth/totp/setup")
        .send({ setup_token: optionalSetupStart.body.setup_token })
        .expect(200);
    const setupCode = await generate({ secret: setupSecret.body.secret });
    await request(app).post("/api/auth/totp/confirm")
        .send({ setup_token: optionalSetupStart.body.setup_token, code: setupCode })
        .expect(200);
    const enrolledAdmin = request.agent(app);
    await enrolledAdmin.post("/api/auth/login")
        .send({ email: "admin-b@example.test", password, totp_code: await generate({ secret: setupSecret.body.secret }) })
        .expect(200);
    await enrolledAdmin.get("/api/auth/me").expect(200);

    await request(app).post("/api/auth/login")
        .send({ email: "admin-a@example.test", password })
        .expect(401);
    const agent = request.agent(app);
    await agent.post("/api/auth/login").send({ email: "admin-a@example.test", password, totp_code: adminTotpCode }).expect(200);
    const defaultAiSettings = await agent.get("/api/ai/settings").expect(200);
    assert.equal(defaultAiSettings.body.settings.mode, "ask_each");
    await agent.put("/api/ai/settings").send({
        mode: "deny_all",
        category_permissions: { clients: false, equipements: true, interventions: true, modeles: true, documents: true, equipe: true, parametres: false },
    }).expect(200);
    const deniedAiSettings = await agent.get("/api/ai/settings").expect(200);
    assert.equal(deniedAiSettings.body.settings.mode, "deny_all");
    assert.equal(deniedAiSettings.body.settings.category_permissions.clients, false);
    await agent.put("/api/ai/settings").send({
        mode: "ask_each",
        category_permissions: { clients: true, equipements: true, interventions: true, modeles: true, documents: true, equipe: true, parametres: false },
    }).expect(200);
    await agent.get("/api/ai/actions").expect(200);

    const { runAiTool, confirmAiAction } = await import("../services/ai-tools.js");
    const { generateAiReply } = await import("../services/ai.js");
    const aiSession = await pool.query(
        `SELECT u.id,u.entreprise_id,u.role,u.nom,u.session_version,s.id AS session_id
         FROM utilisateurs u JOIN user_sessions s ON s.utilisateur_id=u.id AND s.entreprise_id=u.entreprise_id
         WHERE u.id=$1 AND s.revoked_at IS NULL AND s.expires_at>NOW()
         ORDER BY s.expires_at DESC LIMIT 1`,
        [admin.rows[0].id]
    );
    assert.equal(aiSession.rowCount, 1);
    const aiUser = { ...aiSession.rows[0], home_entreprise_id: aiSession.rows[0].entreprise_id };
    const internalServer = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => internalServer.once("listening", resolve));
    const previousPort = process.env.PORT;
    process.env.PORT = String(internalServer.address().port);
    const aiContext = {
        user: aiUser,
        baseUrl: `http://127.0.0.1:${internalServer.address().port}`,
        conversationId: null,
        toolCallId: "integration-ai-create-client",
    };
    try {
        await agent.put("/api/ai/settings").send({
            mode: "deny_all",
            category_permissions: { clients: true, equipements: true, interventions: true, modeles: true, documents: true, equipe: true, parametres: false },
        }).expect(200);
        const deniedAction = await runAiTool("create_client", { nom: "AI must not create this" }, aiContext);
        assert.match(deniedAction.error, /Tout refuser/);
        const deniedRead = await runAiTool("search_clients", { query: "Client" }, aiContext);
        assert.match(deniedRead.error, /Tout refuser/);

        await agent.put("/api/ai/settings").send({
            mode: "allow_all",
            category_permissions: { clients: false, equipements: false, interventions: false, modeles: false, documents: false, equipe: false, parametres: false },
        }).expect(200);
        for (const [tool, args] of [
            ["search_clients", { query: "Client" }],
            ["get_client", { id: 1 }],
            ["get_client_history", { id: 1 }],
            ["search_equipements", { query: "Pompe" }],
            ["search_interventions", { query: "Rapport" }],
            ["search_report_templates", { query: "Modèle" }],
            ["search_technicians", { query: "Tech" }],
            ["get_email_connections", {}],
            ["get_company_settings", {}],
            ["global_search", { query: "Client" }],
            ["clients_without_recent_interventions", {}],
            ["get_notifications", {}],
            ["get_activity_history", {}],
            ["search_commercial_documents", { query: "DEVIS" }],
        ]) {
            const blocked = await runAiTool(tool, args, aiContext);
            assert.ok(blocked.error, `${tool} must respect its disabled category`);
        }

        await agent.put("/api/ai/settings").send({
            mode: "ask_each",
            category_permissions: { clients: true, equipements: true, interventions: true, modeles: true, documents: true, equipe: true, parametres: false },
        }).expect(200);
        const pendingAction = await runAiTool("create_client", { nom: "Client créé par IA" }, aiContext);
        assert.equal(pendingAction.confirmation_required, true);
        const duplicateAction = await runAiTool("create_client", { nom: "Client créé par IA" }, aiContext);
        assert.equal(duplicateAction.action_id, pendingAction.action_id);
        const confirmedAction = await confirmAiAction(pendingAction.action_id, aiContext);
        assert.equal(confirmedAction.status, 200);
        assert.equal(confirmedAction.action.status, "EXECUTED");
        const aiClientCount = await pool.query(
            "SELECT COUNT(*)::INTEGER AS count FROM clients WHERE entreprise_id=$1 AND nom='Client créé par IA'",
            [firstCompany.rows[0].id]
        );
        assert.equal(aiClientCount.rows[0].count, 1);

        await agent.put("/api/ai/settings").send({
            mode: "allow_all",
            category_permissions: { clients: true, equipements: true, interventions: true, modeles: true, documents: true, equipe: true, parametres: false },
        }).expect(200);
        const automaticAction = await runAiTool("create_client", { nom: "Client IA automatique" }, { ...aiContext, toolCallId: "integration-ai-auto-client" });
        assert.equal(automaticAction.action_completed, true);
        const automaticClientId = Number(automaticAction.result.id);
        assert.ok(Number.isSafeInteger(automaticClientId));
        const injectionGuardedAction = await runAiTool("create_client", { nom: "Action issue de données non fiables" }, { ...aiContext, toolCallId: "integration-ai-untrusted-write", forceConfirmation: true });
        assert.equal(injectionGuardedAction.confirmation_required, true);
        await agent.post("/api/ai/actions/" + injectionGuardedAction.action_id + "/reject").send({}).expect(200);

        const machineAction = await runAiTool("create_equipment", {
            client_id: automaticClientId, type: "Pompe", marque: "Test", modele: "AI-Model", numero_serie: "AI-INT-001",
        }, { ...aiContext, toolCallId: "integration-ai-auto-equipment" });
        assert.equal(machineAction.action_completed, true);
        const reportAction = await runAiTool("create_report", {
            client_id: automaticClientId, equipement_id: Number(machineAction.result.id),
            titre: "Rapport IA integration", creation_type: "PLANIFIEE",
            date_intervention: "2026-12-23", compte_rendu: "Rapport créé via les outils métier.",
            donnees_rapport: {},
        }, { ...aiContext, toolCallId: "integration-ai-auto-report" });
        assert.equal(reportAction.confirmation_required, true, "create_report must always require confirmation, including allow_all.");
        const pendingReport = await pool.query("SELECT status FROM ai_actions WHERE id=$1", [reportAction.action_id]);
        assert.equal(pendingReport.rows[0]?.status, "PENDING");
        const beforeReportConfirmation = await pool.query(
            "SELECT COUNT(*)::INTEGER AS count FROM interventions WHERE entreprise_id=$1 AND titre='Rapport IA integration'",
            [aiContext.user.entreprise_id]
        );
        assert.equal(beforeReportConfirmation.rows[0].count, 0, "No intervention may exist before explicit confirmation.");
        const reportConfirmation = await agent.post("/api/ai/actions/" + reportAction.action_id + "/confirm").send({}).expect(200);
        assert.equal(reportConfirmation.body.action.status, "EXECUTED");
        const createdReport = reportConfirmation.body.action.result.result;
        assert.equal(createdReport.statut, "PLANIFIEE");
        assert.match(createdReport.numero_rapport, /^\d{4}-\d{4}$/);
        const reportActionResult = createdReport;
        const reportAfterConfirmation = await pool.query(
            "SELECT id,numero_rapport,statut FROM interventions WHERE entreprise_id=$1 AND titre='Rapport IA integration'",
            [aiContext.user.entreprise_id]
        );
        assert.equal(reportAfterConfirmation.rowCount, 1);
        assert.equal(Number(reportAfterConfirmation.rows[0].id), Number(reportActionResult.id));
        const replayedReportConfirmation = await agent.post("/api/ai/actions/" + reportAction.action_id + "/confirm").send({}).expect(404);
        assert.match(replayedReportConfirmation.body.error, /introuvable/);
        const reportAfterReplay = await pool.query(
            "SELECT COUNT(*)::INTEGER AS count FROM interventions WHERE entreprise_id=$1 AND titre='Rapport IA integration'",
            [aiContext.user.entreprise_id]
        );
        assert.equal(reportAfterReplay.rows[0].count, 1, "Repeated confirmation must not create a duplicate.");

        const updatedEquipment = await runAiTool("update_equipment", {
            id: Number(machineAction.result.id), client_id: automaticClientId, type: "Pompe modifiée",
            marque: "Test", modele: "AI-Model", numero_serie: "AI-INT-001",
        }, { ...aiContext, toolCallId: "integration-ai-update-equipment" });
        assert.equal(updatedEquipment.action_completed, true);
        const disposableEquipment = await runAiTool("create_equipment", {
            client_id: automaticClientId, type: "Machine à supprimer", numero_serie: "AI-INT-DELETE-001",
        }, { ...aiContext, toolCallId: "integration-ai-create-equipment-delete" });
        assert.equal(disposableEquipment.action_completed, true);
        const equipmentDelete = await runAiTool("delete_equipment", { id: Number(disposableEquipment.result.id) }, {
            ...aiContext, toolCallId: "integration-ai-delete-equipment",
        });
        assert.equal(equipmentDelete.confirmation_required, true);
        assert.equal((await confirmAiAction(equipmentDelete.action_id, aiContext)).status, 200);

        const disposableReport = await runAiTool("create_report", {
            client_id: automaticClientId, titre: "Rapport IA à supprimer", creation_type: "PLANIFIEE",
            statut: "PLANIFIEE", date_intervention: "2026-12-24", donnees_rapport: {},
        }, { ...aiContext, toolCallId: "integration-ai-create-report-delete" });
        assert.equal(disposableReport.confirmation_required, true);
        const disposableReportConfirmation = await agent.post("/api/ai/actions/" + disposableReport.action_id + "/confirm").send({}).expect(200);
        const disposableReportId = Number(disposableReportConfirmation.body.action.result.result.id);
        const reportDelete = await runAiTool("delete_report", { id: disposableReportId }, {
            ...aiContext, toolCallId: "integration-ai-delete-report",
        });
        assert.equal(reportDelete.confirmation_required, true);
        assert.equal((await confirmAiAction(reportDelete.action_id, aiContext)).status, 200);

        const disposableClient = await runAiTool("create_client", { nom: "Client IA à supprimer" }, {
            ...aiContext, toolCallId: "integration-ai-create-client-delete",
        });
        assert.equal(disposableClient.action_completed, true);
        const clientDelete = await runAiTool("delete_client", { id: Number(disposableClient.result.id) }, {
            ...aiContext, toolCallId: "integration-ai-delete-client",
        });
        assert.equal(clientDelete.confirmation_required, true);
        assert.equal((await confirmAiAction(clientDelete.action_id, aiContext)).status, 200);

        const updatedClient = await runAiTool("update_client", {
            id: automaticClientId, nom: "Client IA automatique modifié", email: "client@example.test", report_emails: [],
        }, { ...aiContext, toolCallId: "integration-ai-update-client" });
        assert.equal(updatedClient.action_completed, true);

        let mockRound = 0;
        const mockGeminiClient = { models: { generateContent: async () => {
            mockRound += 1;
            if (mockRound === 1) return { functionCalls: [{ name: "get_client", args: { id: automaticClientId }, id: "integration-ai-mock-read" }] };
            if (mockRound === 2) return { functionCalls: [{ name: "update_client", args: { id: automaticClientId, nom: "Nom injecté depuis une fiche" }, id: "integration-ai-mock-update" }] };
            return { text: "La modification est préparée et attend votre confirmation." };
        } } };
        const mockedAiReply = await generateAiReply({
            message: "Consulte puis modifie le client.", history: [], user: aiContext.user,
            conversationId: null, baseUrl: aiContext.baseUrl, clientOverride: mockGeminiClient,
        });
        assert.equal(mockedAiReply.toolCalls, 2);
        assert.match(mockedAiReply.reply, /attend votre confirmation/);
        const guardedUpdate = await pool.query("SELECT id,status FROM ai_actions WHERE tool_call_id=$1", ["integration-ai-mock-update"]);
        assert.equal(guardedUpdate.rows[0]?.status, "PENDING");
        const clientAfterUntrustedRead = await pool.query("SELECT nom FROM clients WHERE id=$1 AND entreprise_id=$2", [automaticClientId, aiContext.user.entreprise_id]);
        assert.equal(clientAfterUntrustedRead.rows[0]?.nom, "Client IA automatique modifié");
        await agent.post("/api/ai/actions/" + guardedUpdate.rows[0].id + "/reject").send({}).expect(200);

        const contactCreated = await runAiTool("create_client_contact", {
            client_id: automaticClientId, nom: "Contact IA", email: "contact@example.test", fonction: "Test", telephone: "0102030405",
            destinataire_rapport: true,
        }, { ...aiContext, toolCallId: "integration-ai-create-contact" });
        assert.equal(contactCreated.action_completed, true);
        const contactId = Number(contactCreated.result.id);
        assert.ok(Number.isSafeInteger(contactId));

        const noEquipmentReport = await runAiTool("create_report", {
            client_id: automaticClientId, titre: "Rapport IA sans équipement",
            creation_type: "PLANIFIEE", statut: "PLANIFIEE",
            date_intervention: "2026-12-24", compte_rendu: "Intervention sans machine.",
            donnees_rapport: {},
        }, { ...aiContext, toolCallId: "integration-ai-report-no-equipment" });
        assert.equal(noEquipmentReport.confirmation_required, true);
        const noEquipmentConfirmation = await agent.post("/api/ai/actions/" + noEquipmentReport.action_id + "/confirm").send({}).expect(200);
        assert.equal(noEquipmentConfirmation.body.action.status, "EXECUTED");
        const noEquipmentReportId = Number(noEquipmentConfirmation.body.action.result.result.id);
        const firstReportNumber = reportActionResult.numero_rapport.split("-");
        const laterReportNumber = noEquipmentConfirmation.body.action.result.result.numero_rapport.split("-");
        assert.equal(laterReportNumber[0], firstReportNumber[0]);
        assert.equal(Number(laterReportNumber[1]), Number(firstReportNumber[1]) + 1,
            "The next active intervention must receive the next available annual sequence.");
        const duplicateReportNumbers = await pool.query(
            "SELECT COUNT(*)::INTEGER AS total, COUNT(DISTINCT numero_rapport)::INTEGER AS unique_total FROM interventions WHERE entreprise_id=$1 AND numero_rapport IS NOT NULL",
            [aiContext.user.entreprise_id]
        );
        assert.equal(duplicateReportNumbers.rows[0].total, duplicateReportNumbers.rows[0].unique_total,
            "No two active interventions may share an annual report number.");

        const completeClientFiche = await runAiTool("get_client", {
            id: automaticClientId, limit: 50, offset: 0,
        }, aiContext);
        assert.equal(Number(completeClientFiche.client.id), automaticClientId);
        for (const key of ["equipements", "interventions", "contacts", "devis"]) {
            assert.ok(Array.isArray(completeClientFiche[key]), `get_client must return ${key}`);
        }
        assert.ok(completeClientFiche.equipements.some((entry) => Number(entry.id) === Number(machineAction.result.id)));
        assert.ok(completeClientFiche.interventions.some((entry) => Number(entry.id) === Number(reportActionResult.id)));
        assert.ok(completeClientFiche.interventions.some((entry) => Number(entry.id) === noEquipmentReportId));
        assert.ok(completeClientFiche.contacts.some((entry) => Number(entry.id) === contactId));

        await agent.put("/api/ai/settings").send({
            mode: "allow_all",
            category_permissions: { clients: true, equipements: true, interventions: true, modeles: true, documents: false, equipe: true, parametres: false },
        }).expect(200);
        const clientFicheWithoutQuotePermission = await runAiTool("get_client", {
            id: automaticClientId, limit: 50, offset: 0,
        }, aiContext);
        assert.deepEqual(clientFicheWithoutQuotePermission.devis, []);
        await agent.put("/api/ai/settings").send({
            mode: "allow_all",
            category_permissions: { clients: true, equipements: true, interventions: true, modeles: true, documents: true, equipe: true, parametres: false },
        }).expect(200);

        const historyPageOne = await runAiTool("get_client_history", {
            id: automaticClientId, limit: 1, offset: 0,
        }, aiContext);
        const historyPageTwo = await runAiTool("get_client_history", {
            id: automaticClientId, limit: 1, offset: 1,
        }, aiContext);
        assert.equal(historyPageOne.pagination.total, 2);
        assert.equal(historyPageOne.interventions.length, 1);
        assert.equal(historyPageTwo.interventions.length, 1);
        assert.equal(historyPageTwo.pagination.total, historyPageOne.pagination.total, "The total must remain stable across pages.");
        assert.equal(Number(historyPageOne.interventions[0].id), Number(noEquipmentReportId), "The most recent intervention must appear first.");
        assert.equal(Number(historyPageTwo.interventions[0].id), Number(reportActionResult.id));
        const historyRows = [...historyPageOne.interventions, ...historyPageTwo.interventions];
        assert.ok(historyRows.some((entry) => Number(entry.id) === Number(noEquipmentReportId) && entry.equipement_type === null));
        assert.ok(historyRows.some((entry) => Number(entry.id) === Number(reportActionResult.id)));
        const foreignHistoryClient = await pool.query(
            "INSERT INTO clients(entreprise_id,nom) VALUES($1,'Client externe IA') RETURNING id",
            [secondCompany.rows[0].id],
        );
        const foreignClientHistory = await runAiTool("get_client_history", {
            id: Number(foreignHistoryClient.rows[0].id), limit: 50, offset: 0,
        }, aiContext);
        assert.match(foreignClientHistory.error || "", /introuvable ou inaccessible/);
        const contactUpdate = await runAiTool("update_client_contact", {
            client_id: automaticClientId, contact_id: contactId, nom: "Contact IA modifié", email: "contact@example.test",
            fonction: "Test", telephone: "0102030405", destinataire_rapport: true,
        }, { ...aiContext, toolCallId: "integration-ai-update-contact" });
        assert.equal(contactUpdate.confirmation_required, true);
        const contactUpdated = await confirmAiAction(contactUpdate.action_id, aiContext);
        assert.equal(contactUpdated.status, 200);
        const contactDelete = await runAiTool("delete_client_contact", {
            client_id: automaticClientId, contact_id: contactId,
        }, { ...aiContext, toolCallId: "integration-ai-delete-contact" });
        assert.equal(contactDelete.confirmation_required, true);
        assert.equal((await confirmAiAction(contactDelete.action_id, aiContext)).status, 200);

        const templateCreated = await runAiTool("create_report_template", {
            nom: "Modèle IA integration", description: "Modèle de test IA", sections: [], pdf_config: {},
        }, { ...aiContext, toolCallId: "integration-ai-create-template" });
        assert.equal(templateCreated.action_completed, true);
        const templateId = Number(templateCreated.result.id);
        assert.ok(Number.isSafeInteger(templateId));
        const templateSearch = await runAiTool("search_report_templates", { query: "Modèle IA integration" }, aiContext);
        assert.ok(templateSearch.modeles.some((entry) => Number(entry.id) === templateId));
        const templateUpdate = await runAiTool("update_report_template", {
            id: templateId, nom: "Modèle IA integration modifié", description: "Modèle modifié", sections: [], pdf_config: {}, actif: true,
        }, { ...aiContext, toolCallId: "integration-ai-update-template" });
        assert.equal(templateUpdate.confirmation_required, true);
        assert.equal((await confirmAiAction(templateUpdate.action_id, aiContext)).status, 200);
        const templateDelete = await runAiTool("delete_report_template", { id: templateId }, {
            ...aiContext, toolCallId: "integration-ai-delete-template",
        });
        assert.equal(templateDelete.confirmation_required, true);
        assert.equal((await confirmAiAction(templateDelete.action_id, aiContext)).status, 200);

        const commercialDocument = await runAiTool("create_commercial_document", {
            client_id: automaticClientId, type: "DEVIS", statut: "BROUILLON", devise: "EUR",
            lignes: [{ description: "Prestation de test", quantite: 1, prix_unitaire: 100, taux_tva: 20 }],
        }, { ...aiContext, toolCallId: "integration-ai-create-commercial-document" });
        assert.equal(commercialDocument.confirmation_required, true);
        const commercialDocumentConfirmation = await confirmAiAction(commercialDocument.action_id, aiContext);
        assert.equal(commercialDocumentConfirmation.status, 200);
        const commercialDocumentId = Number(commercialDocumentConfirmation.action.result.result.id);
        assert.ok(Number.isSafeInteger(commercialDocumentId));
        const commercialSearch = await runAiTool("search_commercial_documents", { query: commercialDocumentConfirmation.action.result.result.numero }, aiContext);
        assert.ok(commercialSearch.documents.some((entry) => Number(entry.id) === commercialDocumentId));
        const commercialUpdate = await runAiTool("update_commercial_document", {
            id: commercialDocumentId, client_id: automaticClientId, type: "DEVIS", statut: "BROUILLON", devise: "EUR",
            lignes: [{ description: "Prestation modifiée", quantite: 2, prix_unitaire: 75, taux_tva: 20 }],
        }, { ...aiContext, toolCallId: "integration-ai-update-commercial-document" });
        assert.equal(commercialUpdate.confirmation_required, true);
        assert.equal((await confirmAiAction(commercialUpdate.action_id, aiContext)).status, 200);
        const commercialDelete = await runAiTool("delete_commercial_document", { id: commercialDocumentId }, {
            ...aiContext, toolCallId: "integration-ai-delete-commercial-document",
        });
        assert.equal(commercialDelete.confirmation_required, true);
        assert.equal((await confirmAiAction(commercialDelete.action_id, aiContext)).status, 200);

        const interventionDetails = await runAiTool("get_intervention", { id: Number(reportActionResult.id) }, aiContext);
        assert.equal(Number(interventionDetails.intervention.id), Number(reportActionResult.id));
        const interventionSearch = await runAiTool("search_interventions", { query: "Rapport IA integration" }, aiContext);
        assert.ok(interventionSearch.interventions.some((entry) => Number(entry.id) === Number(reportActionResult.id)));
        const clientDetails = await runAiTool("get_client", { id: automaticClientId }, aiContext);
        assert.equal(Number(clientDetails.client.id), automaticClientId);
        assert.equal(clientDetails.client.email, "client@example.test");
        const clientContactDetails = await runAiTool("get_client", { id: automaticClientId, include_contact_details: true }, aiContext);
        assert.equal(clientContactDetails.client.email, "client@example.test");
        const clientSearch = await runAiTool("search_clients", { query: "Client IA automatique modifié" }, aiContext);
        assert.ok(clientSearch.clients.some((entry) => Number(entry.id) === automaticClientId));
        assert.equal(Object.hasOwn(clientSearch.clients[0], "email"), false);
        const equipmentDetails = await runAiTool("get_equipement", { id: Number(machineAction.result.id) }, aiContext);
        assert.equal(Number(equipmentDetails.equipement.id), Number(machineAction.result.id));
        const equipmentSearch = await runAiTool("search_equipements", { query: "AI-Model" }, aiContext);
        assert.ok(equipmentSearch.equipements.some((entry) => Number(entry.id) === Number(machineAction.result.id)));
        const dormantClients = await runAiTool("clients_without_recent_interventions", { months: 6 }, aiContext);
        assert.ok(Array.isArray(dormantClients.clients));
        assert.equal(dormantClients.clients.some((entry) => Object.hasOwn(entry, "email")), false);
        const upcomingInterventions = await runAiTool("get_upcoming_interventions", {}, aiContext);
        assert.ok(Array.isArray(upcomingInterventions.interventions));
        const interventionStatistics = await runAiTool("get_intervention_statistics", {}, aiContext);
        assert.ok(interventionStatistics.statistiques);
        const technicianSearch = await runAiTool("search_technicians", { query: "Technicien" }, aiContext);
        assert.ok(Array.isArray(technicianSearch.techniciens));
        const globalSearchResult = await runAiTool("global_search", { query: "Client IA automatique modifié" }, aiContext);
        assert.ok(globalSearchResult && typeof globalSearchResult === "object");
        const equipmentHistory = await runAiTool("get_equipment_history", { id: Number(machineAction.result.id) }, aiContext);
        assert.ok(Array.isArray(equipmentHistory.interventions));
        const notificationList = await runAiTool("get_notifications", {}, aiContext);
        assert.ok(Array.isArray(notificationList.items));
        const emailConnections = await runAiTool("get_email_connections", {}, aiContext);
        assert.ok(Array.isArray(emailConnections.connections));
        const activityHistory = await runAiTool("get_activity_history", {}, aiContext);
        assert.ok(Array.isArray(activityHistory.items));
        const companySettingsDenied = await runAiTool("get_company_settings", {}, aiContext);
        assert.match(companySettingsDenied.error, /désactivée/);
        await agent.put("/api/ai/settings").send({
            mode: "allow_all",
            category_permissions: { clients: true, equipements: true, interventions: true, modeles: true, documents: true, equipe: true, parametres: true },
        }).expect(200);
        const previousGeminiKey = process.env.GEMINI_API_KEY;
        delete process.env.GEMINI_API_KEY;
        try {
            const secretText = "Vérifie cette clé api_key=AIzaSyDUMMYKEY012345678901234567890123 et Bearer abcdefghijklmnopqrstuvwxyz012345";
            const failedChat = await agent.post("/api/ai/chat").send({ message: secretText }).expect(503);
            assert.equal(failedChat.body.code, "AI_NOT_CONFIGURED");
            assert.ok(failedChat.body.conversation?.id);
            const persistedFailure = await agent.get(`/api/ai/conversations/${failedChat.body.conversation.id}`).expect(200);
            const persistedText = persistedFailure.body.messages.map((entry) => entry.content).join("\\n");
            assert.doesNotMatch(persistedText, /AIzaSyDUMMYKEY|abcdefghijklmnopqrstuvwxyz012345/);
            assert.match(persistedText, /secret masqué/);
            assert.match(persistedFailure.body.messages.at(-1).content, /pas configuré/);
        } finally {
            if (previousGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
            else process.env.GEMINI_API_KEY = previousGeminiKey;
        }
        const companySettings = await runAiTool("get_company_settings", {}, aiContext);
        assert.ok(companySettings.entreprise?.nom);
        const systemStatus = await runAiTool("get_system_status", {}, aiContext);
        assert.ok(Number.isFinite(systemStatus.database_bytes));
        const pendingReportUpdate = await runAiTool("update_report", {
            id: Number(reportActionResult.id), compte_rendu: "Modification soumise à confirmation.",
        }, { ...aiContext, toolCallId: "integration-ai-report-update" });
        assert.equal(pendingReportUpdate.confirmation_required, true);
        const confirmedReportUpdate = await confirmAiAction(pendingReportUpdate.action_id, aiContext);
        assert.equal(confirmedReportUpdate.status, 200);
        assert.equal(confirmedReportUpdate.action.status, "EXECUTED");

        const pdfExportAction = await runAiTool("export_report_pdf", { id: Number(reportActionResult.id) }, {
            ...aiContext, toolCallId: "integration-ai-export-pdf",
        });
        assert.equal(pdfExportAction.action_completed, true);
        assert.equal(pdfExportAction.result.download_path, `/api/interventions/${Number(reportActionResult.id)}/pdf`);

        await pool.query("UPDATE interventions SET report_locked_at=NOW() WHERE id=$1", [Number(reportActionResult.id)]);
        const lockedReportUpdate = await runAiTool("update_report", {
            id: Number(reportActionResult.id), compte_rendu: "Cette modification ne doit pas passer.",
        }, { ...aiContext, toolCallId: "integration-ai-locked-report-update" });
        assert.equal(lockedReportUpdate.confirmation_required, true);
        const lockedUpdateResult = await confirmAiAction(lockedReportUpdate.action_id, aiContext);
        assert.equal(lockedUpdateResult.status, 423);
        const failedLockedAction = await pool.query("SELECT status FROM ai_actions WHERE id=$1", [lockedReportUpdate.action_id]);
        assert.equal(failedLockedAction.rows[0].status, "FAILED");

        const emailAdminUser = await pool.query(
            "INSERT INTO utilisateurs(entreprise_id,nom,email,password,role,conditions_version) VALUES($1,'Admin email IA','ai-email-admin@example.test',$2,'ADMIN','2026-07-17') RETURNING id",
            [firstCompany.rows[0].id, hash]
        );
        const emailAgent = request.agent(app);
        await pool.query("DELETE FROM rate_limits WHERE limiter_key LIKE 'auth:%' OR limiter_key LIKE 'auth-account:%'");
        const emailLogin = await emailAgent.post("/api/auth/login").send({ email: "ai-email-admin@example.test", password }).expect(200);
        if (emailLogin.body.mfa_setup_required) {
            await emailAgent.post("/api/auth/totp/skip").send({ setup_token: emailLogin.body.setup_token }).expect(204);
        }
        await emailAgent.get("/api/auth/me").expect(200);
        const emailSession = await pool.query(
            "SELECT u.id,u.entreprise_id,u.role,u.nom,u.session_version,s.id AS session_id FROM utilisateurs u JOIN user_sessions s ON s.utilisateur_id=u.id AND s.entreprise_id=u.entreprise_id WHERE u.id=$1 AND s.revoked_at IS NULL AND s.expires_at>NOW() ORDER BY s.expires_at DESC LIMIT 1",
            [emailAdminUser.rows[0].id]
        );
        const emailContext = { ...aiContext, user: { ...emailSession.rows[0], home_entreprise_id: emailSession.rows[0].entreprise_id }, toolCallId: "integration-ai-email-confirmation" };
        const emailPendingAction = await runAiTool("send_report", {
            id: reportActionResult.id, recipients: ["client@example.test"],
        }, emailContext);
        assert.equal(emailPendingAction.confirmation_required, true);
        assert.match(emailPendingAction.target, /client@example.test/);
        await emailAgent.post("/api/ai/actions/" + emailPendingAction.action_id + "/reject").send({}).expect(200);
        const rejectedReplay = await runAiTool("send_report", {
            id: reportActionResult.id, recipients: ["client@example.test"],
        }, emailContext);
        assert.equal(rejectedReplay.confirmation_required, undefined);
        assert.match(rejectedReplay.error, /déjà été refusée/);

        await pool.query("DELETE FROM rate_limits WHERE limiter_key LIKE 'api:%'");
        await agent.put("/api/ai/settings").send({
            mode: "ask_each",
            category_permissions: { clients: true, equipements: true, interventions: true, modeles: true, documents: true, equipe: true, parametres: true },
        }).expect(200);
        const staleAction = await runAiTool("create_report", {
            client_id: automaticClientId, titre: "Intervention IA expirée", creation_type: "PLANIFIEE",
            statut: "PLANIFIEE", date_intervention: "2026-12-24", donnees_rapport: {},
        }, { ...aiContext, toolCallId: "integration-ai-expired-confirmation" });
        assert.equal(staleAction.confirmation_required, true);
        await pool.query("UPDATE ai_actions SET created_at=NOW()-INTERVAL '16 minutes' WHERE id=$1", [staleAction.action_id]);
        await pool.query("DELETE FROM rate_limits WHERE limiter_key LIKE 'api:%'");
        const expiredConfirmation = await agent.post("/api/ai/actions/" + staleAction.action_id + "/confirm").send({});
        assert.equal(expiredConfirmation.status, 410);
        const expiredStatus = await pool.query("SELECT status FROM ai_actions WHERE id=$1", [staleAction.action_id]);
        assert.equal(expiredStatus.rows[0].status, "EXPIRED");
        const expiredIntervention = await pool.query("SELECT COUNT(*)::INTEGER AS count FROM interventions WHERE entreprise_id=$1 AND titre='Intervention IA expirée'", [aiContext.user.entreprise_id]);
        assert.equal(expiredIntervention.rows[0].count, 0);
        const expiredReplay = await runAiTool("create_report", {
            client_id: automaticClientId, titre: "Intervention IA expirée", creation_type: "PLANIFIEE",
            statut: "PLANIFIEE", date_intervention: "2026-12-24", donnees_rapport: {},
        }, { ...aiContext, toolCallId: "integration-ai-expired-confirmation" });
        assert.equal(expiredReplay.confirmation_required, undefined);
        assert.match(expiredReplay.error, /confirmation a expiré/);

        const technician = await pool.query(
            `INSERT INTO utilisateurs(entreprise_id,nom,email,password,role,conditions_version,permissions)
             VALUES($1,'Technicien IA','ai-tech@example.test',$2,'TECHNICIEN','2026-07-17',$3::jsonb) RETURNING id`,
            [firstCompany.rows[0].id, hash, JSON.stringify({ view_all_reports: false, create_clients: false, create_reports: false })]
        );
        const technicianAgent = request.agent(app);
        await pool.query("DELETE FROM rate_limits WHERE limiter_key LIKE 'auth:%' OR limiter_key LIKE 'auth-account:%'");
        await technicianAgent.post("/api/auth/login").send({ email: "ai-tech@example.test", password }).expect(200);
        const technicianSession = await pool.query(
            `SELECT u.id,u.entreprise_id,u.role,u.nom,u.session_version,s.id AS session_id
             FROM utilisateurs u JOIN user_sessions s ON s.utilisateur_id=u.id AND s.entreprise_id=u.entreprise_id
             WHERE u.id=$1 AND s.revoked_at IS NULL AND s.expires_at>NOW()
             ORDER BY s.expires_at DESC LIMIT 1`,
            [technician.rows[0].id]
        );
        const technicianContext = { ...aiContext, user: { ...technicianSession.rows[0], home_entreprise_id: technicianSession.rows[0].entreprise_id }, toolCallId: "integration-ai-tech-read" };
        await technicianAgent.put("/api/ai/settings").send({
            mode: "allow_all",
            category_permissions: { clients: true, equipements: true, interventions: true, modeles: true, documents: true, equipe: true, parametres: true },
        }).expect(200);
        const technicianListDenied = await runAiTool("search_technicians", { query: "Technicien" }, technicianContext);
        assert.match(technicianListDenied.error, /Accès à l'équipe refusé/);
        const technicianCreateDenied = await runAiTool("create_client", { nom: "Client interdit au technicien" }, {
            ...technicianContext, toolCallId: "integration-ai-tech-create-client",
        });
        assert.equal(technicianCreateDenied.action_completed, false);
        assert.match(technicianCreateDenied.error, /autorisation de créer des clients/);
        const technicianReportCreateDenied = await runAiTool("create_report", {
            client_id: automaticClientId, titre: "Rapport interdit au technicien", creation_type: "PLANIFIEE",
        }, { ...technicianContext, toolCallId: "integration-ai-tech-create-report" });
        assert.equal(technicianReportCreateDenied.action_completed, undefined);
        assert.match(technicianReportCreateDenied.error, /pas autorisé à créer des rapports/);
        const deniedTechnicianReportAction = await pool.query("SELECT id FROM ai_actions WHERE tool_call_id=$1", ["integration-ai-tech-create-report"]);
        assert.equal(deniedTechnicianReportAction.rowCount, 0, "A technician without create_reports must not prepare a report action.");
        const technicianReportDate = (await pool.query("SELECT CURRENT_DATE::text AS today")).rows[0].today;
        await pool.query("UPDATE utilisateurs SET permissions=$1::jsonb WHERE id=$2 AND entreprise_id=$3", [
            JSON.stringify({ view_all_reports: false, create_reports: true }), technician.rows[0].id, firstCompany.rows[0].id,
        ]);
        const authorizedTechnicianReport = await runAiTool("create_report", {
            client_id: automaticClientId, titre: "Rapport autorisé technicien", creation_type: "PLANIFIEE",
            statut: "PLANIFIEE", date_intervention: todayDate, donnees_rapport: {},
        }, { ...technicianContext, toolCallId: "integration-ai-tech-create-report-authorized" });
        assert.equal(authorizedTechnicianReport.confirmation_required, true);
        const authorizedTechnicianConfirmation = await technicianAgent.post("/api/ai/actions/" + authorizedTechnicianReport.action_id + "/confirm").send({}).expect(200);
        const authorizedTechnicianReportId = Number(authorizedTechnicianConfirmation.body.action.result.result.id);
        const authorizedTechnicianRow = await pool.query("SELECT technicien_id FROM interventions WHERE id=$1 AND entreprise_id=$2", [authorizedTechnicianReportId, firstCompany.rows[0].id]);
        assert.equal(Number(authorizedTechnicianRow.rows[0].technicien_id), Number(technician.rows[0].id));

        const revokedTechnicianReport = await runAiTool("create_report", {
            client_id: automaticClientId, titre: "Rapport permission révoquée", creation_type: "PLANIFIEE",
            statut: "PLANIFIEE", date_intervention: todayDate, donnees_rapport: {},
        }, { ...technicianContext, toolCallId: "integration-ai-tech-create-report-revoked" });
        assert.equal(revokedTechnicianReport.confirmation_required, true);
        await pool.query("UPDATE utilisateurs SET permissions=$1::jsonb WHERE id=$2 AND entreprise_id=$3", [
            JSON.stringify({ view_all_reports: false, create_reports: false }), technician.rows[0].id, firstCompany.rows[0].id,
        ]);
        const revokedConfirmation = await technicianAgent.post("/api/ai/actions/" + revokedTechnicianReport.action_id + "/confirm").send({});
        assert.equal(revokedConfirmation.status, 403);
        const revokedAction = await pool.query("SELECT status FROM ai_actions WHERE id=$1", [revokedTechnicianReport.action_id]);
        assert.equal(revokedAction.rows[0].status, "FAILED");
        const revokedReportCount = await pool.query("SELECT COUNT(*)::INTEGER AS count FROM interventions WHERE entreprise_id=$1 AND titre='Rapport permission révoquée'", [firstCompany.rows[0].id]);
        assert.equal(revokedReportCount.rows[0].count, 0);

        // Planning and statistics routes always scope technicians to their own reports,
        // independently of view_all_reports. The AI read tools must preserve that rule.
        const otherTechnician = await pool.query(
            `INSERT INTO utilisateurs(entreprise_id,nom,email,password,role,conditions_version,permissions)
             VALUES($1,'Autre technicien IA','ai-tech-other@example.test',$2,'TECHNICIEN','2026-07-17',$3::jsonb) RETURNING id`,
            [firstCompany.rows[0].id, hash, JSON.stringify({ view_all_reports: true })]
        );
        const todayResult = await pool.query("SELECT CURRENT_DATE::text AS today");
        const todayDate = todayResult.rows[0].today;
        const ownPlanningReport = await agent.post("/api/interventions").send({
            client_id: automaticClientId,
            titre: "Planning IA technicien connecté", creation_type: "PLANIFIEE",
            statut: "PLANIFIEE", date_intervention: todayDate, donnees_rapport: {},
        }).expect(201);
        const otherPlanningReport = await agent.post("/api/interventions").send({
            client_id: automaticClientId,
            titre: "Planning IA autre technicien", creation_type: "PLANIFIEE",
            statut: "PLANIFIEE", date_intervention: todayDate, donnees_rapport: {},
        }).expect(201);
        await pool.query(
            "UPDATE interventions SET technicien_id=$1 WHERE id=$2 AND entreprise_id=$3",
            [technician.rows[0].id, ownPlanningReport.body.id, firstCompany.rows[0].id]
        );
        await pool.query(
            "UPDATE interventions SET technicien_id=$1 WHERE id=$2 AND entreprise_id=$3",
            [otherTechnician.rows[0].id, otherPlanningReport.body.id, firstCompany.rows[0].id]
        );
        // Deliberately grant the broader report permission: planning and /stats remain personal.
        await pool.query(
            "UPDATE utilisateurs SET permissions=$1::jsonb WHERE id=$2 AND entreprise_id=$3",
            [JSON.stringify({ view_all_reports: true, create_clients: false, create_reports: false }), technician.rows[0].id, firstCompany.rows[0].id]
        );
        const nextPlanningDay = new Date(`${todayDate}T00:00:00.000Z`);
        nextPlanningDay.setUTCDate(nextPlanningDay.getUTCDate() + 1);
        const planningEnd = nextPlanningDay.toISOString().slice(0, 10);
        const classicTechnicianPlanning = await technicianAgent.get(
            `/api/interventions/planning?start=${todayDate}&end=${planningEnd}`
        ).expect(200);
        const classicPlanningIds = classicTechnicianPlanning.body.items.map((item) => Number(item.id));
        assert.ok(classicPlanningIds.includes(Number(ownPlanningReport.body.id)));
        assert.ok(!classicPlanningIds.includes(Number(otherPlanningReport.body.id)));
        const aiTechnicianPlanning = await runAiTool("get_upcoming_interventions", {}, technicianContext);
        const aiOwnInterventionRead = await runAiTool("get_intervention", {
            id: Number(ownPlanningReport.body.id),
        }, technicianContext);
        assert.equal(Number(aiOwnInterventionRead.intervention.id), Number(ownPlanningReport.body.id));
        const classicOtherInterventionRead = await technicianAgent.get(
            `/api/interventions/${Number(otherPlanningReport.body.id)}`
        ).expect(200);
        assert.equal(Number(classicOtherInterventionRead.body.id), Number(otherPlanningReport.body.id));
        const aiOtherInterventionRead = await runAiTool("get_intervention", {
            id: Number(otherPlanningReport.body.id),
        }, technicianContext);
        assert.equal(Number(aiOtherInterventionRead.intervention.id), Number(otherPlanningReport.body.id));
        const aiTechnicianSearch = await runAiTool("search_interventions", {
            query: "Planning IA",
        }, technicianContext);
        let aiSearchIds = aiTechnicianSearch.interventions.map((item) => Number(item.id));
        assert.ok(aiSearchIds.includes(Number(ownPlanningReport.body.id)));
        assert.ok(aiSearchIds.includes(Number(otherPlanningReport.body.id)));
        await pool.query(
            "UPDATE utilisateurs SET permissions=$1::jsonb WHERE id=$2 AND entreprise_id=$3",
            [JSON.stringify({ view_all_reports: false, create_clients: false, create_reports: false }), technician.rows[0].id, firstCompany.rows[0].id]
        );
        await technicianAgent.get(
            `/api/interventions/${Number(otherPlanningReport.body.id)}`
        ).expect(404);
        const restrictedOtherInterventionRead = await runAiTool("get_intervention", {
            id: Number(otherPlanningReport.body.id),
        }, technicianContext);
        assert.match(restrictedOtherInterventionRead.error, /introuvable ou inaccessible/);
        const restrictedTechnicianSearch = await runAiTool("search_interventions", {
            query: "Planning IA",
        }, technicianContext);
        aiSearchIds = restrictedTechnicianSearch.interventions.map((item) => Number(item.id));
        assert.ok(aiSearchIds.includes(Number(ownPlanningReport.body.id)));
        assert.ok(!aiSearchIds.includes(Number(otherPlanningReport.body.id)));
        await pool.query(
            "UPDATE utilisateurs SET permissions=$1::jsonb WHERE id=$2 AND entreprise_id=$3",
            [JSON.stringify({ view_all_reports: true, create_clients: false, create_reports: false }), technician.rows[0].id, firstCompany.rows[0].id]
        );
        const aiPlanningIds = aiTechnicianPlanning.interventions.map((item) => Number(item.id));
        assert.ok(aiPlanningIds.includes(Number(ownPlanningReport.body.id)));
        assert.ok(!aiPlanningIds.includes(Number(otherPlanningReport.body.id)));
        const classicTechnicianStats = await technicianAgent.get("/api/interventions/stats").expect(200);
        const aiTechnicianStats = await runAiTool("get_intervention_statistics", {}, technicianContext);
        const ownMonthlyCount = await pool.query(
            `SELECT COUNT(*)::INTEGER AS count FROM interventions
             WHERE entreprise_id=$1 AND technicien_id=$2
               AND date_intervention>=date_trunc('month',CURRENT_DATE)`,
            [firstCompany.rows[0].id, technician.rows[0].id]
        );
        assert.equal(aiTechnicianStats.statistiques.total, ownMonthlyCount.rows[0].count);
        assert.equal(classicTechnicianStats.body.reports, Number(
            (await pool.query(
                "SELECT COUNT(*)::INTEGER AS count FROM interventions WHERE entreprise_id=$1 AND technicien_id=$2",
                [firstCompany.rows[0].id, technician.rows[0].id]
            )).rows[0].count
        ));
        assert.ok(Number(classicTechnicianStats.body.reports) < Number(
            (await pool.query("SELECT COUNT(*)::INTEGER AS count FROM interventions WHERE entreprise_id=$1", [firstCompany.rows[0].id])).rows[0].count
        ));
        const adminPlanningIds = (await agent.get(
            `/api/interventions/planning?start=${todayDate}&end=${planningEnd}`
        ).expect(200)).body.items.map((item) => Number(item.id));
        assert.ok(adminPlanningIds.includes(Number(ownPlanningReport.body.id)));
        assert.ok(adminPlanningIds.includes(Number(otherPlanningReport.body.id)));
        const adminStatsAfterTechFixtures = await agent.get("/api/interventions/stats").expect(200);
        assert.ok(Number(adminStatsAfterTechFixtures.body.reports) >= 2);
        const adminAiPlanning = await runAiTool("get_upcoming_interventions", {}, aiContext);
        const adminAiPlanningIds = adminAiPlanning.interventions.map((item) => Number(item.id));
        assert.ok(adminAiPlanningIds.includes(Number(ownPlanningReport.body.id)));
        assert.ok(adminAiPlanningIds.includes(Number(otherPlanningReport.body.id)));
        const adminAiStats = await runAiTool("get_intervention_statistics", {}, aiContext);
        assert.ok(Number(adminAiStats.statistiques.total) >= 2);

        const foreignTenantReportClient = await pool.query(
            "INSERT INTO clients(entreprise_id,nom) VALUES($1,'Client tenant B pour isolation IA') RETURNING id",
            [secondCompany.rows[0].id]
        );
        const foreignTenantReport = await enrolledAdmin.post("/api/interventions").send({
            client_id: foreignTenantReportClient.rows[0].id,
            titre: "Rapport tenant B invisible depuis tenant A",
            creation_type: "PLANIFIEE", statut: "PLANIFIEE",
            date_intervention: todayDate, donnees_rapport: {},
        }).expect(201);
        const crossTenantAiRead = await runAiTool("get_intervention", {
            id: Number(foreignTenantReport.body.id),
        }, aiContext);
        assert.match(crossTenantAiRead.error, /introuvable ou inaccessible/);
        const crossTenantCreate = await runAiTool("create_report", {
            client_id: Number(foreignTenantReportClient.rows[0].id), titre: "Création client autre entreprise",
            creation_type: "PLANIFIEE", date_intervention: todayDate, donnees_rapport: {},
        }, { ...aiContext, toolCallId: "integration-ai-create-report-cross-tenant" });
        assert.equal(crossTenantCreate.confirmation_required, true);
        await pool.query("DELETE FROM rate_limits WHERE limiter_key LIKE 'api:%'");
        const crossTenantConfirmation = await agent.post("/api/ai/actions/" + crossTenantCreate.action_id + "/confirm").send({});
        assert.equal(crossTenantConfirmation.status, 400);
        const crossTenantAction = await pool.query("SELECT status FROM ai_actions WHERE id=$1", [crossTenantCreate.action_id]);
        assert.equal(crossTenantAction.rows[0].status, "FAILED");
        const crossTenantCreated = await pool.query("SELECT COUNT(*)::INTEGER AS count FROM interventions WHERE entreprise_id=$1 AND titre='Création client autre entreprise'", [firstCompany.rows[0].id]);
        assert.equal(crossTenantCreated.rows[0].count, 0);

        const unrelatedClient = await agent.post("/api/clients").send({ nom: "Client matériel étranger IA" }).expect(201);
        const unrelatedEquipment = await agent.post("/api/equipements").send({
            client_id: Number(unrelatedClient.body.id), type: "Pompe", marque: "Test", modele: "Autre client",
        }).expect(201);
        const mismatchedEquipmentCreate = await runAiTool("create_report", {
            client_id: automaticClientId, equipement_id: Number(unrelatedEquipment.body.id),
            titre: "Création avec équipement d'un autre client", creation_type: "PLANIFIEE",
            date_intervention: todayDate, donnees_rapport: {},
        }, { ...aiContext, toolCallId: "integration-ai-create-report-wrong-equipment" });
        assert.equal(mismatchedEquipmentCreate.confirmation_required, true);
        await pool.query("DELETE FROM rate_limits WHERE limiter_key LIKE 'api:%'");
        const mismatchedEquipmentConfirmation = await agent.post("/api/ai/actions/" + mismatchedEquipmentCreate.action_id + "/confirm").send({});
        assert.equal(mismatchedEquipmentConfirmation.status, 400);
        const mismatchedEquipmentAction = await pool.query("SELECT status FROM ai_actions WHERE id=$1", [mismatchedEquipmentCreate.action_id]);
        assert.equal(mismatchedEquipmentAction.rows[0].status, "FAILED");
        const mismatchedEquipmentCreated = await pool.query("SELECT COUNT(*)::INTEGER AS count FROM interventions WHERE entreprise_id=$1 AND titre='Création avec équipement d'un autre client'", [firstCompany.rows[0].id]);
        assert.equal(mismatchedEquipmentCreated.rows[0].count, 0);

        const clientUser = await pool.query(
            `INSERT INTO utilisateurs(entreprise_id,nom,email,password,role,conditions_version)
             VALUES($1,'Compte client IA','ai-client@example.test',$2,'CLIENT','2026-07-17') RETURNING id`,
            [firstCompany.rows[0].id, hash]
        );
        const ownedClient = await pool.query(
            "INSERT INTO clients(entreprise_id,utilisateur_id,nom,email) VALUES($1,$2,'Client propriétaire IA','owner@example.test') RETURNING id",
            [firstCompany.rows[0].id, clientUser.rows[0].id]
        );
        const clientAgent = request.agent(app);
        await pool.query("DELETE FROM rate_limits WHERE limiter_key LIKE 'auth:%' OR limiter_key LIKE 'auth-account:%'");
        await clientAgent.post("/api/auth/login").send({ email: "ai-client@example.test", password }).expect(200);
        const clientSession = await pool.query(
            `SELECT u.id,u.entreprise_id,u.role,u.nom,u.session_version,s.id AS session_id
             FROM utilisateurs u JOIN user_sessions s ON s.utilisateur_id=u.id AND s.entreprise_id=u.entreprise_id
             WHERE u.id=$1 AND s.revoked_at IS NULL AND s.expires_at>NOW()
             ORDER BY s.expires_at DESC LIMIT 1`,
            [clientUser.rows[0].id]
        );
        const clientContext = { ...aiContext, user: { ...clientSession.rows[0], home_entreprise_id: clientSession.rows[0].entreprise_id }, toolCallId: "integration-ai-client-own-read" };
        await clientAgent.put("/api/ai/settings").send({
            mode: "allow_all",
            category_permissions: { clients: true, equipements: true, interventions: true, modeles: true, documents: true, equipe: true, parametres: true },
        }).expect(200);
        const ownClientRead = await runAiTool("get_client", { id: Number(ownedClient.rows[0].id) }, clientContext);
        assert.equal(Number(ownClientRead.client.id), Number(ownedClient.rows[0].id));
        const foreignClientRead = await runAiTool("get_client", { id: automaticClientId }, {
            ...clientContext, toolCallId: "integration-ai-client-foreign-read",
        });
        assert.match(foreignClientRead.error, /inaccessible/);
        const clientCreateDenied = await runAiTool("create_client", { nom: "Création interdite au client" }, {
            ...clientContext, toolCallId: "integration-ai-client-create",
        });
        assert.equal(clientCreateDenied.action_completed, false);
        assert.match(clientCreateDenied.error, /Droits insuffisants/);
        const clientReportCreateDenied = await runAiTool("create_report", {
            client_id: Number(ownedClient.rows[0].id), titre: "Intervention interdite au client", creation_type: "PLANIFIEE",
        }, { ...clientContext, toolCallId: "integration-ai-client-create-report" });
        assert.equal(clientReportCreateDenied.action_completed, undefined);
        assert.match(clientReportCreateDenied.error, /Seuls les administrateurs et techniciens/);
        const clientReportAction = await pool.query("SELECT id FROM ai_actions WHERE tool_call_id=$1", ["integration-ai-client-create-report"]);
        assert.equal(clientReportAction.rowCount, 0, "A client must not prepare a report creation action.");

        const foreignTenantInterventionClient = await pool.query(
            "INSERT INTO clients(entreprise_id,nom) VALUES($1,'Client confidentiel tenant B') RETURNING id",
            [secondCompany.rows[0].id]
        );
        const crossTenantRead = await runAiTool("get_client", { id: Number(foreignTenantInterventionClient.rows[0].id) }, {
            ...aiContext, toolCallId: "integration-ai-cross-tenant-client",
        });
        assert.match(crossTenantRead.error, /inaccessible/);

        await agent.put("/api/ai/settings").send({
            mode: "ask_each",
            category_permissions: { clients: true, equipements: true, interventions: true, modeles: true, documents: true, equipe: true, parametres: true },
        }).expect(200);
        const ownerPendingAction = await runAiTool("create_report", {
            client_id: automaticClientId, titre: "Intervention réservée à son créateur",
            creation_type: "PLANIFIEE", statut: "PLANIFIEE", date_intervention: "2026-12-24", donnees_rapport: {},
        }, { ...aiContext, toolCallId: "integration-ai-owner-confirmation" });
        assert.equal(ownerPendingAction.confirmation_required, true);
        await pool.query("DELETE FROM rate_limits WHERE limiter_key LIKE 'api:%'");
        const foreignConfirmation = await clientAgent.post("/api/ai/actions/" + ownerPendingAction.action_id + "/confirm").send({});
        assert.equal(foreignConfirmation.status, 404);
        await pool.query("DELETE FROM rate_limits WHERE limiter_key LIKE 'api:%'");
        const concurrentConfirmations = await Promise.all([
            agent.post("/api/ai/actions/" + ownerPendingAction.action_id + "/confirm").send({}),
            agent.post("/api/ai/actions/" + ownerPendingAction.action_id + "/confirm").send({}),
        ]);
        assert.equal(concurrentConfirmations.filter((result) => result.status === 200).length, 1);
        assert.ok(concurrentConfirmations.every((result) => [200, 404, 409].includes(result.status)));
        const singleCreatedIntervention = await pool.query(
            "SELECT COUNT(*)::INTEGER AS count FROM interventions WHERE entreprise_id=$1 AND titre='Intervention réservée à son créateur'",
            [firstCompany.rows[0].id]
        );
        assert.equal(singleCreatedIntervention.rows[0].count, 1);
    } finally {
        await new Promise((resolve) => internalServer.close(resolve));
        if (previousPort === undefined) delete process.env.PORT;
        else process.env.PORT = previousPort;
        pool.query = originalPoolQuery;
    }

    const supportSecret = generateSecret();
    const supportEncrypted = encryptSecret(supportSecret);
    await pool.query(
        `INSERT INTO utilisateurs(entreprise_id,nom,email,password,role,conditions_version,totp_secret_chiffre,totp_active)
         VALUES($1,'Support Test','support-test@example.test',$2,'SUPER_DEVELOPPEUR','2026-07-17',$3,TRUE)`,
        [firstCompany.rows[0].id, hash, supportEncrypted]
    );
    const supportAgent = request.agent(app);
    const supportCode = () => generate({ secret: supportSecret });
    await supportAgent.post("/api/auth/login")
        .send({ email: "support-test@example.test", password, totp_code: await supportCode() })
        .expect(200);
    await supportAgent.post("/api/auth/support-session")
        .send({ entreprise_id: secondCompany.rows[0].id })
        .expect(200);
    await supportAgent.get("/api/auth/me").expect(200);
    await supportAgent.post("/api/auth/support-session/elevate")
        .send({ password, totp_code: await supportCode() })
        .expect(204);
    await supportAgent.get("/api/auth/me").expect(200);
    await supportAgent.delete("/api/auth/support-session").expect(204);
    await supportAgent.get("/api/auth/me").expect(200);

    const secondAdminAgent = request.agent(app);
    await secondAdminAgent.post("/api/auth/login")
        .send({ email: "admin-a@example.test", password, totp_code: await generate({ secret: adminTotpSecret }) })
        .expect(200);
    const activeSessions = await agent.get("/api/auth/sessions").expect(200);
    const otherAdminSession = activeSessions.body.sessions.find((session) => !session.current);
    assert.ok(otherAdminSession);
    await agent.delete(`/api/auth/sessions/${otherAdminSession.id}`).expect(204);
    await secondAdminAgent.get("/api/auth/me").expect(401);

    const today = await pool.query("SELECT CURRENT_DATE::TEXT AS date");
    const reportYear = today.rows[0].date.slice(0, 4);
    await pool.query(
        `UPDATE entreprises
         SET report_settings = jsonb_build_object('report_number_start_year', $2::int, 'report_number_start_sequence', 120)
         WHERE id = $1`,
        [firstCompany.rows[0].id, Number(reportYear)]
    );
    const created = await agent.post("/api/clients").send({ nom: "Client test", email: "client@example.test" }).expect(201);
    assert.equal(created.body.entreprise_id, firstCompany.rows[0].id);
    await agent.put(`/api/clients/${created.body.id}`).send({ nom: "Client modifié", email: "client@example.test", report_emails: [] }).expect(200);
    const equipment = await agent.post("/api/equipements").send({ client_id: created.body.id, type: "Pompe", numero_serie: "TEST-001" }).expect(201);
    await agent.put(`/api/equipements/${equipment.body.id}`).send({ client_id: created.body.id, type: "Pompe révisée", numero_serie: "TEST-001" }).expect(200);
    const notificationBaseline = (await agent.get("/api/notifications").expect(200)).body.pagination.total;
    const intervention = await agent.post("/api/interventions").send({
        client_id: created.body.id,
        equipement_id: equipment.body.id,
        creation_type: "PLANIFIEE",
        statut: "PLANIFIEE",
        titre: "Maintenance préventive",
        date_intervention: today.rows[0].date,
        heure: "08:00",
        donnees_rapport: {},
    }).expect(201);
    assert.equal(intervention.body.numero_rapport, `${reportYear}-0121`);
    const laterReports = [];
    for (let index = 0; index < 20; index += 1) {
        laterReports.push((await agent.post("/api/interventions").send({
            client_id: created.body.id,
            equipement_id: equipment.body.id,
            creation_type: "PLANIFIEE",
            statut: "PLANIFIEE",
            titre: `Rapport paginé ${index + 1}`,
            date_intervention: today.rows[0].date,
            heure: "09:00",
            donnees_rapport: {},
        }).expect(201)).body);
    }
    const laterReport = laterReports.at(-1);
    const firstPage = await agent.get("/api/interventions?page=1&limit=20").expect(200);
    const secondPage = await agent.get("/api/interventions?page=2&limit=20").expect(200);
    const reportNumber = (report) => Number(report.numero_rapport.replace(/\D/g, ""));
    assert.equal(firstPage.body.items.length, 20);
    assert.ok(firstPage.body.items.every((report, index, reports) => index === 0 || reportNumber(reports[index - 1]) >= reportNumber(report)));
    assert.ok(reportNumber(firstPage.body.items.at(-1)) > reportNumber(secondPage.body.items[0]));
    const searched = await agent.get(`/api/interventions?page=1&limit=20&q=${encodeURIComponent(laterReport.numero_rapport)}&sort=rapport&direction=desc`).expect(200);
    assert.equal(searched.body.total, 1);
    assert.equal(searched.body.items[0].id, laterReport.id);
    const nextDay = new Date(`${today.rows[0].date}T00:00:00Z`);
    nextDay.setUTCDate(nextDay.getUTCDate() + 1);
    const planning = await agent.get(`/api/interventions/planning?start=${today.rows[0].date}&end=${nextDay.toISOString().slice(0, 10)}`).expect(200);
    assert.ok(planning.body.items.some((item) => item.id === laterReport.id));
    const notifications = await agent.get("/api/notifications").expect(200);
    assert.equal(notifications.body.items[0].type, "INTERVENTION_SOON");
    assert.equal(notifications.body.pagination.total, notificationBaseline + laterReports.length + 1);
    const photoBuffer = await sharp({
        create: { width: 8, height: 12, channels: 3, background: "#2563eb" },
    }).png().toBuffer();
    const photo = await agent.post(`/api/uploads/photo/${intervention.body.id}`)
        .attach("photo", photoBuffer, { filename: "test.png", contentType: "image/png" })
        .expect(201);
    const photoSource = await agent.get(`/api/uploads/photo/${photo.body.photo.id}/source`).expect(200);
    assert.equal(photoSource.headers["content-type"], "image/webp");
    assert.ok(photoSource.body.length > 0);
    const storedPhoto = await sharp(photoSource.body).metadata();
    assert.ok(storedPhoto.width > storedPhoto.height);
    await request(app).get(`/api/uploads/photo/${photo.body.photo.id}/source`).expect(401);

    const logoBuffer = await sharp({
        create: { width: 160, height: 60, channels: 3, background: "#f8fafc" },
    }).png().toBuffer();
    await agent.post("/api/uploads/company-logo")
        .attach("logo", logoBuffer, { filename: "logo.png", contentType: "image/png" })
        .expect(200);
    const logoSource = await agent.get("/api/uploads/company-logo/source").expect(200);
    assert.equal(logoSource.headers["content-type"], "image/png");
    assert.ok(logoSource.body.length > 0);

    const signatureBuffer = await sharp({
        create: { width: 120, height: 40, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 0 } },
    }).composite([{
        input: { create: { width: 80, height: 8, channels: 4, background: "#172554" } },
        left: 20,
        top: 16,
    }]).png().toBuffer();
    const signature = await agent.post(`/api/uploads/signature/${intervention.body.id}`)
        .send({ signatureData: `data:image/png;base64,${signatureBuffer.toString("base64")}` })
        .expect(200);
    const signatureSource = await agent.get(`/api/uploads/signature/${intervention.body.id}/source`).expect(200);
    assert.equal(signatureSource.headers["content-type"], "image/png");
    assert.ok(signatureSource.body.length > 0);

    await pool.query(
        "UPDATE interventions SET donnees_rapport = jsonb_build_object('validation', $1::text) WHERE id = $2",
        [signature.body.signature_url, intervention.body.id]
    );
    const reportSignatureSource = await agent.get(`/api/uploads/signature-field/${intervention.body.id}/validation/source`).expect(200);
    assert.equal(reportSignatureSource.headers["content-type"], "image/png");
    assert.ok(reportSignatureSource.body.length > 0);

    const pdf = await agent.get(`/api/interventions/${intervention.body.id}/pdf`).expect(200);
    assert.equal(pdf.headers["content-disposition"], `attachment; filename="rapport-${intervention.body.numero_rapport}.pdf"`);
    await agent.delete(`/api/interventions/${intervention.body.id}`).expect(204);
    for (const report of laterReports) await agent.delete(`/api/interventions/${report.id}`).expect(204);
    await agent.delete("/api/uploads/company-logo").expect(200);
    const tenantBClient = await pool.query("INSERT INTO clients(entreprise_id,nom) VALUES($1,'Secret B') RETURNING id", [secondCompany.rows[0].id]);
    await agent.get(`/api/clients/${tenantBClient.rows[0].id}`).expect(404);
    await agent.delete(`/api/equipements/${equipment.body.id}`).expect(204);
    await agent.delete(`/api/clients/${created.body.id}`).expect(204);
    const activity = await pool.query("SELECT COUNT(*)::INTEGER AS count FROM activites WHERE entreprise_id=$1 AND utilisateur_id=$2", [firstCompany.rows[0].id, admin.rows[0].id]);
    assert.ok(activity.rows[0].count >= 4);

    const tech = await pool.query(
        `INSERT INTO utilisateurs(entreprise_id,nom,email,password,role,conditions_version)
         VALUES($1,'Tech suppression','tech-delete@example.test',$2,'TECHNICIEN','2026-07-17') RETURNING id`,
        [firstCompany.rows[0].id, hash]
    );
    const techAgent = request.agent(app);
    await techAgent.post("/api/auth/login").send({ email: "tech-delete@example.test", password }).expect(200);
    await techAgent.delete("/api/auth/account")
        .send({ current_password: password, confirmation: "NON" })
        .expect(400);
    await techAgent.delete("/api/auth/account")
        .send({ current_password: password, confirmation: "SUPPRIMER" })
        .expect(200);
    await techAgent.get("/api/auth/me").expect(401);
    const deletedTech = await pool.query("SELECT COUNT(*)::INTEGER AS count FROM utilisateurs WHERE id=$1", [tech.rows[0].id]);
    assert.equal(deletedTech.rows[0].count, 0);
    const companyStillThere = await pool.query("SELECT COUNT(*)::INTEGER AS count FROM entreprises WHERE id=$1", [firstCompany.rows[0].id]);
    assert.equal(companyStillThere.rows[0].count, 1);
    t.after(async () => pool.end());
});
