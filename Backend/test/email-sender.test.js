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
