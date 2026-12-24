import express from "express";
import { apiRateLimit, createPersistentRateLimiter } from "../middleware/security.js";
import pool from "../config/database.js";
import { verifyToken } from "../middleware/auth.js";
import { AiServiceError, aiModelName, generateAiReply } from "../services/ai.js";
import { confirmAiAction } from "../services/ai-tools.js";
import { redactAiSensitiveText } from "../services/ai-safety.js";

const router = express.Router();
router.use(apiRateLimit);
const MAX_MESSAGE_LENGTH = 4_000;
const MAX_HISTORY_MESSAGES = 100;
const AI_CATEGORIES = ["clients", "equipements", "interventions", "modeles", "documents", "equipe", "parametres"];
const DEFAULT_AI_PERMISSIONS = { clients: true, equipements: true, interventions: true, modeles: true, documents: true, equipe: true, parametres: false };

router.use(verifyToken);

function configuredLimit(value, fallback) {
    const parsed = Number.parseInt(value || "", 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

const aiDailyUserLimit = createPersistentRateLimiter({
    name: "ai-daily-user",
    windowMs: 24 * 60 * 60 * 1000,
    max: configuredLimit(process.env.AI_DAILY_USER_LIMIT, 100),
    message: "Quota quotidien Intervium AI atteint pour cet utilisateur. Réessayez plus tard.",
    keyGenerator: (req) => `user:${req.user.entreprise_id}:${req.user.id}`,
});
const aiDailyCompanyLimit = createPersistentRateLimiter({
    name: "ai-daily-company",
    windowMs: 24 * 60 * 60 * 1000,
    max: configuredLimit(process.env.AI_DAILY_COMPANY_LIMIT, 1000),
    message: "Quota quotidien Intervium AI atteint pour cette entreprise. Réessayez plus tard.",
    keyGenerator: (req) => `company:${req.user.entreprise_id}`,
});

function positiveId(value) { const id = Number(value); return Number.isSafeInteger(id) && id > 0 ? id : null; }
function titleFor(message) { return redactAiSensitiveText(message).replace(/\s+/g, " ").trim().slice(0, 80) || "Nouvelle conversation"; }

async function ownedConversation(id, user) {
    const result = await pool.query("SELECT id, titre, created_at, updated_at FROM ai_conversations WHERE id=$1 AND entreprise_id=$2 AND utilisateur_id=$3", [id, user.entreprise_id, user.id]);
    return result.rows[0] || null;
}

async function createConversation(user, title = "Nouvelle conversation") {
    const result = await pool.query("INSERT INTO ai_conversations (entreprise_id, utilisateur_id, titre) VALUES ($1,$2,$3) RETURNING id,titre,created_at,updated_at", [user.entreprise_id, user.id, redactAiSensitiveText(title).slice(0, 160)]);
    return result.rows[0];
}

async function conversationHistory(id) {
    const result = await pool.query("SELECT id, role, content, created_at FROM ai_messages WHERE conversation_id=$1 ORDER BY created_at ASC,id ASC LIMIT $2", [id, MAX_HISTORY_MESSAGES]);
    return result.rows;
}


router.get("/settings", async (req, res) => {
    const result = await pool.query("SELECT mode, category_permissions, updated_at FROM ai_user_settings WHERE utilisateur_id=$1 AND entreprise_id=$2", [req.user.id, req.user.entreprise_id]);
    res.json({ settings: result.rows[0] || { mode: "ask_each", category_permissions: DEFAULT_AI_PERMISSIONS } });
});

router.put("/settings", async (req, res) => {
    const mode = ["allow_all", "ask_each", "deny_all"].includes(req.body?.mode) ? req.body.mode : null;
    const source = req.body?.category_permissions;
    if (!mode || !source || typeof source !== "object" || Array.isArray(source)) {
        return res.status(400).json({ error: "Paramètres d'autorisation IA invalides." });
    }
    const permissions = { ...DEFAULT_AI_PERMISSIONS };
    for (const key of AI_CATEGORIES) {
        if (Object.hasOwn(source, key)) {
            if (typeof source[key] !== "boolean") return res.status(400).json({ error: `Permission ${key} invalide.` });
            permissions[key] = source[key];
        }
    }
    const result = await pool.query(
        `INSERT INTO ai_user_settings (utilisateur_id,entreprise_id,mode,category_permissions)
         VALUES ($1,$2,$3,$4::jsonb)
         ON CONFLICT (utilisateur_id,entreprise_id) DO UPDATE
         SET mode=EXCLUDED.mode,category_permissions=EXCLUDED.category_permissions,updated_at=NOW()
         RETURNING mode,category_permissions,updated_at`,
        [req.user.id, req.user.entreprise_id, mode, JSON.stringify(permissions)]
    );
    res.json({ settings: result.rows[0] });
});

router.get("/actions", async (req, res) => {
    const result = await pool.query(
        `SELECT id,tool_name,category,action_type,status,request->'summary' AS summary,
                request->'args' AS details,result,error_message,created_at,confirmed_at,completed_at
         FROM ai_actions WHERE entreprise_id=$1 AND utilisateur_id=$2
         ORDER BY created_at DESC LIMIT 50`,
        [req.user.entreprise_id, req.user.id]
    );
    res.json({ actions: result.rows });
});

function actionContext(req) {
    const localPort = Number(req.socket?.localPort);
    if (!Number.isSafeInteger(localPort) || localPort < 1 || localPort > 65535) {
        throw new Error("Impossible de déterminer le port local pour confirmer l'action IA.");
    }
    return {
        user: req.user,
        baseUrl: `http://127.0.0.1:${localPort}`,
        origin: req.get("origin") || undefined,
    };
}
router.post("/actions/:id/confirm", async (req, res) => {
    const id = String(req.params.id || "");
    if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: "Identifiant d'action invalide." });
    const result = await confirmAiAction(id, actionContext(req));
    const { status, ...payload } = result;
    return res.status(status).json(payload);
});
router.post("/actions/:id/reject", async (req, res) => {
    const id = String(req.params.id || "");
    if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: "Identifiant d'action invalide." });
    const result = await pool.query(
        `UPDATE ai_actions SET status='REJECTED',completed_at=NOW()
         WHERE id=$1 AND entreprise_id=$2 AND utilisateur_id=$3 AND status='PENDING'
         RETURNING id,status`,
        [id, req.user.entreprise_id, req.user.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: "Action en attente introuvable." });
    return res.json({ action: result.rows[0] });
});

router.get("/conversations", async (req, res) => {
    const result = await pool.query(`SELECT c.id,c.titre,c.created_at,c.updated_at,COALESCE((SELECT m.content FROM ai_messages m WHERE m.conversation_id=c.id ORDER BY m.created_at DESC,m.id DESC LIMIT 1),'') AS dernier_message FROM ai_conversations c WHERE c.entreprise_id=$1 AND c.utilisateur_id=$2 ORDER BY c.updated_at DESC,c.id DESC LIMIT 50`, [req.user.entreprise_id, req.user.id]);
    res.json({ conversations: result.rows.map((row) => ({ ...row, dernier_message: redactAiSensitiveText(row.dernier_message || "") })) });
});

router.post("/conversations", async (req, res) => {
    const title = typeof req.body?.titre === "string" ? redactAiSensitiveText(req.body.titre.trim()).slice(0, 160) : "Nouvelle conversation";
    res.status(201).json({ conversation: await createConversation(req.user, title || "Nouvelle conversation") });
});

router.get("/conversations/:id", async (req, res) => {
    const id = positiveId(req.params.id);
    if (!id) return res.status(400).json({ error: "Conversation invalide." });
    const conversation = await ownedConversation(id, req.user);
    if (!conversation) return res.status(404).json({ error: "Conversation introuvable." });
    const messages = await conversationHistory(id);
    res.json({ conversation, messages: messages.map((entry) => ({ ...entry, content: redactAiSensitiveText(entry.content || "") })) });
});

router.delete("/conversations/:id", async (req, res) => {
    const id = positiveId(req.params.id);
    if (!id) return res.status(400).json({ error: "Conversation invalide." });
    const result = await pool.query("DELETE FROM ai_conversations WHERE id=$1 AND entreprise_id=$2 AND utilisateur_id=$3 RETURNING id", [id, req.user.entreprise_id, req.user.id]);
    if (!result.rowCount) return res.status(404).json({ error: "Conversation introuvable." });
    res.status(204).send();
});

async function persistAiProviderAttempts({ entrepriseId, userId, attempts = [] }) {
    for (const attempt of attempts) {
        await pool.query(
            `INSERT INTO ai_usage
                (entreprise_id,utilisateur_id,modele,tentative,resultat,upstream_status,code_erreur,
                 prompt_tokens,candidate_tokens,total_tokens,thoughts_tokens,cached_tokens)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
            [
                entrepriseId, userId, aiModelName(), attempt.attemptNumber, attempt.outcome,
                attempt.upstreamStatus ?? null, attempt.errorCode ?? null,
                attempt.promptTokens ?? null, attempt.candidateTokens ?? null, attempt.totalTokens ?? null,
                attempt.thoughtsTokens ?? null, attempt.cachedTokens ?? null,
            ]
        );
    }
}

async function sendMessage(req, res, conversationId) {
    const message = typeof req.body?.message === "string" ? redactAiSensitiveText(req.body.message.trim()) : "";
    if (!message) return res.status(400).json({ error: "Le message est requis.", code: "AI_INVALID_MESSAGE" });
    if (message.length > MAX_MESSAGE_LENGTH) {
        return res.status(400).json({ error: "Le message ne peut pas dépasser " + MAX_MESSAGE_LENGTH + " caractères.", code: "AI_MESSAGE_TOO_LONG" });
    }

    const interventionId = req.body?.intervention_id == null ? null : positiveId(req.body.intervention_id);
    if (req.body?.intervention_id != null && !interventionId) return res.status(400).json({ error: "Identifiant intervention invalide.", code: "AI_INVALID_INTERVENTION" });
    const entrepriseId = req.user.entreprise_id;
    let conversation = null;
    let assistantMessageSaved = false;
    let usagePersisted = false;
    let providerAttempts = [];
    try {
        conversation = conversationId ? await ownedConversation(conversationId, req.user) : await createConversation(req.user, titleFor(message));
        if (!conversation) return res.status(404).json({ error: "Conversation introuvable." });
        const history = await conversationHistory(conversation.id);
        await pool.query("INSERT INTO ai_messages (conversation_id,role,content) VALUES ($1,'user',$2)", [conversation.id, message]);
        const prompt = interventionId
            ? message + "\n\nContexte demandé : intervention #" + interventionId + ". Utilise get_intervention avec cet identifiant avant de répondre."
            : message;
        const result = await generateAiReply({ message: prompt, history, user: req.user, conversationId: conversation.id, baseUrl: undefined, origin: req.get("origin") || undefined });
        providerAttempts = result.providerAttempts || [];
        const safeReply = redactAiSensitiveText(result.reply);
        await pool.query("INSERT INTO ai_messages (conversation_id,role,content,metadata) VALUES ($1,'assistant',$2,$3::jsonb)", [conversation.id, safeReply, JSON.stringify({ tool_calls: result.toolCalls, intervention_id: interventionId })]);
        assistantMessageSaved = true;
        await pool.query("UPDATE ai_conversations SET titre=CASE WHEN titre='Nouvelle conversation' THEN $1 ELSE titre END, updated_at=NOW() WHERE id=$2", [titleFor(message), conversation.id]);
        await persistAiProviderAttempts({ entrepriseId, userId: req.user.id, attempts: providerAttempts });
        usagePersisted = true;
        return res.status(conversationId ? 200 : 201).json({ reply: safeReply, conversation: { ...conversation, titre: conversation.titre === "Nouvelle conversation" ? titleFor(message) : conversation.titre } });
    } catch (error) {
        const serviceError = error instanceof AiServiceError ? error : new AiServiceError("Intervium AI est temporairement indisponible.");
        providerAttempts = error?.providerAttempts || providerAttempts;
        if (!usagePersisted && providerAttempts.length) {
            try {
                await persistAiProviderAttempts({ entrepriseId, userId: req.user.id, attempts: providerAttempts });
                usagePersisted = true;
            } catch (usageError) {
                console.error("Impossible de conserver les métriques d’utilisation IA", { code: usageError.code });
            }
        }
        if (conversation && !assistantMessageSaved) {
            try {
                await pool.query("INSERT INTO ai_messages (conversation_id,role,content) VALUES ($1,$2,$3)", [conversation.id, "assistant", serviceError.message]);
                await pool.query("UPDATE ai_conversations SET updated_at=NOW() WHERE id=$1", [conversation.id]);
            } catch (persistenceError) {
                console.error("Impossible de conserver le résultat d’erreur IA", { code: persistenceError.code });
            }
        }
        console.error("Échec Intervium AI", {
            entreprise_id: entrepriseId,
            user_id: req.user.id,
            code: serviceError.code,
            upstream_status: serviceError.upstreamStatus,
            upstream_type: serviceError.upstreamType,
        });
        return res.status(serviceError.status).json({ error: serviceError.message, code: serviceError.code, ...(conversation ? { conversation } : {}) });
    }
}

router.post("/conversations/:id/messages", aiDailyUserLimit, aiDailyCompanyLimit, async (req, res) => {
    const id = positiveId(req.params.id);
    if (!id) return res.status(400).json({ error: "Conversation invalide." });
    return sendMessage(req, res, id);
});

router.post("/chat", aiDailyUserLimit, aiDailyCompanyLimit, async (req, res) => {
    return sendMessage(req, res, null);
});

export default router;
