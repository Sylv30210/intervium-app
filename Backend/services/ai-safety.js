const SENSITIVE_KEY_PATTERN = /(?:token|secret|password|passwd|credential|api[_-]?key|private[_-]?key|authorization|cookie|session|bearer)/i;

export function redactAiSensitiveText(value) {
    if (typeof value !== "string") return "";
    let text = value;
    text = text.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[secret masqué]");
    text = text.replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[secret masqué]");
    text = text.replace(/\bAKIA[0-9A-Z]{16}\b/g, "[secret masqué]");
    text = text.replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[secret masqué]");
    text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/-]{12,}={0,2}/gi, "Bearer [secret masqué]");
    text = text.replace(/(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|secret|authorization|mot\s+de\s+passe)\b\s*[:=]\s*)(?:"[^"]*"|\x27[^\x27]*\x27|[^\s,;]+)/gi, "$1[secret masqué]");
    text = text.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[clé privée masquée]");
    return text;
}

export function sanitizeAiValue(value, depth = 0) {
    if (value == null || ["number", "boolean"].includes(typeof value)) return value;
    if (typeof value === "string") return redactAiSensitiveText(value);
    if (depth > 6) return "[contenu imbriqué omis]";
    if (Array.isArray(value)) return value.slice(0, 50).map((entry) => sanitizeAiValue(entry, depth + 1));
    if (typeof value === "object") {
        return Object.fromEntries(Object.entries(value).filter(([key]) => !SENSITIVE_KEY_PATTERN.test(key)).slice(0, 100).map(([key, entry]) => [key, sanitizeAiValue(entry, depth + 1)]));
    }
    return undefined;
}
