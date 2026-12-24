export function normalizeAiMessages(messages) {
    if (!Array.isArray(messages)) return [];
    return messages
        .filter((entry) => entry && ["user", "assistant"].includes(entry.role))
        .map((entry) => ({
            role: entry.role,
            text: typeof entry.text === "string" ? entry.text : typeof entry.content === "string" ? entry.content : "",
        }));
}
