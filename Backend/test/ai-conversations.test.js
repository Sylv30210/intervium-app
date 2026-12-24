import test from "node:test";
import assert from "node:assert/strict";
import { normalizeAiMessages } from "../../Frontend/ai/conversations.mjs";

test("normalizes persisted database messages to the frontend text shape", () => {
    const messages = normalizeAiMessages([
        { id: 1, role: "user", content: "Bonjour" },
        { id: 2, role: "assistant", content: "Réponse" },
        { role: "system", content: "Ne pas afficher" },
        { role: "assistant", text: "Déjà normalisé" },
    ]);
    assert.deepEqual(messages, [
        { role: "user", text: "Bonjour" },
        { role: "assistant", text: "Réponse" },
        { role: "assistant", text: "Déjà normalisé" },
    ]);
});

test("returns an empty list for invalid message collections", () => {
    assert.deepEqual(normalizeAiMessages(null), []);
    assert.deepEqual(normalizeAiMessages({}), []);
});
