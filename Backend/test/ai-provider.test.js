import test from "node:test";
import assert from "node:assert/strict";
import { generateAiReply } from "../services/ai.js";

const user = { id: 1, entreprise_id: 1, role: "ADMIN" };
const fakeClient = (generateContent) => ({ models: { generateContent } });

test("fails closed when the provider key is absent", async () => {
    const previous = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    try {
        await assert.rejects(
            generateAiReply({ message: "test", user }),
            (error) => error.code === "AI_NOT_CONFIGURED" && error.status === 503,
        );
    } finally {
        if (previous === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = previous;
    }
});

test("rejects an empty provider response", async () => {
    const clientOverride = fakeClient(async () => ({ text: "   " }));
    await assert.rejects(
        generateAiReply({ message: "test", user, clientOverride }),
        (error) => error.code === "AI_EMPTY_RESPONSE" && error.status === 502,
    );
});

test("maps provider quota errors without retrying them", async () => {
    let calls = 0;
    const clientOverride = fakeClient(async () => {
        calls += 1;
        throw Object.assign(new Error("quota exhausted"), { status: 429 });
    });
    await assert.rejects(
        generateAiReply({ message: "test", user, clientOverride }),
        (error) => error.code === "AI_QUOTA_EXCEEDED" && error.status === 429,
    );
    assert.equal(calls, 1);
});

test("maps provider authentication errors to a configuration error", async () => {
    const clientOverride = fakeClient(async () => {
        throw Object.assign(new Error("forbidden"), { status: 403 });
    });
    await assert.rejects(
        generateAiReply({ message: "test", user, clientOverride }),
        (error) => error.code === "AI_CONFIGURATION_ERROR" && error.status === 503,
    );
});

test("retries transient provider failures and returns the successful response", async () => {
    let calls = 0;
    const clientOverride = fakeClient(async () => {
        calls += 1;
        if (calls < 3) throw Object.assign(new Error("temporarily unavailable"), { status: 503 });
        return { text: "Réponse simulée pour le test." };
    });
    const result = await generateAiReply({ message: "test", user, clientOverride });
    assert.equal(calls, 3);
    assert.equal(result.reply, "Réponse simulée pour le test.");
});
