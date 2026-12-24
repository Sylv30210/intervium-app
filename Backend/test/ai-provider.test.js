import test from "node:test";
import assert from "node:assert/strict";
import { generateAiReply } from "../services/ai.js";
import { buildConfirmedActionMessage } from "../services/ai-tools.js";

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


test("does not retry definitive provider errors", async () => {
    let calls = 0;
    const clientOverride = fakeClient(async () => {
        calls += 1;
        throw Object.assign(new Error("invalid request"), { status: 400 });
    });
    await assert.rejects(
        generateAiReply({ message: "test", user, clientOverride }),
        (error) => error.code === "AI_UNAVAILABLE" && error.upstreamStatus === 400 && error.upstreamMessage === "invalid request",
    );
    assert.equal(calls, 1);
});

test("caps all transient retries at four provider attempts per message", async () => {
    let calls = 0;
    const clientOverride = fakeClient(async () => {
        calls += 1;
        throw Object.assign(new Error("temporarily unavailable"), { status: 503 });
    });
    await assert.rejects(
        generateAiReply({ message: "test", user, clientOverride }),
        (error) => {
            assert.equal(error.code, "AI_ATTEMPT_LIMIT");
            assert.equal(error.status, 503);
            assert.equal(error.providerAttempts.length, 4);
            assert.deepEqual(error.providerAttempts.map((attempt) => attempt.outcome), ["FAILED", "FAILED", "FAILED", "FAILED"]);
            assert.ok(error.providerAttempts.every((attempt) => attempt.totalTokens === null));
            return true;
        },
    );
    assert.equal(calls, 4);
});

test("allows a multi-step request to use five distinct tool rounds", async () => {
    let calls = 0;
    let toolCalls = 0;
    const clientOverride = fakeClient(async () => {
        calls += 1;
        if (calls <= 5) return { functionCalls: [{ name: "search_clients", args: { query: "Client " + calls } }] };
        return { text: "Résumé final après cinq consultations." };
    });
    const result = await generateAiReply({
        message: "Fais une analyse en plusieurs étapes",
        user,
        clientOverride,
        toolRunner: async () => { toolCalls += 1; return { clients: [] }; },
    });
    assert.equal(calls, 6);
    assert.equal(toolCalls, 5);
    assert.equal(result.toolCalls, 5);
    assert.equal(result.reply, "Résumé final après cinq consultations.");
});

test("does not execute an identical tool call more than once in one request", async () => {
    let calls = 0;
    let toolCalls = 0;
    const clientOverride = fakeClient(async (payload) => {
        calls += 1;
        if (calls <= 2) return { functionCalls: [{ name: "search_clients", args: { query: "Dupont" } }] };
        const response = payload.contents.at(-1)?.parts?.[0]?.functionResponse?.response?.output;
        assert.match(response?.error || "", /déjà été exécutée/);
        return { text: "Je réutilise le résultat déjà obtenu." };
    });
    const result = await generateAiReply({
        message: "Recherche Dupont",
        user,
        clientOverride,
        toolRunner: async () => { toolCalls += 1; return { clients: [{ id: 1 }] }; },
    });
    assert.equal(calls, 3);
    assert.equal(toolCalls, 1);
    assert.equal(result.reply, "Je réutilise le résultat déjà obtenu.");
});

test("returns only token counts explicitly supplied by Gemini", async () => {
    const clientOverride = fakeClient(async () => ({
        text: "Réponse simulée.",
        usageMetadata: { promptTokenCount: 123, candidatesTokenCount: 45, totalTokenCount: 168 },
    }));
    const result = await generateAiReply({ message: "test", user, clientOverride });
    assert.deepEqual(result.providerAttempts, [{
        attemptNumber: 1,
        outcome: "SUCCESS",
        promptTokens: 123,
        candidateTokens: 45,
        totalTokens: 168,
        thoughtsTokens: null,
        cachedTokens: null,
    }]);
});


test("returns tool results using Gemini's output envelope and matching function-call id", async () => {
    let calls = 0;
    const toolResult = { clients: [{ id: 29, nom: "Dupont Louis" }] };
    const clientOverride = fakeClient(async (payload) => {
        calls += 1;
        if (calls === 1) {
            return {
                functionCalls: [{ name: "search_clients", args: { query: "Dupont" }, id: "call-test-29" }],
                candidates: [{
                    content: {
                        role: "model",
                        parts: [{
                            functionCall: { name: "search_clients", args: { query: "Dupont" }, id: "call-test-29" },
                            thoughtSignature: "preserve-this-gemini-signature",
                        }],
                    },
                }],
            };
        }
        const replayedCallPart = payload.contents.at(-2)?.parts?.[0];
        assert.deepEqual(replayedCallPart, {
            functionCall: { name: "search_clients", args: { query: "Dupont" }, id: "call-test-29" },
            thoughtSignature: "preserve-this-gemini-signature",
        });
        const responsePart = payload.contents.at(-1)?.parts?.[0]?.functionResponse;
        assert.deepEqual(responsePart, {
            name: "search_clients",
            id: "call-test-29",
            response: { output: toolResult },
        });
        return { text: "J'ai trouvé le client Dupont Louis." };
    });
    let runnerCalls = 0;
    const result = await generateAiReply({
        message: "Recherche Dupont",
        user,
        clientOverride,
        toolRunner: async (name, args, context) => {
            runnerCalls += 1;
            assert.equal(name, "search_clients");
            assert.deepEqual(args, { query: "Dupont" });
            assert.equal(context.toolCallId, "call-test-29");
            return toolResult;
        },
    });
    assert.equal(calls, 2);
    assert.equal(runnerCalls, 1);
    assert.equal(result.reply, "J'ai trouvé le client Dupont Louis.");
});


test("records a confirmed client creation as completed context without copying private contact fields", () => {
    const message = buildConfirmedActionMessage(
        "create_client",
        { args: { nom: "Dupont Louis", email: "private@example.test" } },
        { http_status: 201, result: { id: "29", nom: "Dupont Louis", email: "private@example.test" } },
    );
    assert.match(message, /Client « Dupont Louis » : créé avec succès \(ID 29\)/);
    assert.match(message, /Cette action a déjà été exécutée/);
    assert.doesNotMatch(message, /private@example\.test/);
});
