import crypto from "node:crypto";
import pool from "../config/database.js";
import { rateLimitSessionIdentity } from "./auth.js";

const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function normalizedOrigins(value = "") {
    return value.split(",").map((origin) => origin.trim()).filter(Boolean);
}

function authenticatedRateLimitIdentity(req) {
    const user = req.user || rateLimitSessionIdentity(req);
    if (user && Number.isSafeInteger(user.id) && Number.isSafeInteger(user.entreprise_id)) {
        return `user:${user.entreprise_id}:${user.id}`;
    }
    return null;
}

function rateLimitIdentity(req) {
    const authenticatedIdentity = authenticatedRateLimitIdentity(req);
    if (authenticatedIdentity) return authenticatedIdentity;
    return req.ip || req.socket.remoteAddress || "unknown";
}

export function verifyRequestOrigin(req, res, next) {
    if (!UNSAFE_METHODS.has(req.method)) return next();

    const origin = req.get("origin");
    const referer = req.get("referer");
    const fetchSite = req.get("sec-fetch-site");
    if (process.env.NODE_ENV === "test" && !origin && !referer && !fetchSite) return next();
    const serverOrigin = `${req.protocol}://${req.get("host")}`;
    const allowed = new Set([serverOrigin, ...normalizedOrigins(process.env.FRONTEND_ORIGIN)]);

    if (fetchSite === "cross-site") {
        return res.status(403).json({ error: "Requête intersite refusée." });
    }
    if (!origin && !referer && !fetchSite) {
        return res.status(403).json({ error: "Origine de la requête absente. Requête refusée." });
    }
    if (fetchSite && !["same-origin", "same-site", "none"].includes(fetchSite)) {
        return res.status(403).json({ error: "Contexte de navigation non autorisé." });
    }
    if (!origin && !referer && fetchSite && fetchSite !== "same-origin") {
        return res.status(403).json({ error: "Origine exacte de la requête non vérifiable." });
    }
    if (origin && !allowed.has(origin)) {
        return res.status(403).json({ error: "Origine de la requête non autorisée." });
    }
    if (!origin && referer) {
        try {
            if (!allowed.has(new URL(referer).origin)) {
                return res.status(403).json({ error: "Origine de la requête non autorisée." });
            }
        } catch {
            return res.status(403).json({ error: "En-tête Referer invalide." });
        }
    }
    return next();
}

export function createPersistentRateLimiter({
    name,
    windowMs,
    max,
    message,
    keyGenerator = rateLimitIdentity,
}) {
    if (!name || !Number.isFinite(windowMs) || !Number.isFinite(max) || typeof keyGenerator !== "function") {
        throw new TypeError("Configuration de rate limiter persistante invalide.");
    }
    return async (req, res, next) => {
        try {
            const identity = keyGenerator(req);
            const digest = crypto.createHash("sha256").update(identity).digest("hex");
            const key = `${name}:${digest}`;
            const result = await pool.query(
                `INSERT INTO rate_limits (limiter_key, request_count, reset_at)
                 VALUES ($1, 1, NOW() + ($2::bigint * INTERVAL '1 millisecond'))
                 ON CONFLICT (limiter_key) DO UPDATE SET
                   request_count = CASE WHEN rate_limits.reset_at <= NOW() THEN 1 ELSE rate_limits.request_count + 1 END,
                   reset_at = CASE WHEN rate_limits.reset_at <= NOW() THEN NOW() + ($2::bigint * INTERVAL '1 millisecond') ELSE rate_limits.reset_at END
                 RETURNING request_count, reset_at`,
                [key, windowMs]
            );
            const entry = result.rows[0];
            const resetSeconds = Math.max(1, Math.ceil((new Date(entry.reset_at).getTime() - Date.now()) / 1000));
            res.set("RateLimit-Limit", String(max));
            res.set("RateLimit-Remaining", String(Math.max(0, max - entry.request_count)));
            res.set("RateLimit-Reset", String(Math.ceil(new Date(entry.reset_at).getTime() / 1000)));
            if (entry.request_count > max) {
                res.set("Retry-After", String(resetSeconds));
                return res.status(429).json({ error: message });
            }
            if (Math.random() < 0.01) pool.query("DELETE FROM rate_limits WHERE reset_at < NOW() - INTERVAL '1 day'").catch(() => {});
            return next();
        } catch (error) {
            console.error("Échec du rate limiting persistant", { name, code: error?.code });
            return res.status(503).json({ error: "Protection anti-abus temporairement indisponible." });
        }
    };
}

export function createInMemoryRateLimiter({ windowMs, max, message }) {
    if (!Number.isFinite(windowMs) || !Number.isFinite(max)) {
        throw new TypeError("Configuration de rate limiter mémoire invalide.");
    }

    const counters = new Map();
    const maxEntries = 10_000;
    let nextCleanup = Date.now() + Math.min(windowMs, 60_000);

    return (req, res, next) => {
        const now = Date.now();
        if (now >= nextCleanup) {
            for (const [identity, entry] of counters) {
                if (entry.resetAt <= now) counters.delete(identity);
            }
            nextCleanup = now + Math.min(windowMs, 60_000);
        }

        const identity = req.ip || req.socket.remoteAddress || "unknown";
        let entry = counters.get(identity);
        if (!entry || entry.resetAt <= now) {
            if (counters.size >= maxEntries) {
                const oldestIdentity = counters.keys().next().value;
                if (oldestIdentity !== undefined) counters.delete(oldestIdentity);
            }
            entry = { count: 0, resetAt: now + windowMs };
            counters.set(identity, entry);
        } else {
            counters.delete(identity);
            counters.set(identity, entry);
        }

        entry.count += 1;
        const resetSeconds = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
        res.set("RateLimit-Limit", String(max));
        res.set("RateLimit-Remaining", String(Math.max(0, max - entry.count)));
        res.set("RateLimit-Reset", String(Math.ceil(entry.resetAt / 1000)));
        if (entry.count > max) {
            res.set("Retry-After", String(resetSeconds));
            return res.status(429).json({ error: message });
        }
        return next();
    };
}

export const apiRateLimit = createPersistentRateLimiter({
    name: "api",
    windowMs: 15 * 60 * 1000,
    // Integration tests share a loopback address and can collectively exceed
    // the production IP bucket; keep the real limiter unchanged outside tests.
    max: process.env.NODE_ENV === "test" ? 100000 : 6000,
    message: "Trop de requêtes. Réessayez dans quelques minutes.",
    keyGenerator: (req) => authenticatedRateLimitIdentity(req)
        || `ip:${req.ip || req.socket.remoteAddress || "unknown"}`,
});
