import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import request from "supertest";
import jwt from "jsonwebtoken";

process.env.DB_HOST ||= "localhost";
process.env.DB_USER ||= "test";
process.env.DB_PASSWORD ||= "test";
process.env.DB_NAME ||= "test";
process.env.JWT_SECRET ||= "test-jwt-secret-long-enough-for-tests";

const { default: authRouter } = await import("../routes/auth.js");
const { default: pool } = await import("../config/database.js");

function application() {
    const app = express();
    app.use(express.json());
    app.use("/api/auth", authRouter);
    return app;
}

function sessionCookie() {
    const token = jwt.sign(
        { id: 8, entreprise_id: 4, nom: "Admin", role: "ADMIN", session_id: "00000000-0000-4000-8000-000000000008" },
        process.env.JWT_SECRET,
        { algorithm: "HS256" }
    );
    return `intervium_sid=${token}`;
}


test("les anciennes sessions sans identifiant serveur sont refusées", async (t) => {
    const originalQuery = pool.query;
    pool.query = async (sql) => {
        if (sql.includes("INSERT INTO rate_limits")) {
            return { rows: [{ request_count: 1, reset_at: new Date(Date.now() + 60_000) }] };
        }
        throw new Error(`Requête inattendue dans le test: ${sql}`);
    };
    t.after(() => { pool.query = originalQuery; });
    const token = jwt.sign(
        { id: 8, entreprise_id: 4, nom: "Admin", role: "ADMIN" },
        process.env.JWT_SECRET,
        { algorithm: "HS256" }
    );
    const response = await request(application())
        .get("/api/auth/me")
        .set("Cookie", `intervium_sid=${token}`);
    assert.equal(response.status, 401);
});

test("la modification de compte accepte une adresse de 254 caractères", async (t) => {
    const originalQuery = pool.query;
    const originalRandom = Math.random;
    let updatedEmail;
    pool.query = async (sql, values) => {
        if (sql.includes("FROM user_sessions")) return { rowCount: 1, rows: [{ id: "00000000-0000-4000-8000-000000000008" }] };
        if (sql.includes("INSERT INTO rate_limits")) {
            return { rows: [{ request_count: 1, reset_at: new Date(Date.now() + 60_000) }] };
        }
        if (sql.includes("FROM utilisateurs") && sql.includes("conditions_version")) {
            return { rows: [{ id: 8, entreprise_id: 4, role: "ADMIN", nom: "Admin", conditions_version: "2026-07-17", totp_active: true, totp_secret_chiffre: "encrypted-test-secret" }] };
        }
        if (sql.startsWith("UPDATE utilisateurs SET email=")) {
            updatedEmail = values[0];
            return { rowCount: 1, rows: [{ id: 9, nom: "Technicien" }] };
        }
        if (sql.includes("UPDATE user_sessions")) return { rowCount: 0, rows: [] };
        if (sql.includes("INSERT INTO activites")) return { rowCount: 1, rows: [] };
        throw new Error(`Requête inattendue dans le test: ${sql}`);
    };
    Math.random = () => 1;
    t.after(() => { pool.query = originalQuery; Math.random = originalRandom; });

    const email = `${"a".repeat(64)}@${["b".repeat(61), "c".repeat(61), "d".repeat(61), "com"].join(".")}`;
    assert.equal(email.length, 254);
    const response = await request(application())
        .patch("/api/auth/users/9/email")
        .set("Cookie", sessionCookie())
        .send({ email });

    assert.equal(response.status, 200);
    assert.equal(updatedEmail, email);
});

test("la modification de compte rejette une adresse de 255 caractères avant sa mise à jour", async (t) => {
    const originalQuery = pool.query;
    const originalRandom = Math.random;
    let updateCalled = false;
    pool.query = async (sql) => {
        if (sql.includes("INSERT INTO rate_limits")) {
            return { rows: [{ request_count: 1, reset_at: new Date(Date.now() + 60_000) }] };
        }
        if (sql.includes("FROM utilisateurs") && sql.includes("conditions_version")) {
            return { rows: [{ id: 8, entreprise_id: 4, role: "ADMIN", nom: "Admin", conditions_version: "2026-07-17", totp_active: true, totp_secret_chiffre: "encrypted-test-secret" }] };
        }
        if (sql.includes("FROM user_sessions")) return { rowCount: 1, rows: [{ id: "00000000-0000-4000-8000-000000000008" }] };
        if (sql.includes("UPDATE user_sessions")) return { rowCount: 0, rows: [] };
        if (sql.startsWith("UPDATE utilisateurs SET email=")) updateCalled = true;
        throw new Error(`Requête inattendue dans le test: ${sql}`);
    };
    Math.random = () => 1;
    t.after(() => { pool.query = originalQuery; Math.random = originalRandom; });

    const email = `${"a".repeat(64)}@${["b".repeat(62), "c".repeat(61), "d".repeat(61), "com"].join(".")}`;
    assert.equal(email.length, 255);
    const response = await request(application())
        .patch("/api/auth/users/9/email")
        .set("Cookie", sessionCookie())
        .send({ email });

    assert.equal(response.status, 400);
    assert.equal(updateCalled, false);
});
