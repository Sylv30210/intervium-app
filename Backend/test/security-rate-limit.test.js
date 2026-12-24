import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

process.env.DB_HOST ||= "localhost";
process.env.DB_USER ||= "test";
process.env.DB_PASSWORD ||= "test";
process.env.DB_NAME ||= "test";

const previousApiRateLimitMax = process.env.API_RATE_LIMIT_MAX;
delete process.env.API_RATE_LIMIT_MAX;
const { apiRateLimit, createInMemoryRateLimiter, createPersistentRateLimiter } = await import("../middleware/security.js?default-rate-limit-test");
if (previousApiRateLimitMax !== undefined) process.env.API_RATE_LIMIT_MAX = previousApiRateLimitMax;
const { default: pool } = await import("../config/database.js");
const jwt = (await import("jsonwebtoken")).default;
process.env.JWT_SECRET ||= "test-jwt-secret-long-enough-for-tests";

function response() {
    return {
        headers: {},
        set(name, value) { this.headers[name] = value; return this; },
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; },
    };
}

test("le rate limiter laisse passer les requêtes sous le seuil", async (t) => {
    const originalQuery = pool.query;
    const originalRandom = Math.random;
    pool.query = async () => ({ rows: [{ request_count: 1, reset_at: new Date(Date.now() + 60_000) }] });
    Math.random = () => 1;
    t.after(() => { pool.query = originalQuery; Math.random = originalRandom; });

    const res = response();
    let nextCalls = 0;
    await apiRateLimit({ ip: "192.0.2.1", socket: {}, headers: {} }, res, () => { nextCalls += 1; });

    assert.equal(nextCalls, 1);
    assert.equal(res.headers["RateLimit-Limit"], "6000");
});

test("le rate limiter refuse les requêtes au-delà du seuil", async (t) => {
    const originalQuery = pool.query;
    const originalRandom = Math.random;
    pool.query = async () => ({ rows: [{ request_count: 6001, reset_at: new Date(Date.now() + 60_000) }] });
    Math.random = () => 1;
    t.after(() => { pool.query = originalQuery; Math.random = originalRandom; });

    const res = response();
    let nextCalls = 0;
    await apiRateLimit({ ip: "192.0.2.2", socket: {}, headers: {} }, res, () => { nextCalls += 1; });

    assert.equal(nextCalls, 0);
    assert.equal(res.statusCode, 429);
    assert.ok(res.headers["Retry-After"]);
});

test("les limiteurs spécialisés suivent l’utilisateur authentifié et gardent le fallback IP anonyme", async (t) => {
    const originalQuery = pool.query;
    const originalRandom = Math.random;
    const keys = [];
    pool.query = async (_sql, values) => {
        keys.push(values[0]);
        return { rows: [{ request_count: 1, reset_at: new Date(Date.now() + 60_000) }] };
    };
    Math.random = () => 1;
    t.after(() => { pool.query = originalQuery; Math.random = originalRandom; });

    const limiter = createPersistentRateLimiter({ name: "auth", windowMs: 60_000, max: 12, message: "Trop de requêtes." });
    const session = (id) => jwt.sign(
        { id, entreprise_id: 7, nom: `Utilisateur ${id}`, role: "TECHNICIEN" },
        process.env.JWT_SECRET,
        { algorithm: "HS256" }
    );
    const invoke = (ip, token) => limiter(
        { ip, socket: {}, headers: token ? { cookie: `intervium_sid=${token}` } : {} },
        response(),
        () => {}
    );

    await invoke("192.0.2.4", session(1));
    await invoke("192.0.2.4", session(2));
    await invoke("192.0.2.5", session(1));
    await invoke("192.0.2.6", null);

    assert.notEqual(keys[0], keys[1]);
    assert.equal(keys[0], keys[2]);
    const anonymousDigest = createHash("sha256").update("192.0.2.6").digest("hex");
    assert.equal(keys[3], `auth:${anonymousDigest}`);
});

test("le rate limiter échoue de manière fermée si le stockage est indisponible", async (t) => {
    const originalQuery = pool.query;
    const originalError = console.error;
    pool.query = async () => { throw new Error("database unavailable"); };
    console.error = () => {};
    t.after(() => { pool.query = originalQuery; console.error = originalError; });

    const res = response();
    let nextCalls = 0;
    await apiRateLimit({ ip: "192.0.2.3", socket: {}, headers: {} }, res, () => { nextCalls += 1; });

    assert.equal(nextCalls, 0);
    assert.equal(res.statusCode, 503);
});

test("le quota API distingue les utilisateurs qui partagent une IP et suit un utilisateur entre deux IP", async (t) => {
    const originalQuery = pool.query;
    const originalRandom = Math.random;
    const keys = [];
    pool.query = async (_query, values) => {
        keys.push(values[0]);
        return { rows: [{ request_count: 1, reset_at: new Date(Date.now() + 60_000) }] };
    };
    Math.random = () => 1;
    t.after(() => { pool.query = originalQuery; Math.random = originalRandom; });

    const session = (id) => jwt.sign(
        { id, entreprise_id: 7, nom: `Utilisateur ${id}`, role: "TECHNICIEN" },
        process.env.JWT_SECRET,
        { algorithm: "HS256" }
    );
    const request = (ip, token) => ({
        ip,
        socket: {},
        headers: { cookie: `intervium_sid=${token}` },
    });
    const invoke = async (req) => apiRateLimit(req, response(), () => {});

    await invoke(request("192.0.2.10", session(1)));
    await invoke(request("192.0.2.10", session(2)));
    await invoke(request("192.0.2.11", session(1)));

    assert.notEqual(keys[0], keys[1]);
    assert.equal(keys[0], keys[2]);
});

test("deux instances du limiteur partagent atomiquement le quota du stockage commun", async (t) => {
    const originalQuery = pool.query;
    const originalRandom = Math.random;
    const counts = new Map();
    let queries = 0;
    pool.query = async (sql, values) => {
        assert.match(sql, /ON CONFLICT \(limiter_key\) DO UPDATE/);
        queries += 1;
        const key = values[0];
        const requestCount = (counts.get(key) || 0) + 1;
        counts.set(key, requestCount);
        return { rows: [{ request_count: requestCount, reset_at: new Date(Date.now() + 60_000) }] };
    };
    Math.random = () => 1;
    t.after(() => { pool.query = originalQuery; Math.random = originalRandom; });

    const options = { name: "multi-instance-test", windowMs: 60_000, max: 12, message: "Trop de requêtes." };
    const instanceA = createPersistentRateLimiter(options);
    const instanceB = createPersistentRateLimiter(options);
    let passed = 0;
    let limited = 0;
    const requests = Array.from({ length: 30 }, (_, index) => {
        const limiter = index % 2 ? instanceA : instanceB;
        const res = response();
        return limiter({ ip: "192.0.2.20", socket: {}, headers: {} }, res, () => { passed += 1; })
            .then(() => { if (res.statusCode === 429) limited += 1; });
    });
    await Promise.all(requests);

    assert.equal(queries, 30);
    assert.equal(counts.size, 1);
    assert.equal([...counts.values()][0], 30);
    assert.equal(passed, 12);
    assert.equal(limited, 18);
});

test("la protection mémoire des fichiers statiques ne dépend pas de PostgreSQL", () => {
    const staticRateLimit = createInMemoryRateLimiter({ windowMs: 60_000, max: 1, message: "Trop de requêtes." });
    const res = response();
    let nextCalls = 0;
    const req = { ip: "192.0.2.30", socket: {} };

    staticRateLimit(req, res, () => { nextCalls += 1; });
    staticRateLimit(req, res, () => { nextCalls += 1; });

    assert.equal(nextCalls, 1);
    assert.equal(res.statusCode, 429);
});

test("les routes / et /sw.js sont limitées avant les fichiers statiques sans consulter PostgreSQL", async (t) => {
    const originalQuery = pool.query;
    pool.query = async () => { throw new Error("database unavailable"); };
    t.after(() => { pool.query = originalQuery; });

    const [{ app }, { default: request }] = await Promise.all([
        import("../server.js"),
        import("supertest"),
    ]);

    const home = await request(app).get("/").expect(200);
    const serviceWorker = await request(app).get("/sw.js").expect(200);

    assert.equal(home.headers["ratelimit-limit"], "6000");
    assert.equal(serviceWorker.headers["ratelimit-limit"], "6000");
});
