import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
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


test("AI internal API ignores a caller-controlled base URL outside test mode", async () => {
    const server = createServer((req, res) => {
        assert.equal(req.url, "/api/clients");
        assert.match(req.headers.cookie || "", /^intervium_sid=/);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const previous = {
        nodeEnv: process.env.NODE_ENV,
        port: process.env.PORT,
        jwtSecret: process.env.JWT_SECRET,
    };
    process.env.NODE_ENV = "production";
    process.env.PORT = String(server.address().port);
    process.env.JWT_SECRET = "test-jwt-secret-that-is-long-enough-for-internal-api";
    try {
        const result = await callInterviumApi({
            user: {
                id: 1, entreprise_id: 1, role: "ADMIN", session_version: 0,
                session_id: "00000000-0000-0000-0000-000000000001",
            },
            baseUrl: "http://attacker.example:8080",
            method: "GET",
            path: "/api/clients",
        });
        assert.equal(result.status, 200);
        assert.equal(result.data.ok, true);
    } finally {
        if (previous.nodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous.nodeEnv;
        if (previous.port === undefined) delete process.env.PORT; else process.env.PORT = previous.port;
        if (previous.jwtSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = previous.jwtSecret;
        await new Promise((resolve) => server.close(resolve));
    }
});
