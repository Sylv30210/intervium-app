import assert from "node:assert/strict";
import test from "node:test";

process.env.DATABASE_URL = "";
process.env.DB_HOST = "127.0.0.1";
process.env.DB_PORT = "1";
process.env.DB_USER = "test";
process.env.DB_PASSWORD = "test";
process.env.DB_NAME = "test";
const { sendEmail } = await import("../services/email-sender.js");

test("refuse tout envoi réel lorsque EMAIL_SENDING_ENABLED est désactivé", async () => {
    const previous = process.env.EMAIL_SENDING_ENABLED;
    process.env.EMAIL_SENDING_ENABLED = "false";

    try {
        await assert.rejects(
            sendEmail({
                user: { id: 1, entreprise_id: 1 },
                to: ["recipient@example.test"],
                subject: "Rapport de test",
                text: "Ce message ne doit pas être envoyé.",
            }),
            { message: "EMAIL_SENDING_DISABLED" }
        );
    } finally {
        if (previous === undefined) delete process.env.EMAIL_SENDING_ENABLED;
        else process.env.EMAIL_SENDING_ENABLED = previous;
    }
});


test("refuse toujours l’envoi en staging même si le drapeau est absent ou activé", async () => {
    const previous = { appEnv: process.env.APP_ENV, enabled: process.env.EMAIL_SENDING_ENABLED };
    process.env.APP_ENV = "staging";
    process.env.EMAIL_SENDING_ENABLED = "true";
    try {
        await assert.rejects(sendEmail({}), { message: "EMAIL_SENDING_DISABLED" });
        delete process.env.EMAIL_SENDING_ENABLED;
        await assert.rejects(sendEmail({}), { message: "EMAIL_SENDING_DISABLED" });
    } finally {
        if (previous.appEnv === undefined) delete process.env.APP_ENV; else process.env.APP_ENV = previous.appEnv;
        if (previous.enabled === undefined) delete process.env.EMAIL_SENDING_ENABLED; else process.env.EMAIL_SENDING_ENABLED = previous.enabled;
    }
});
