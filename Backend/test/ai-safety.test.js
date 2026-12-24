import test from "node:test";
import assert from "node:assert/strict";
import { redactAiSensitiveText, sanitizeAiValue } from "../services/ai-safety.js";

test("redacts common provider keys, bearer tokens, JWTs and private-key blocks", () => {
    const privateKey = "-----BEGIN PRIVATE KEY-----\nTEST_PRIVATE_MATERIAL\n-----END PRIVATE KEY-----";
    const source = [
        "api_key=AIzaSyDUMMYKEY012345678901234567890123",
        "Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345",
        "token=eyJabcdefghijk.abcdefghijk.abcdefghijk",
        privateKey,
    ].join("\n");
    const safe = redactAiSensitiveText(source);
    assert.doesNotMatch(safe, /AIzaSyDUMMYKEY|abcdefghijklmnopqrstuvwxyz012345|eyJabcdefghijk|TEST_PRIVATE_MATERIAL/);
    assert.match(safe, /secret masqué/);
    assert.match(safe, /clé privée masquée/);
});

test("sanitizes nested tool arguments and removes secret-bearing fields", () => {
    const safe = sanitizeAiValue({
        nom: "Client de test",
        api_key: "must-not-be-kept",
        details: { password: "must-not-be-kept-either", note: "Bearer abcdefghijklmnopqrstuvwxyz012345" },
    });
    assert.equal(safe.nom, "Client de test");
    assert.equal(Object.hasOwn(safe, "api_key"), false);
    assert.equal(Object.hasOwn(safe.details, "password"), false);
    assert.doesNotMatch(safe.details.note, /abcdefghijklmnopqrstuvwxyz012345/);
});
