import jwt from "jsonwebtoken";

const INTERNAL_TIMEOUT_MS = 15_000;
const ALLOWED_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "DELETE"]);

export async function callInterviumApi({ user, baseUrl, origin, method = "GET", path, body }) {
    if (!ALLOWED_METHODS.has(method) || typeof path !== "string" || !path.startsWith("/api/")) {
        throw new Error("AI_INTERNAL_ROUTE_NOT_ALLOWED");
    }
    if (method !== "GET" && user?.impersonated_company_id) throw new Error("AI_SUPPORT_SESSION_READ_ONLY");
    if (!process.env.JWT_SECRET || !user?.session_id) {
        throw new Error("AI_INTERNAL_SESSION_UNAVAILABLE");
    }
    const homeCompanyId = Number(user.home_entreprise_id ?? user.entreprise_id);
    const tokenPayload = {
        id: Number(user.id),
        entreprise_id: homeCompanyId,
        nom: String(user.nom || ""),
        role: user.role,
        session_version: Number(user.session_version || 0),
        session_id: String(user.session_id),
        ...(user.impersonated_company_id ? {
            impersonated_company_id: Number(user.impersonated_company_id),
            support_expires_at: Number(user.support_expires_at || 0),
            support_write_until: user.support_write ? Number(user.support_expires_at || 0) : 0,
        } : {}),
    };
    const token = jwt.sign(tokenPayload, process.env.JWT_SECRET, { algorithm: "HS256", expiresIn: "60s" });
    const configuredPort = Number.parseInt(process.env.PORT || "5000", 10);
    const servicePort = Number.isSafeInteger(configuredPort) && configuredPort > 0 && configuredPort <= 65535 ? configuredPort : 5000;
    let targetBaseUrl = `http://127.0.0.1:${servicePort}`;
    if (process.env.NODE_ENV === "test" && baseUrl) {
        const testUrl = new URL(baseUrl);
        if (testUrl.protocol !== "http:" || !["127.0.0.1", "::1", "localhost"].includes(testUrl.hostname)) {
            throw new Error("AI_INTERNAL_TEST_URL_NOT_LOOPBACK");
        }
        targetBaseUrl = testUrl.origin;
    }
    const targetUrl = new URL(path, targetBaseUrl);
    if (targetUrl.hostname !== "127.0.0.1" && targetUrl.hostname !== "::1" && targetUrl.hostname !== "localhost") {
        throw new Error("AI_INTERNAL_DESTINATION_NOT_LOOPBACK");
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), INTERNAL_TIMEOUT_MS);
    try {
        const response = await fetch(targetUrl, {
            method,
            headers: {
                Cookie: `intervium_sid=${encodeURIComponent(token)}`,
                "Sec-Fetch-Site": "same-origin",
                ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
                Accept: "application/json",
            },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
            signal: controller.signal,
            redirect: "error",
        });
        if (response.status === 204) return { status: 204, data: null };
        const type = response.headers.get("content-type") || "";
        if (type.includes("application/pdf") && response.ok) {
            return { status: response.status, data: { download_path: path, filename: response.headers.get("content-disposition")?.match(/filename="?([^";]+)"?/i)?.[1] || null } };
        }
        if (!type.includes("application/json")) {
            if (!response.ok) throw new Error(`AI_INTERNAL_API_${response.status}`);
            throw new Error("AI_INTERNAL_UNEXPECTED_RESPONSE");
        }
        const data = await response.json();
        if (!response.ok) {
            const error = new Error(data?.error || `AI_INTERNAL_API_${response.status}`);
            error.status = response.status;
            error.code = data?.code;
            throw error;
        }
        return { status: response.status, data };
    } catch (error) {
        if (error.name === "AbortError") throw new Error("AI_INTERNAL_API_TIMEOUT");
        throw error;
    } finally {
        clearTimeout(timeout);
    }
}
