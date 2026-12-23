import test from "node:test";
import assert from "node:assert/strict";
import { callInterviumApi } from "../services/ai-internal-api.js";

test("AI internal API refuses routes outside the API namespace", async () => {
    await assert.rejects(
        callInterviumApi({ user: {}, baseUrl: "http://localhost", method: "GET", path: "/admin" }),
        /AI_INTERNAL_ROUTE_NOT_ALLOWED/
    );
});

test("AI internal API refuses unsupported HTTP methods", async () => {
    await assert.rejects(
        callInterviumApi({ user: {}, baseUrl: "http://localhost", method: "PATCH", path: "/api/clients" }),
        /AI_INTERNAL_ROUTE_NOT_ALLOWED/
    );
});

test("AI internal API never writes through a support impersonation session", async () => {
    await assert.rejects(
        callInterviumApi({
            user: { impersonated_company_id: 42, session_id: "00000000-0000-0000-0000-000000000001" },
            baseUrl: "http://localhost",
            method: "DELETE",
            path: "/api/clients/1",
        }),
        /AI_SUPPORT_SESSION_READ_ONLY/
    );
});

test("AI internal API requires the current authenticated session", async () => {
    const previous = process.env.JWT_SECRET;
    delete process.env.JWT_SECRET;
    try {
        await assert.rejects(
            callInterviumApi({ user: { id: 1 }, baseUrl: "http://localhost", method: "GET", path: "/api/clients" }),
            /AI_INTERNAL_SESSION_UNAVAILABLE/
        );
    } finally {
        if (previous !== undefined) process.env.JWT_SECRET = previous;
    }
});
