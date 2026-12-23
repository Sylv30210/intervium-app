import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import request from "supertest";

import { verifyRequestOrigin } from "../middleware/security.js";

function app() {
    const server = express();
    server.use(verifyRequestOrigin);
    server.post("/mutate", (_req, res) => res.status(204).end());
    server.get("/read", (_req, res) => res.status(204).end());
    return server;
}

test("les requêtes de modification sans preuve d'origine sont refusées", async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    const previousOrigins = process.env.FRONTEND_ORIGIN;
    process.env.NODE_ENV = "production";
    process.env.FRONTEND_ORIGIN = "https://app.example.test";
    try {
        await request(app()).post("/mutate").expect(403);
        await request(app()).post("/mutate")
            .set("Origin", "https://evil.example")
            .set("Sec-Fetch-Site", "cross-site")
            .expect(403);
        await request(app()).post("/mutate")
            .set("Origin", "https://app.example.test")
            .set("Sec-Fetch-Site", "same-origin")
            .expect(204);
        await request(app()).get("/read").expect(204);
    } finally {
        if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = previousNodeEnv;
        if (previousOrigins === undefined) delete process.env.FRONTEND_ORIGIN;
        else process.env.FRONTEND_ORIGIN = previousOrigins;
    }
});
