import "dotenv/config";
import { v2 as cloudinary } from "cloudinary";
import pool from "../config/database.js";

const PREFIX = "intervium/";
const APPLY = process.argv.includes("--apply");
const TABLE_COLUMNS = {
    photos: "url",
    interventions: "signature_url",
    utilisateurs: "signature_url",
    entreprises: "logo_url",
};

function parseCloudinaryUrl(value) {
    try {
        const url = new URL(value);
        if (url.hostname !== "res.cloudinary.com") return null;
        const match = url.pathname.match(/^\/([^/]+)\/image\/(upload|private|authenticated)\/(?:s--[^/]+--\/)?(?:v\d+\/)?(.+)$/);
        if (!match) return null;
        const cloudName = match[1];
        const assetPath = decodeURIComponent(match[3]);
        const dot = assetPath.lastIndexOf(".");
        if (dot <= 0) return null;
        return {
            cloudName,
            type: match[2],
            publicId: assetPath.slice(0, dot),
            format: assetPath.slice(dot + 1).toLowerCase(),
        };
    } catch {
        return null;
    }
}

function collectCloudinaryStrings(value, output = []) {
    if (typeof value === "string") {
        if (value.startsWith("https://res.cloudinary.com/")) output.push(value);
        return output;
    }
    if (Array.isArray(value)) {
        for (const item of value) collectCloudinaryStrings(item, output);
        return output;
    }
    if (value && typeof value === "object") {
        for (const item of Object.values(value)) collectCloudinaryStrings(item, output);
    }
    return output;
}

function replaceCloudinaryStrings(value, resolveUrl) {
    if (typeof value === "string") {
        return value.startsWith("https://res.cloudinary.com/") ? resolveUrl(value) : value;
    }
    if (Array.isArray(value)) return value.map((item) => replaceCloudinaryStrings(item, resolveUrl));
    if (value && typeof value === "object") {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, replaceCloudinaryStrings(item, resolveUrl)]));
    }
    return value;
}

async function listAssets(type) {
    const resources = [];
    let nextCursor;
    do {
        const page = await cloudinary.api.resources({
            resource_type: "image",
            type,
            prefix: PREFIX,
            max_results: 500,
            ...(nextCursor ? { next_cursor: nextCursor } : {}),
        });
        resources.push(...(page.resources || []).map((asset) => ({ ...asset, type })));
        nextCursor = page.next_cursor;
    } while (nextCursor);
    return resources;
}

async function main() {
    if (!process.env.CLOUDINARY_URL || !process.env.DATABASE_URL) {
        throw new Error("CLOUDINARY_URL et DATABASE_URL doivent être configurés.");
    }
    cloudinary.config({ secure: true });
    const cloudName = cloudinary.config().cloud_name;
    if (!cloudName) throw new Error("Nom de compte Cloudinary introuvable.");

    const referencesResult = await pool.query(
        `SELECT 'photos' AS table_name, url AS stored_url FROM photos WHERE url LIKE 'https://res.cloudinary.com/%'
         UNION ALL
         SELECT 'interventions', signature_url FROM interventions WHERE signature_url LIKE 'https://res.cloudinary.com/%'
         UNION ALL
         SELECT 'utilisateurs', signature_url FROM utilisateurs WHERE signature_url LIKE 'https://res.cloudinary.com/%'
         UNION ALL
         SELECT 'entreprises', logo_url FROM entreprises WHERE logo_url LIKE 'https://res.cloudinary.com/%'`
    );
    const references = referencesResult.rows.map((row) => {
        const parsed = parseCloudinaryUrl(row.stored_url);
        if (!parsed || parsed.cloudName !== cloudName) {
            throw new Error("Une URL Cloudinary enregistrée ne correspond pas au compte configuré. Migration annulée.");
        }
        return { ...row, parsed };
    });
    const reportRowsResult = await pool.query(
        "SELECT id, donnees_rapport FROM interventions WHERE donnees_rapport::text LIKE '%https://res.cloudinary.com/%'"
    );
    const reportRows = reportRowsResult.rows;
    const reportReferences = reportRows.flatMap((row) => collectCloudinaryStrings(row.donnees_rapport).map((stored_url) => {
        const parsed = parseCloudinaryUrl(stored_url);
        if (!parsed || parsed.cloudName !== cloudName) {
            throw new Error(`Une URL Cloudinary dans le rapport ${row.id} ne correspond pas au compte configuré. Migration annulée.`);
        }
        return { table_name: "interventions_json", row_id: row.id, stored_url, parsed };
    }));
    references.push(...reportReferences);

    const [uploads, privateAssets, authenticatedAssets] = await Promise.all([
        listAssets("upload"),
        listAssets("private"),
        listAssets("authenticated"),
    ]);
    const uploadById = new Map(uploads.map((asset) => [asset.public_id, asset]));
    const privateById = new Map(privateAssets.map((asset) => [asset.public_id, asset]));
    const authenticatedById = new Map(authenticatedAssets.map((asset) => [asset.public_id, asset]));

    const targetForReference = (parsed) => {
        if (parsed.type === "authenticated" && authenticatedById.has(parsed.publicId)) {
            return parsed.publicId;
        }
        if (authenticatedById.has(parsed.publicId)) return parsed.publicId;
        const migratedId = `${parsed.publicId}__authenticated`;
        if (authenticatedById.has(migratedId)) return migratedId;
        if (uploadById.has(parsed.publicId) || privateById.has(parsed.publicId)) return migratedId;
        return null;
    };

    const plans = [];
    for (const asset of [...uploads, ...privateAssets]) {
        const targetId = `${asset.public_id}__authenticated`;
        if (authenticatedById.has(targetId)) {
            throw new Error(`Une copie publique et une copie authentifiée coexistent pour ${asset.public_id}. Migration annulée pour éviter de laisser un doublon public.`);
        }
        if (uploadById.has(targetId) || privateById.has(targetId)) {
            throw new Error(`Collision de public_id pendant la migration : ${targetId}`);
        }
        plans.push({ source: asset, targetId, alreadyMigrated: false });
    }

    const unresolved = references.filter((row) => !targetForReference(row.parsed));
    if (unresolved.length) {
        throw new Error(`${unresolved.length} référence(s) en base ne correspondent à aucun média Cloudinary connu. Migration annulée.`);
    }

    console.log(`Compte Cloudinary : ${cloudName}`);
    console.log(`Médias à migrer : ${plans.filter((plan) => !plan.alreadyMigrated).length}`);
    console.log(`Références en base à mettre à jour : ${references.length} (dont ${reportReferences.length} dans les modèles JSON des rapports)`);
    console.log(`Médias déjà authentifiés : ${authenticatedAssets.length}`);
    if (!APPLY) {
        console.log("Simulation uniquement. Relancer avec --apply pour appliquer la migration.");
        return;
    }

    const migratedUrls = new Map();
    for (const plan of plans) {
        const asset = await cloudinary.uploader.rename(
            plan.source.public_id,
            plan.targetId,
            {
                resource_type: "image",
                type: plan.source.type,
                to_type: "authenticated",
                invalidate: true,
            }
        );
        migratedUrls.set(plan.targetId, cloudinary.url(plan.targetId, {
            secure: true,
            resource_type: "image",
            type: "authenticated",
            format: asset.format,
            ...(asset.version ? { version: asset.version } : {}),
        }));
    }

    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        const resolveAuthenticatedUrl = (storedUrl) => {
            const parsed = parseCloudinaryUrl(storedUrl);
            const targetId = targetForReference(parsed);
            return migratedUrls.get(targetId)
                || authenticatedById.get(targetId)?.secure_url
                || cloudinary.url(targetId, {
                    secure: true,
                    resource_type: "image",
                    type: "authenticated",
                    format: parsed.format,
                });
        };
        for (const row of references) {
            if (row.table_name === "interventions_json") continue;
            const newUrl = resolveAuthenticatedUrl(row.stored_url);
            const column = TABLE_COLUMNS[row.table_name];
            await client.query(
                `UPDATE ${row.table_name} SET ${column} = $1 WHERE ${column} = $2`,
                [newUrl, row.stored_url]
            );
        }
        for (const row of reportRows) {
            const rewritten = replaceCloudinaryStrings(row.donnees_rapport, resolveAuthenticatedUrl);
            if (JSON.stringify(rewritten) !== JSON.stringify(row.donnees_rapport)) {
                await client.query(
                    "UPDATE interventions SET donnees_rapport = $1::jsonb WHERE id = $2",
                    [JSON.stringify(rewritten), row.id]
                );
            }
        }
        await client.query("COMMIT");
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally {
        client.release();
    }

    console.log("Migration Cloudinary terminée. Les médias sont désormais authentifiés et les références SQL ont été mises à jour.");
}

main()
    .catch((error) => {
        console.error("Échec de la migration Cloudinary :", error.message);
        process.exitCode = 1;
    })
    .finally(async () => {
        await pool.end();
    });
