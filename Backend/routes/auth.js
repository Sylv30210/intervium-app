import { initializeStagingSafety } from "../config/staging-safety.js";

initializeStagingSafety();
import express from "express";
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import pool from "../config/database.js";
import { COOKIE_NAME, optionalAuth, requireRole, verifyToken } from "../middleware/auth.js";
import { logActivity } from "../services/activity.js";
import { removeStoredUpload } from "../services/storage.js";
import { apiRateLimit, createPersistentRateLimiter } from "../middleware/security.js";
import { verify as verifyTotp } from "otplib";
import { decryptSecret, encryptSecret } from "../services/secret-box.js";

const router = express.Router();
router.use(apiRateLimit);
const SESSION_DURATION_MS = 24 * 60 * 60 * 1000;
const SUPPORT_DURATION_SECONDS = 30 * 60;
const SUPPORT_WRITE_SECONDS = 10 * 60;
const TERMS_VERSION = "2026-07-17";
const ROLES = new Set(["ADMIN", "TECHNICIEN", "CLIENT"]);
const REPORT_HEADER_STYLES = new Set(["minimal", "band", "none"]);
const authRateLimit = createPersistentRateLimiter({
    name: "auth",
    windowMs: 15 * 60 * 1000,
    max: 12,
    message: "Trop de tentatives. Réessayez dans quelques minutes.",
});
const authAccountRateLimit = createPersistentRateLimiter({
    name: "auth-account",
    windowMs: 15 * 60 * 1000,
    max: 20,
    message: "Trop de tentatives pour ce compte. Réessayez dans quelques minutes.",
    keyGenerator: (req) => {
        const email = typeof req.body?.email === "string"
            ? req.body.email.trim().toLowerCase().slice(0, 254)
            : "";
        const ip = req.ip || req.socket.remoteAddress || "unknown";
        return email ? `email-ip:${email}:${ip}` : `ip:${ip}`;
    },
});
const publicRegistrationEnabled = process.env.PUBLIC_REGISTRATION_ENABLED === "true";

function companyPayload(row) {
    return {
        id: row.entreprise_id ?? row.id,
        nom: row.entreprise_nom ?? row.nom,
        logo_url: row.entreprise_logo_url ?? row.logo_url ?? null,
        report_settings: row.entreprise_report_settings ?? row.report_settings ?? {},
    };
}

function limitedText(value, maxLength) {
    return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function uniqueMediaUrls(rows, ...keys) {
    return [...new Set(rows.flatMap((row) => keys.map((key) => row?.[key])).filter(Boolean))];
}

function sessionCookieOptions() {
    return {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "strict",
        maxAge: SESSION_DURATION_MS,
        path: "/",
    };
}

function publicUser(user) {
    return {
        id: user.id,
        entreprise_id: user.entreprise_id,
        nom: user.nom,
        email: user.email,
        signature_url: user.signature_url ?? null,
        permissions: user.role === "TECHNICIEN" ? (user.permissions || {}) : null,
        role: user.role === "SUPER_DEVELOPPEUR" ? "ADMIN" : user.role,
        is_super_developer: user.role === "SUPER_DEVELOPPEUR",
        doit_changer_mot_de_passe: user.doit_changer_mot_de_passe === true,
        support_session: user.impersonated_company_id ? {
            company_id: user.impersonated_company_id,
            expires_at: user.support_expires_at,
            write_enabled: user.support_write === true,
        } : null,
        consent_required: user.conditions_version !== TERMS_VERSION,
        cookies_choice: user.cookies_choice ?? null,
        onboarding_completed: user.onboarding_completed === true,
    };
}

function signSession(user, support = {}) {
    return jwt.sign({
        id: user.id,
        entreprise_id: user.home_entreprise_id ?? user.entreprise_id,
        nom: user.nom,
        role: user.role,
        session_version: Number(user.session_version ?? 0),
        session_id: support.session_id || user.session_id,
        ...(support.impersonated_company_id ? support : {}),
    }, process.env.JWT_SECRET, { algorithm: "HS256", expiresIn: "24h" });
}

function encodeBase32(buffer) {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let bits = 0;
    let value = 0;
    let output = "";
    for (const byte of buffer) {
        value = (value << 8) | byte;
        bits += 8;
        while (bits >= 5) {
            output += alphabet[(value >>> (bits - 5)) & 31];
            bits -= 5;
        }
    }
    if (bits > 0) output += alphabet[(value << (5 - bits)) & 31];
    return output;
}

async function revokeUserSessions(userId) {
    await pool.query(
        "UPDATE user_sessions SET revoked_at = NOW() WHERE utilisateur_id = $1 AND revoked_at IS NULL",
        [userId]
    );
}

function setupTokenHash(token) {
    return crypto.createHash("sha256").update(token).digest("hex");
}

function createTotpSecret() {
    return encodeBase32(crypto.randomBytes(20));
}

function totpUri(secret, email) {
    const label = encodeURIComponent(`Intervium:${email}`);
    const query = new URLSearchParams({
        secret,
        issuer: "Intervium",
        algorithm: "SHA1",
        digits: "6",
        period: "30",
    });
    return `otpauth://totp/${label}?${query.toString()}`;
}

router.get("/config", (_req, res) => res.json({ public_registration_enabled: publicRegistrationEnabled }));

router.post("/register", authRateLimit, authAccountRateLimit, optionalAuth, async (req, res) => {
    const nom = typeof req.body.nom === "string" ? req.body.nom.trim() : "";
    const email = typeof req.body.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const password = typeof req.body.password === "string" ? req.body.password : "";
    const nomEntreprise =
        typeof req.body.nom_entreprise === "string" ? req.body.nom_entreprise.trim() : "";

    if (!nom || !email || !password) {
        return res.status(400).json({ error: "Nom, email et mot de passe sont requis." });
    }

    if (password.length < 8) {
        return res.status(400).json({ error: "Le mot de passe doit contenir au moins 8 caractères." });
    }

    const createsEntreprise = Boolean(nomEntreprise);

    if (createsEntreprise && !publicRegistrationEnabled) {
        return res.status(403).json({ error: "La création publique d'entreprise est désactivée." });
    }

    if (!createsEntreprise && (!req.user || req.user.role !== "ADMIN")) {
        return res.status(403).json({
            error: "Seul un ADMIN connecté peut ajouter un utilisateur à son entreprise.",
        });
    }

    let role = "ADMIN";
    if (!createsEntreprise) {
        role = typeof req.body.role === "string" ? req.body.role.toUpperCase() : "TECHNICIEN";
        if (!ROLES.has(role)) {
            return res.status(400).json({ error: "Rôle invalide." });
        }
    }

    let client;

    try {
        client = await pool.connect();
        const hashedPassword = await bcrypt.hash(password, 12);
        await client.query("BEGIN");

        let entrepriseId;
        if (createsEntreprise) {
            const entrepriseResult = await client.query(
                "INSERT INTO entreprises (nom) VALUES ($1) RETURNING id",
                [nomEntreprise]
            );
            entrepriseId = entrepriseResult.rows[0].id;
        } else {
            entrepriseId = req.user.entreprise_id;
        }

        const userResult = await client.query(
            `INSERT INTO utilisateurs (entreprise_id, nom, email, password, role)
             VALUES ($1, $2, $3, $4, $5)
             RETURNING id, entreprise_id, nom, email, role, onboarding_completed`,
            [entrepriseId, nom, email, hashedPassword, role]
        );

        await client.query("COMMIT");
        return res.status(201).json({
            message: createsEntreprise
                ? "Entreprise et compte administrateur créés."
                : "Utilisateur créé.",
            user: publicUser(userResult.rows[0]),
        });
    } catch (error) {
        if (client) await client.query("ROLLBACK");

        if (error.code === "23505") {
            return res.status(409).json({ error: "Cet email est déjà utilisé." });
        }

        console.error("Échec de l'inscription", error);
        return res.status(500).json({ error: "Impossible de créer le compte." });
    } finally {
        client?.release();
    }
});

router.post("/login", authRateLimit, authAccountRateLimit, async (req, res) => {
    const email = typeof req.body.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const password = typeof req.body.password === "string" ? req.body.password : "";
    const totpCode = typeof req.body.totp_code === "string" ? req.body.totp_code.replace(/\s/g, "") : "";

    if (!email || !password) {
        return res.status(400).json({ error: "Email et mot de passe sont requis." });
    }

    if (!process.env.JWT_SECRET) {
        console.error("JWT_SECRET n'est pas configuré.");
        return res.status(500).json({ error: "Erreur de configuration serveur." });
    }

    try {
        const result = await pool.query(
            `SELECT id, entreprise_id, nom, email, password, role, doit_changer_mot_de_passe,
                    conditions_version, cookies_choice, onboarding_completed, signature_url, permissions, totp_secret_chiffre, totp_active, session_version
             FROM utilisateurs
             WHERE email = $1 AND actif = TRUE
             LIMIT 1`,
            [email]
        );
        const user = result.rows[0];

        if (!user || !(await bcrypt.compare(password, user.password))) {
            return res.status(401).json({ error: "Identifiants incorrects." });
        }
        if (user.role === "ADMIN" && (!user.totp_active || !user.totp_secret_chiffre)) {
            const setupToken = crypto.randomBytes(32).toString("base64url");
            await pool.query(
                `UPDATE utilisateurs
                 SET totp_setup_token_hash = $1,
                     totp_setup_expires_at = NOW() + INTERVAL '10 minutes',
                     totp_pending_secret_chiffre = NULL,
                     totp_pending_expires_at = NULL
                 WHERE id = $2`,
                [setupTokenHash(setupToken), user.id]
            );
            return res.json({ mfa_setup_required: true, setup_token: setupToken });
        }
        if (user.role === "SUPER_DEVELOPPEUR"
            || (user.role === "ADMIN" && (user.totp_active || user.totp_secret_chiffre))) {
            if (!user.totp_active || !user.totp_secret_chiffre) {
                return res.status(403).json({ error: "La double authentification doit être configurée pour ce compte." });
            }
            if (!/^\d{6}$/.test(totpCode)) return res.status(401).json({ error: "Code d’authentification incorrect." });
            const verification = await verifyTotp({ secret: decryptSecret(user.totp_secret_chiffre), token: totpCode, epochTolerance: 30 });
            if (!verification.valid) return res.status(401).json({ error: "Code d'authentification incorrect." });
        }

        const sessionId = crypto.randomUUID();
        await pool.query(
            `INSERT INTO user_sessions (id, utilisateur_id, entreprise_id, expires_at, user_agent, ip_address)
             VALUES ($1, $2, $3, NOW() + INTERVAL '24 hours', $4, $5)`,
            [sessionId, user.id, user.entreprise_id, String(req.get("user-agent") || "").slice(0, 500), req.ip || null]
        );
        const token = signSession({ ...user, session_id: sessionId });

        res.cookie(COOKIE_NAME, token, sessionCookieOptions());
        return res.json({ user: publicUser(user) });
    } catch (error) {
        console.error("Échec de la connexion", error);
        return res.status(500).json({ error: "Impossible de se connecter." });
    }
});

router.post("/totp/skip", authRateLimit, async (req, res) => {
    const token = typeof req.body.setup_token === "string" ? req.body.setup_token : "";
    if (token.length < 40) return res.status(400).json({ error: "Demande de connexion invalide." });
    try {
        const result = await pool.query(
            `SELECT id, entreprise_id, nom, email, role, doit_changer_mot_de_passe,
                    conditions_version, cookies_choice, onboarding_completed, signature_url, permissions, session_version
             FROM utilisateurs
             WHERE totp_setup_token_hash = $1 AND totp_setup_expires_at > NOW()
               AND actif = TRUE AND role = 'ADMIN' AND totp_active = FALSE`,
            [setupTokenHash(token)]
        );
        const user = result.rows[0];
        if (!user) return res.status(401).json({ error: "Demande expirée. Reconnectez-vous pour recommencer." });
        const sessionId = crypto.randomUUID();
        await pool.query(
            `INSERT INTO user_sessions (id, utilisateur_id, entreprise_id, expires_at, user_agent, ip_address)
             VALUES ($1, $2, $3, NOW() + INTERVAL '24 hours', $4, $5)`,
            [sessionId, user.id, user.entreprise_id, String(req.get("user-agent") || "").slice(0, 500), req.ip || null]
        );
        await pool.query(
            `UPDATE utilisateurs
             SET totp_setup_token_hash = NULL, totp_setup_expires_at = NULL,
                 totp_pending_secret_chiffre = NULL, totp_pending_expires_at = NULL
             WHERE id = $1`,
            [user.id]
        );
        res.cookie(COOKIE_NAME, signSession({ ...user, session_id: sessionId }), sessionCookieOptions());
        return res.status(204).send();
    } catch (error) {
        console.error("Échec du report de la configuration MFA", error);
        return res.status(500).json({ error: "Impossible de poursuivre sans activer la double authentification." });
    }
});

router.get("/me", verifyToken, async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT u.id, $2::bigint AS entreprise_id, u.nom, u.email, u.role, u.doit_changer_mot_de_passe,
                    u.conditions_version, u.cookies_choice, u.onboarding_completed, u.signature_url, u.permissions,
                    e.nom AS entreprise_nom, e.logo_url AS entreprise_logo_url,
                    e.report_settings AS entreprise_report_settings
             FROM utilisateurs u
             JOIN entreprises e
               ON e.id = $2
             WHERE u.id = $1 AND u.actif = TRUE
               AND (u.entreprise_id = $2 OR (u.role = 'SUPER_DEVELOPPEUR' AND $2 = $3))`,
            [req.user.id, req.user.entreprise_id, req.user.impersonated_company_id]
        );
        const user = result.rows[0];

        if (!user) {
            const { maxAge: _maxAge, ...clearOptions } = sessionCookieOptions();
            res.clearCookie(COOKIE_NAME, clearOptions);
            return res.status(401).json({ error: "Session utilisateur introuvable." });
        }

        return res.json({
            user: publicUser({ ...user, ...req.user }),
            entreprise: companyPayload(user),
        });
    } catch (error) {
        console.error("Échec de la lecture du profil", error);
        return res.status(500).json({ error: "Impossible de charger le profil." });
    }
});

router.post("/totp/setup", authRateLimit, async (req, res) => {
    const token = typeof req.body.setup_token === "string" ? req.body.setup_token : "";
    if (token.length < 40) return res.status(400).json({ error: "Demande de configuration invalide." });
    try {
        const result = await pool.query(
            `SELECT id, email FROM utilisateurs
             WHERE totp_setup_token_hash = $1 AND totp_setup_expires_at > NOW()
               AND actif = TRUE AND role = 'ADMIN'`,
            [setupTokenHash(token)]
        );
        if (!result.rowCount) return res.status(401).json({ error: "Demande expirée. Reconnectez-vous pour recommencer." });
        const secret = createTotpSecret();
        await pool.query(
            `UPDATE utilisateurs
             SET totp_pending_secret_chiffre = $1,
                 totp_pending_expires_at = NOW() + INTERVAL '10 minutes'
             WHERE id = $2`,
            [encryptSecret(secret), result.rows[0].id]
        );
        return res.json({ secret, otpauth_uri: totpUri(secret, result.rows[0].email) });
    } catch (error) {
        console.error("Échec de préparation MFA", error);
        return res.status(500).json({ error: "Impossible de préparer la double authentification." });
    }
});

router.post("/totp/confirm", authRateLimit, async (req, res) => {
    const token = typeof req.body.setup_token === "string" ? req.body.setup_token : "";
    const code = typeof req.body.code === "string" ? req.body.code.replace(/\s/g, "") : "";
    if (token.length < 40 || !/^\d{6}$/.test(code)) return res.status(400).json({ error: "Code ou demande de configuration invalide." });
    try {
        const result = await pool.query(
            `SELECT id, totp_pending_secret_chiffre
             FROM utilisateurs
             WHERE totp_setup_token_hash = $1 AND totp_setup_expires_at > NOW()
               AND totp_pending_expires_at > NOW()
               AND actif = TRUE AND role = 'ADMIN'`,
            [setupTokenHash(token)]
        );
        const user = result.rows[0];
        if (!user?.totp_pending_secret_chiffre) return res.status(401).json({ error: "Configuration expirée. Recommencez la connexion." });
        const secret = decryptSecret(user.totp_pending_secret_chiffre);
        const verification = await verifyTotp({ secret, token: code, epochTolerance: 30 });
        if (!verification.valid) return res.status(401).json({ error: "Code incorrect. Vérifiez l’heure de votre appareil et réessayez." });
        await pool.query(
            `UPDATE utilisateurs
             SET totp_secret_chiffre = totp_pending_secret_chiffre,
                 totp_active = TRUE,
                 totp_pending_secret_chiffre = NULL,
                 totp_pending_expires_at = NULL,
                 totp_setup_token_hash = NULL,
                 totp_setup_expires_at = NULL,
                 session_version = session_version + 1,
                 updated_at = NOW()
             WHERE id = $1`,
            [user.id]
        );
        await revokeUserSessions(user.id);
        return res.json({ configured: true });
    } catch (error) {
        console.error("Échec de confirmation MFA", error);
        return res.status(500).json({ error: "Impossible d’activer la double authentification." });
    }
});

router.get("/sessions", verifyToken, async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT id, created_at, last_seen_at, expires_at, user_agent, ip_address,
                    (id = $3::uuid) AS current
             FROM user_sessions
             WHERE utilisateur_id = $1 AND entreprise_id = $2
               AND revoked_at IS NULL AND expires_at > NOW()
             ORDER BY last_seen_at DESC`,
            [req.user.id, req.user.home_entreprise_id, req.user.session_id]
        );
        return res.json({ sessions: result.rows });
    } catch (error) {
        console.error("Échec de lecture des sessions", error);
        return res.status(500).json({ error: "Impossible de charger les sessions." });
    }
});

router.delete("/sessions/:id", verifyToken, async (req, res) => {
    const sessionId = String(req.params.id || "");
    if (!/^[0-9a-f-]{36}$/i.test(sessionId)) return res.status(400).json({ error: "Identifiant de session invalide." });
    try {
        const result = await pool.query(
            `UPDATE user_sessions SET revoked_at = NOW()
             WHERE id = $1 AND utilisateur_id = $2 AND entreprise_id = $3
               AND revoked_at IS NULL
             RETURNING id`,
            [sessionId, req.user.id, req.user.home_entreprise_id]
        );
        if (!result.rowCount) return res.status(404).json({ error: "Session introuvable ou déjà révoquée." });
        if (sessionId === req.user.session_id) {
            const { maxAge: _maxAge, ...clearOptions } = sessionCookieOptions();
            res.clearCookie(COOKIE_NAME, clearOptions);
        }
        return res.status(204).send();
    } catch (error) {
        console.error("Échec de révocation de session", error);
        return res.status(500).json({ error: "Impossible de révoquer cette session." });
    }
});

router.put("/password", verifyToken, authRateLimit, async (req, res) => {
    const currentPassword = typeof req.body.current_password === "string" ? req.body.current_password : "";
    const newPassword = typeof req.body.new_password === "string" ? req.body.new_password : "";
    if (!currentPassword || newPassword.length < 8) {
        return res.status(400).json({ error: "Le mot de passe actuel et un nouveau mot de passe de 8 caractères minimum sont requis." });
    }
    if (currentPassword === newPassword) {
        return res.status(400).json({ error: "Le nouveau mot de passe doit être différent de l’ancien." });
    }
    try {
        const result = await pool.query(
            "SELECT password FROM utilisateurs WHERE id = $1 AND entreprise_id = $2 AND actif = TRUE",
            [req.user.id, req.user.home_entreprise_id]
        );
        if (!result.rowCount || !(await bcrypt.compare(currentPassword, result.rows[0].password))) {
            return res.status(401).json({ error: "Mot de passe actuel incorrect." });
        }
        const hashedPassword = await bcrypt.hash(newPassword, 12);
        await pool.query(
            "UPDATE utilisateurs SET password = $1, session_version = session_version + 1, doit_changer_mot_de_passe = FALSE, updated_at = NOW() WHERE id = $2 AND (entreprise_id = $3 OR role = 'SUPER_DEVELOPPEUR')",
            [hashedPassword, req.user.id, req.user.home_entreprise_id]
        );
        await revokeUserSessions(req.user.id);
        await logActivity({ user: req.user, action: "UPDATE", resourceType: "utilisateur", resourceId: req.user.id, summary: "Mot de passe modifié." });
        const { maxAge: _maxAge, ...clearOptions } = sessionCookieOptions();
        res.clearCookie(COOKIE_NAME, clearOptions);
        return res.status(204).send();
    } catch (error) {
        console.error("Échec de la modification du mot de passe", error);
        return res.status(500).json({ error: "Impossible de modifier le mot de passe." });
    }
});

router.delete("/account", verifyToken, authRateLimit, async (req, res) => {
    const currentPassword = typeof req.body.current_password === "string" ? req.body.current_password : "";
    const confirmation = typeof req.body.confirmation === "string" ? req.body.confirmation.trim() : "";
    if (!currentPassword || confirmation !== "SUPPRIMER") {
        return res.status(400).json({ error: "Mot de passe et confirmation SUPPRIMER requis." });
    }
    if (req.user.role === "SUPER_DEVELOPPEUR" || req.user.impersonated_company_id) {
        return res.status(403).json({ error: "Ce compte ne peut pas être supprimé depuis une session d’assistance." });
    }

    const client = await pool.connect();
    const mediaUrls = [];
    try {
        await client.query("BEGIN");
        const userResult = await client.query(
            `SELECT id, entreprise_id, nom, email, password, role, signature_url
             FROM utilisateurs
             WHERE id = $1 AND entreprise_id = $2 AND actif = TRUE
             FOR UPDATE`,
            [req.user.id, req.user.home_entreprise_id]
        );
        const user = userResult.rows[0];
        if (!user || !(await bcrypt.compare(currentPassword, user.password))) {
            await client.query("ROLLBACK");
            return res.status(401).json({ error: "Mot de passe actuel incorrect." });
        }

        if (user.role === "ADMIN") {
            const mediaResult = await client.query(
                `SELECT e.logo_url, u.signature_url AS user_signature_url,
                        i.signature_url AS intervention_signature_url, p.url AS photo_url
                 FROM entreprises e
                 LEFT JOIN utilisateurs u ON u.entreprise_id = e.id
                 LEFT JOIN interventions i ON i.entreprise_id = e.id
                 LEFT JOIN photos p ON p.entreprise_id = e.id
                 WHERE e.id = $1`,
                [user.entreprise_id]
            );
            mediaUrls.push(...uniqueMediaUrls(mediaResult.rows, "logo_url", "user_signature_url", "intervention_signature_url", "photo_url"));

            await client.query("DELETE FROM photos WHERE entreprise_id = $1", [user.entreprise_id]);
            await client.query("DELETE FROM notifications WHERE entreprise_id = $1", [user.entreprise_id]);
            await client.query("DELETE FROM activites WHERE entreprise_id = $1", [user.entreprise_id]);
            await client.query("DELETE FROM journal_envois_email WHERE entreprise_id = $1", [user.entreprise_id]);
            await client.query("DELETE FROM connexions_email WHERE entreprise_id = $1", [user.entreprise_id]);
            await client.query("DELETE FROM connexions_google WHERE entreprise_id = $1", [user.entreprise_id]);
            await client.query("DELETE FROM interventions WHERE entreprise_id = $1", [user.entreprise_id]);
            await client.query("DELETE FROM documents_commerciaux WHERE entreprise_id = $1", [user.entreprise_id]);
            await client.query("DELETE FROM modeles_rapport WHERE entreprise_id = $1", [user.entreprise_id]);
            await client.query("DELETE FROM contacts_clients WHERE entreprise_id = $1", [user.entreprise_id]);
            await client.query("DELETE FROM equipements WHERE entreprise_id = $1", [user.entreprise_id]);
            await client.query("DELETE FROM clients WHERE entreprise_id = $1", [user.entreprise_id]);
            await client.query("DELETE FROM utilisateurs WHERE entreprise_id = $1", [user.entreprise_id]);
            await client.query("DELETE FROM entreprises WHERE id = $1", [user.entreprise_id]);
            await client.query("COMMIT");
        } else {
            mediaUrls.push(user.signature_url);
            const replacement = await client.query(
                `SELECT id FROM utilisateurs
                 WHERE entreprise_id = $1 AND role = 'ADMIN' AND actif = TRUE
                 ORDER BY id ASC LIMIT 1`,
                [user.entreprise_id]
            );
            const replacementAdminId = replacement.rows[0]?.id;
            if (!replacementAdminId) {
                await client.query("ROLLBACK");
                return res.status(409).json({ error: "Impossible de supprimer ce compte sans administrateur actif dans l’entreprise." });
            }
            await client.query("UPDATE interventions SET technicien_id = NULL, updated_at = NOW() WHERE technicien_id = $1 AND entreprise_id = $2", [user.id, user.entreprise_id]);
            await client.query("UPDATE clients SET utilisateur_id = NULL, updated_at = NOW() WHERE utilisateur_id = $1 AND entreprise_id = $2", [user.id, user.entreprise_id]);
            await client.query("UPDATE modeles_rapport SET createur_id = $1, updated_at = NOW() WHERE createur_id = $2 AND entreprise_id = $3", [replacementAdminId, user.id, user.entreprise_id]);
            await client.query("UPDATE documents_commerciaux SET createur_id = $1, updated_at = NOW() WHERE createur_id = $2 AND entreprise_id = $3", [replacementAdminId, user.id, user.entreprise_id]);
            await client.query("DELETE FROM notifications WHERE utilisateur_id = $1 AND entreprise_id = $2", [user.id, user.entreprise_id]);
            await client.query("DELETE FROM utilisateurs WHERE id = $1 AND entreprise_id = $2", [user.id, user.entreprise_id]);
            await client.query("COMMIT");
        }

        await Promise.allSettled(uniqueMediaUrls(mediaUrls.map((url) => ({ url })), "url").map((url) => removeStoredUpload(url)));
        const { maxAge: _maxAge, ...clearOptions } = sessionCookieOptions();
        res.clearCookie(COOKIE_NAME, clearOptions);
        return res.json({ deleted: true });
    } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        console.error("Échec de la suppression du compte", error);
        return res.status(500).json({ error: "Impossible de supprimer le compte." });
    } finally {
        client.release();
    }
});

router.put("/consent", verifyToken, async (req, res) => {
    const acceptsTerms = req.body.accept_terms === true;
    const cookiesChoice = req.body.cookies_choice === "all" ? "all" : "necessary";
    if (!acceptsTerms) return res.status(400).json({ error: "L'acceptation des conditions d'utilisation est requise." });
    await pool.query(
        `UPDATE utilisateurs SET conditions_version=$1, conditions_acceptees_at=NOW(),
         cookies_choice=$2, updated_at=NOW() WHERE id=$3 AND entreprise_id=$4`,
        [TERMS_VERSION, cookiesChoice, req.user.id, req.user.home_entreprise_id]
    );
    return res.status(204).send();
});

router.put("/onboarding", verifyToken, async (req, res) => {
    const completed = req.body.completed === true;
    try {
        const result = await pool.query(
            `UPDATE utilisateurs SET onboarding_completed=$1, updated_at=NOW()
             WHERE id=$2 AND entreprise_id=$3
             RETURNING onboarding_completed`,
            [completed, req.user.id, req.user.home_entreprise_id]
        );
        if (!result.rowCount) return res.status(404).json({ error: "Compte introuvable." });
        return res.json({ onboarding_completed: result.rows[0].onboarding_completed });
    } catch (error) {
        console.error("Échec de l'enregistrement du tutoriel", error);
        return res.status(500).json({ error: "Impossible d'enregistrer l'état du tutoriel." });
    }
});

router.get("/companies", verifyToken, requireRole(["ADMIN"]), async (req, res) => {
    if (req.user.role !== "SUPER_DEVELOPPEUR") return res.status(403).json({ error: "Accès réservé au super-développeur." });
    const result = await pool.query("SELECT id, nom, created_at FROM entreprises ORDER BY nom ASC, id ASC");
    return res.json(result.rows);
});

router.post("/support-session", verifyToken, requireRole(["ADMIN"]), async (req, res) => {
    if (req.user.role !== "SUPER_DEVELOPPEUR") return res.status(403).json({ error: "Accès réservé au super-développeur." });
    const entrepriseId = Number(req.body.entreprise_id);
    if (!Number.isSafeInteger(entrepriseId) || entrepriseId <= 0) return res.status(400).json({ error: "Entreprise invalide." });
    const company = await pool.query("SELECT id, nom FROM entreprises WHERE id=$1", [entrepriseId]);
    if (!company.rowCount) return res.status(404).json({ error: "Entreprise introuvable." });
    const now = Math.floor(Date.now() / 1000);
    const token = signSession(req.user, {
        impersonated_company_id: entrepriseId,
        support_expires_at: now + SUPPORT_DURATION_SECONDS,
    });
    res.cookie(COOKIE_NAME, token, sessionCookieOptions());
    await logActivity({ user: { ...req.user, entreprise_id: entrepriseId }, action: "SUPPORT_START", resourceType: "entreprise", resourceId: entrepriseId, summary: `Session d'assistance ouverte en lecture seule par ${req.user.nom}.` });
    return res.json({ entreprise: company.rows[0] });
});

router.post("/support-session/elevate", verifyToken, authRateLimit, async (req, res) => {
    if (req.user.role !== "SUPER_DEVELOPPEUR" || !req.user.impersonated_company_id) return res.status(403).json({ error: "Aucune session d'assistance active." });
    const password = typeof req.body.password === "string" ? req.body.password : "";
    const result = await pool.query("SELECT password, totp_secret_chiffre, totp_active FROM utilisateurs WHERE id=$1 AND entreprise_id=$2 AND actif=TRUE", [req.user.id, req.user.home_entreprise_id]);
    if (!result.rowCount || !(await bcrypt.compare(password, result.rows[0].password))) return res.status(401).json({ error: "Mot de passe incorrect." });
    const totpCode = typeof req.body.totp_code === "string" ? req.body.totp_code.replace(/\s/g, "") : "";
    const verification = result.rows[0].totp_active && result.rows[0].totp_secret_chiffre
        ? await verifyTotp({ secret: decryptSecret(result.rows[0].totp_secret_chiffre), token: totpCode, epochTolerance: 30 })
        : { valid: false };
    if (!verification.valid) return res.status(401).json({ error: "Code d'authentification incorrect." });
    const now = Math.floor(Date.now() / 1000);
    const token = signSession(req.user, {
        impersonated_company_id: req.user.impersonated_company_id,
        support_expires_at: req.user.support_expires_at,
        support_write_until: Math.min(now + SUPPORT_WRITE_SECONDS, req.user.support_expires_at),
    });
    res.cookie(COOKIE_NAME, token, sessionCookieOptions());
    await logActivity({ user: req.user, action: "SUPPORT_ELEVATE", resourceType: "entreprise", resourceId: req.user.entreprise_id, summary: "Élévation d'assistance en écriture pour 10 minutes." });
    return res.status(204).send();
});

router.delete("/support-session", verifyToken, async (req, res) => {
    if (req.user.role !== "SUPER_DEVELOPPEUR") return res.status(403).json({ error: "Accès réservé au super-développeur." });
    res.cookie(COOKIE_NAME, signSession(req.user), sessionCookieOptions());
    return res.status(204).send();
});

router.put("/company", verifyToken, requireRole(["ADMIN"]), async (req, res) => {
    try {
        const currentResult = await pool.query(
            "SELECT id, nom, logo_url, report_settings FROM entreprises WHERE id = $1",
            [req.user.entreprise_id]
        );
        if (!currentResult.rowCount) return res.status(404).json({ error: "Entreprise introuvable." });

        const current = currentResult.rows[0];
        const source = req.body?.report_settings && typeof req.body.report_settings === "object"
            ? req.body.report_settings
            : req.body || {};
        const previous = current.report_settings || {};
        const accentColor = source.accent_color === undefined
            ? previous.accent_color || "#1d4ed8"
            : limitedText(source.accent_color, 7).toLowerCase();
        if (!/^#[0-9a-f]{6}$/.test(accentColor)) {
            return res.status(400).json({ error: "La couleur d'accent doit être au format #RRGGBB." });
        }
        const headerStyle = source.header_style === undefined
            ? previous.header_style || "minimal"
            : source.header_style;
        if (!REPORT_HEADER_STYLES.has(headerStyle)) {
            return res.status(400).json({ error: "Style d'en-tête invalide." });
        }

        const settings = {
            display_name: source.display_name === undefined ? previous.display_name || "" : limitedText(source.display_name, 150),
            address: source.address === undefined ? previous.address || "" : limitedText(source.address, 300),
            phone: source.phone === undefined ? previous.phone || "" : limitedText(source.phone, 40),
            email: source.email === undefined ? previous.email || "" : limitedText(source.email, 254),
            website: source.website === undefined ? previous.website || "" : limitedText(source.website, 200),
            registration: source.registration === undefined ? previous.registration || "" : limitedText(source.registration, 120),
            footer_text: source.footer_text === undefined ? previous.footer_text || "" : limitedText(source.footer_text, 240),
            default_email_message: source.default_email_message === undefined ? previous.default_email_message || "" : limitedText(source.default_email_message, 1200),
            default_email_subject: source.default_email_subject === undefined ? previous.default_email_subject || "" : limitedText(source.default_email_subject, 255),
            logo_scale: Math.min(140, Math.max(60, Math.round(Number(source.logo_scale ?? previous.logo_scale ?? 100) || 100))),
            report_number_start_year: new Date().getFullYear(),
            report_number_start_sequence: Math.min(9999, Math.max(0, Math.round(Number(source.report_number_start_sequence ?? previous.report_number_start_sequence ?? 0) || 0))),
            accent_color: accentColor,
            header_style: headerStyle,
            show_intervium: source.show_intervium === undefined ? Boolean(previous.show_intervium) : source.show_intervium === true,
        };
        const result = await pool.query(
            `UPDATE entreprises
             SET report_settings = $1::jsonb, updated_at = NOW()
             WHERE id = $2
             RETURNING id, nom, logo_url, report_settings`,
            [JSON.stringify(settings), req.user.entreprise_id]
        );
        return res.json({ entreprise: companyPayload(result.rows[0]) });
    } catch (error) {
        console.error("Échec de la personnalisation de l'entreprise", error);
        return res.status(500).json({ error: "Impossible d'enregistrer la personnalisation du PDF." });
    }
});

router.get("/users", verifyToken, requireRole(["ADMIN"]), async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT id, entreprise_id, nom, email, role, actif, signature_url, permissions, created_at, updated_at
             FROM utilisateurs
             WHERE entreprise_id = $1 AND role = 'TECHNICIEN'
             ORDER BY actif DESC, nom ASC, id ASC`,
            [req.user.entreprise_id]
        );
        return res.json(result.rows);
    } catch (error) {
        console.error("Échec de la liste des techniciens", error);
        return res.status(500).json({ error: "Impossible de charger les techniciens." });
    }
});

router.post("/users", verifyToken, requireRole(["ADMIN"]), async (req, res) => {
    const nom = typeof req.body.nom === "string" ? req.body.nom.trim() : "";
    const email = typeof req.body.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const password = typeof req.body.password === "string" ? req.body.password : "";

    if (!nom || !email || !password) {
        return res.status(400).json({ error: "Nom, email et mot de passe sont requis." });
    }
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ error: "Adresse email invalide." });
    }
    if (password.length < 8) {
        return res.status(400).json({ error: "Le mot de passe doit contenir au moins 8 caractères." });
    }

    try {
        const hashedPassword = await bcrypt.hash(password, 12);
        const result = await pool.query(
            `INSERT INTO utilisateurs
                (entreprise_id, nom, email, password, role, actif)
             VALUES ($1, $2, $3, $4, 'TECHNICIEN', TRUE)
             RETURNING id, entreprise_id, nom, email, role, actif, signature_url, permissions, created_at, updated_at`,
            [req.user.entreprise_id, nom, email, hashedPassword]
        );
        await logActivity({ user: req.user, action: "CREATE", resourceType: "utilisateur", resourceId: result.rows[0].id, summary: `Technicien « ${result.rows[0].nom} » ajouté.` });
        return res.status(201).json({ user: result.rows[0] });
    } catch (error) {
        if (error.code === "23505") {
            return res.status(409).json({ error: "Cette adresse email est déjà utilisée." });
        }
        console.error("Échec de la création du technicien", error);
        return res.status(500).json({ error: "Impossible de créer le technicien." });
    }
});

router.patch("/users/:id/status", verifyToken, requireRole(["ADMIN"]), async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0 || typeof req.body.actif !== "boolean") {
        return res.status(400).json({ error: "Identifiant ou statut invalide." });
    }

    try {
        const result = await pool.query(
            `UPDATE utilisateurs
             SET actif = $1, session_version = session_version + 1, updated_at = NOW()
             WHERE id = $2 AND entreprise_id = $3 AND role = 'TECHNICIEN'
             RETURNING id, entreprise_id, nom, email, role, actif, signature_url, created_at, updated_at`,
            [req.body.actif, id, req.user.entreprise_id]
        );
        if (result.rowCount === 0) {
            return res.status(404).json({ error: "Technicien introuvable." });
        }
        await revokeUserSessions(id);
        return res.json({ user: result.rows[0] });
    } catch (error) {
        console.error("Échec du changement de statut du technicien", error);
        return res.status(500).json({ error: "Impossible de modifier le technicien." });
    }
});

router.patch("/users/:id", verifyToken, requireRole(["ADMIN"]), async (req, res) => {
    const id = Number(req.params.id);
    const nom = typeof req.body.nom === "string" ? req.body.nom.trim().slice(0, 100) : undefined;
    const password = typeof req.body.password === "string" ? req.body.password : undefined;
    const permissions = req.body.permissions;
    const permissionKeys = ["create_reports", "view_all_reports", "create_clients", "edit_clients", "create_equipment", "edit_equipment", "edit_own_reports", "edit_all_reports", "delete_reports", "delete_all_reports", "send_reports", "send_all_reports"];
    if (permissions !== undefined && (!permissions || typeof permissions !== "object" || Array.isArray(permissions) || Object.keys(permissions).some((key) => !permissionKeys.includes(key)) || permissionKeys.some((key) => typeof permissions[key] !== "boolean"))) return res.status(400).json({ error: "Autorisations technicien invalides." });
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: "Identifiant technicien invalide." });
    if (nom !== undefined && !nom) return res.status(400).json({ error: "Le nom du technicien est requis." });
    if (password !== undefined && password !== "" && password.length < 8) {
        return res.status(400).json({ error: "Le nouveau mot de passe doit contenir au moins 8 caractères." });
    }
    if (nom === undefined && !password && permissions === undefined) return res.status(400).json({ error: "Aucune modification fournie." });

    try {
        const assignments = [];
        const values = [];
        if (nom !== undefined) {
            values.push(nom);
            assignments.push(`nom = $${values.length}`);
        }
        if (password) {
            values.push(await bcrypt.hash(password, 12));
            assignments.push(`password = ${values.length}`, "session_version = session_version + 1", "doit_changer_mot_de_passe = FALSE");
        }
        if (permissions !== undefined) {
            values.push(JSON.stringify(permissions));
            assignments.push(`permissions = $${values.length}::jsonb`);
        }
        values.push(id, req.user.entreprise_id);
        const result = await pool.query(
            `UPDATE utilisateurs
             SET ${assignments.join(", ")}, updated_at = NOW()
             WHERE id = $${values.length - 1} AND entreprise_id = $${values.length} AND role = 'TECHNICIEN'
             RETURNING id, entreprise_id, nom, email, role, actif, signature_url, permissions, created_at, updated_at`,
            values
        );
        if (!result.rowCount) return res.status(404).json({ error: "Technicien introuvable." });
        if (password) await revokeUserSessions(id);
        await logActivity({ user: req.user, action: "UPDATE", resourceType: "utilisateur", resourceId: id, summary: `Compte technicien « ${result.rows[0].nom} » modifié.` });
        return res.json({ user: result.rows[0] });
    } catch (error) {
        console.error("Échec de la modification du compte technicien", error);
        return res.status(500).json({ error: "Impossible de modifier le compte technicien." });
    }
});

router.patch("/users/:id/email", verifyToken, requireRole(["ADMIN"]), async (req, res) => {
    const id = Number(req.params.id);
    const email = typeof req.body.email === "string" ? req.body.email.trim().toLowerCase() : "";
    if (!Number.isSafeInteger(id) || id <= 0 || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: "Adresse email invalide." });
    try {
        const result = await pool.query(
            `UPDATE utilisateurs SET email=$1, session_version=session_version + 1, updated_at=NOW()
             WHERE id=$2 AND entreprise_id=$3 AND role='TECHNICIEN'
             RETURNING id, entreprise_id, nom, email, role, actif, signature_url, created_at, updated_at`,
            [email, id, req.user.entreprise_id]
        );
        if (!result.rowCount) return res.status(404).json({ error: "Technicien introuvable." });
        await revokeUserSessions(id);
        await logActivity({ user: req.user, action: "UPDATE", resourceType: "utilisateur", resourceId: id, summary: `Adresse de connexion de « ${result.rows[0].nom} » modifiée.` });
        return res.json({ user: result.rows[0] });
    } catch (error) {
        if (error.code === "23505") return res.status(409).json({ error: "Cette adresse email est déjà utilisée." });
        return res.status(500).json({ error: "Impossible de modifier l’adresse email." });
    }
});

router.delete("/users/:id", verifyToken, requireRole(["ADMIN"]), async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) {
        return res.status(400).json({ error: "Identifiant technicien invalide." });
    }

    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        const technician = await client.query(
            `SELECT id, nom, email
             FROM utilisateurs
             WHERE id = $1 AND entreprise_id = $2 AND role = 'TECHNICIEN'
             FOR UPDATE`,
            [id, req.user.entreprise_id]
        );
        if (technician.rowCount === 0) {
            await client.query("ROLLBACK");
            return res.status(404).json({ error: "Technicien introuvable." });
        }

        const interventions = await client.query(
            `UPDATE interventions
             SET technicien_id = NULL, updated_at = NOW()
             WHERE technicien_id = $1 AND entreprise_id = $2`,
            [id, req.user.entreprise_id]
        );

        // Ces ressources sont normalement créées par un ADMIN. La réattribution
        // protège néanmoins les anciennes données avant la suppression définitive.
        const templates = await client.query(
            `UPDATE modeles_rapport
             SET createur_id = $1, updated_at = NOW()
             WHERE createur_id = $2 AND entreprise_id = $3`,
            [req.user.id, id, req.user.entreprise_id]
        );
        const documents = await client.query(
            `UPDATE documents_commerciaux
             SET createur_id = $1, updated_at = NOW()
             WHERE createur_id = $2 AND entreprise_id = $3`,
            [req.user.id, id, req.user.entreprise_id]
        );

        const deleted = await client.query(
            `DELETE FROM utilisateurs
             WHERE id = $1 AND entreprise_id = $2 AND role = 'TECHNICIEN'
             RETURNING id, nom, email`,
            [id, req.user.entreprise_id]
        );
        if (deleted.rowCount !== 1) {
            throw new Error("La suppression du technicien n'a pas été confirmée.");
        }

        await logActivity({ user: req.user, action: "DELETE", resourceType: "utilisateur", resourceId: id, summary: `Technicien « ${deleted.rows[0].nom} » supprimé définitivement.`, client });
        await client.query("COMMIT");
        return res.json({
            deleted: true,
            user: deleted.rows[0],
            detached_interventions: interventions.rowCount,
            reassigned_templates: templates.rowCount,
            reassigned_documents: documents.rowCount,
        });
    } catch (error) {
        await client.query("ROLLBACK");
        console.error("Échec de la suppression définitive du technicien", error);
        return res.status(500).json({
            error: "Impossible de supprimer définitivement le technicien.",
        });
    } finally {
        client.release();
    }
});

router.post("/logout", async (req, res) => {
    const cookieHeader = req.headers?.cookie || "";
    const token = cookieHeader.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${COOKIE_NAME}=`))?.slice(COOKIE_NAME.length + 1);
    if (token && process.env.JWT_SECRET) {
        try {
            const payload = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ["HS256"] });
            if (payload.session_id) await pool.query("UPDATE user_sessions SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL", [payload.session_id]);
        } catch {}
    }
    const { maxAge: _maxAge, ...clearOptions } = sessionCookieOptions();
    res.clearCookie(COOKIE_NAME, clearOptions);
    return res.status(204).send();
});

export default router;
