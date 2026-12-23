import express from "express";
import { apiRateLimit } from "../middleware/security.js";
import pool from "../config/database.js";
import { requireRole, verifyToken } from "../middleware/auth.js";
import { logActivity } from "../services/activity.js";
import { paginatedResponse, paginationFromRequest } from "../utils/pagination.js";

const router = express.Router();
router.use(apiRateLimit);
router.use(verifyToken);

function positiveId(value) {
    const id = Number(value);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function nullableText(value) {
    if (value === null) return null;
    return typeof value === "string" ? value.trim() || null : undefined;
}

function installationYear(value) {
    if (value === null || value === "" || value === undefined) return null;
    const year = Number(value);
    return Number.isSafeInteger(year) && year >= 1900 && year <= 2200 ? year : undefined;
}

async function technicianHasPermission(user, permissionKey) {
    if (user.role !== "TECHNICIEN") return true;
    const result = await pool.query(
        "SELECT permissions FROM utilisateurs WHERE id = $1 AND entreprise_id = $2",
        [user.id, user.entreprise_id]
    );
    return result.rows[0]?.permissions?.[permissionKey] === true;
}

async function clientBelongsToTenant(clientId, entrepriseId) {
    const result = await pool.query(
        "SELECT 1 FROM clients WHERE id = $1 AND entreprise_id = $2",
        [clientId, entrepriseId]
    );
    return result.rowCount === 1;
}

router.get("/", async (req, res) => {
    const pagination = paginationFromRequest(req);
    const values = [req.user.entreprise_id];
    let accessFilter = "";
    if (req.user.role === "CLIENT") {
        values.push(req.user.id);
        accessFilter = `AND c.utilisateur_id = ${values.length}`;
    }

    try {
        if (pagination?.q) {
            values.push(`%${pagination.q}%`);
            accessFilter += ` AND (c.nom ILIKE $${values.length} OR e.type ILIKE $${values.length} OR e.marque ILIKE $${values.length} OR e.modele ILIKE $${values.length} OR e.numero_serie ILIKE $${values.length})`;
        }
        const sortFields = { client: "c.nom", type: "e.type", marque: "COALESCE(e.marque, e.modele, '')", serie: "e.numero_serie" };
        const sortField = sortFields[pagination?.sort] || sortFields.client;
        const sortDirection = pagination?.direction === "desc" ? "DESC" : "ASC";
        const countValues = [...values];
        const countResult = pagination ? await pool.query(`SELECT COUNT(*)::INTEGER AS total FROM equipements e JOIN clients c ON c.id=e.client_id AND c.entreprise_id=e.entreprise_id WHERE e.entreprise_id=$1 ${accessFilter}`, countValues) : null;
        let paginationSql = "";
        if (pagination) {
            values.push(pagination.limit, pagination.offset);
            paginationSql = ` LIMIT $${values.length - 1} OFFSET $${values.length}`;
        }
        const result = await pool.query(
            `SELECT e.id, e.entreprise_id, e.client_id, e.type, e.marque, e.modele,
                    e.numero_serie, e.date_installation, e.annee_installation, e.created_at, e.updated_at,
                    c.nom AS client_nom
             FROM equipements e
             JOIN clients c
               ON c.id = e.client_id AND c.entreprise_id = e.entreprise_id
             WHERE e.entreprise_id = $1 ${accessFilter}
             ORDER BY ${sortField} ${sortDirection} NULLS LAST, e.id ASC ${paginationSql}`,
            values
        );
        return res.json(pagination ? paginatedResponse(result.rows, countResult.rows[0].total, pagination) : result.rows);
    } catch (error) {
        console.error("Échec de la liste des matériels", error);
        return res.status(500).json({ error: "Impossible de charger les matériels." });
    }
});

async function accessibleEquipment(id, entrepriseId, user) {
    const values = [id, entrepriseId];
    let accessFilter = "";
    if (user.role === "CLIENT") {
        values.push(user.id);
        accessFilter = "AND c.utilisateur_id = $3";
    } else if (user.role === "TECHNICIEN" && !(await technicianCanViewAll(user, "view_all_equipment"))) {
        values.push(user.id);
        accessFilter = "AND EXISTS (SELECT 1 FROM interventions i WHERE i.equipement_id = e.id AND i.client_id = e.client_id AND i.entreprise_id = e.entreprise_id AND i.technicien_id = $3)";
    }
    const result = await pool.query(
        `SELECT e.*, c.nom AS client_nom,
                c.utilisateur_id AS client_utilisateur_id
         FROM equipements e
         JOIN clients c
           ON c.id = e.client_id AND c.entreprise_id = e.entreprise_id
         WHERE e.id = $1 AND e.entreprise_id = $2 ${accessFilter}`,
        values
    );
    return result.rows[0] || null;
}

router.get("/:id", async (req, res) => {
    const id = positiveId(req.params.id);
    if (!id) return res.status(400).json({ error: "Identifiant matériel invalide." });
    try {
        const equipment = await accessibleEquipment(id, req.user.entreprise_id, req.user);
        if (!equipment) return res.status(404).json({ error: "Matériel introuvable." });
        return res.json(equipment);
    } catch (error) {
        console.error("Échec du détail du matériel", error);
        return res.status(500).json({ error: "Impossible de charger le matériel." });
    }
});

router.get("/:id/interventions", async (req, res) => {
    const id = positiveId(req.params.id);
    if (!id) return res.status(400).json({ error: "Identifiant matériel invalide." });
    try {
        const equipment = await accessibleEquipment(id, req.user.entreprise_id, req.user);
        if (!equipment) return res.status(404).json({ error: "Matériel introuvable." });

        const values = [id, req.user.entreprise_id, equipment.client_id];
        let roleFilter = "";
        if (req.user.role === "TECHNICIEN") {
            values.push(req.user.id);
            roleFilter = "AND i.technicien_id = $4";
        }
        const result = await pool.query(
            `SELECT i.id, i.numero_rapport, i.titre, i.description, i.adresse_chantier,
                    i.statut, i.date_intervention, i.heure, i.created_at,
                    c.nom AS client_nom,
                    u.nom AS technicien_nom,
                    e.type AS equipement_type, e.marque AS equipement_marque,
                    e.modele AS equipement_modele, e.numero_serie AS equipement_numero_serie
             FROM interventions i
             JOIN clients c
               ON c.id = i.client_id AND c.entreprise_id = i.entreprise_id
             JOIN equipements e
               ON e.id = i.equipement_id
              AND e.client_id = i.client_id
              AND e.entreprise_id = i.entreprise_id
             LEFT JOIN utilisateurs u
               ON u.id = i.technicien_id AND u.entreprise_id = i.entreprise_id
             WHERE i.equipement_id = $1
               AND i.entreprise_id = $2
               AND i.client_id = $3
               ${roleFilter}
             ORDER BY i.date_intervention DESC NULLS LAST,
                      NULLIF(regexp_replace(COALESCE(i.numero_rapport, ''), '[^0-9]', '', 'g'), '')::bigint DESC NULLS LAST,
                      i.id DESC`,
            values
        );
        return res.json({ equipment, interventions: result.rows });
    } catch (error) {
        console.error("Échec de l’historique du matériel", error);
        return res.status(500).json({ error: "Impossible de charger les interventions du matériel." });
    }
});

router.get("/:id/last-address", requireRole(["ADMIN", "TECHNICIEN"]), async (req, res) => {
    const id = positiveId(req.params.id);
    const clientId = positiveId(req.query.client_id);
    if (!id || !clientId) {
        return res.status(400).json({ error: "Matériel ou client invalide." });
    }
    try {
        const result = await pool.query(
            `SELECT i.adresse_chantier
             FROM interventions i
             JOIN equipements e
               ON e.id = i.equipement_id
              AND e.client_id = i.client_id
              AND e.entreprise_id = i.entreprise_id
             WHERE i.entreprise_id = $1
               AND i.equipement_id = $2
               AND i.client_id = $3
               AND i.adresse_chantier IS NOT NULL
               AND btrim(i.adresse_chantier) <> ''
               AND ($4 = 'ADMIN' OR i.technicien_id = $5)
             ORDER BY i.date_intervention DESC NULLS LAST,
                      NULLIF(regexp_replace(COALESCE(i.numero_rapport, ''), '[^0-9]', '', 'g'), '')::bigint DESC NULLS LAST,
                      i.id DESC
             LIMIT 1`,
            [req.user.entreprise_id, id, clientId, req.user.role, req.user.id]
        );
        return res.json({ adresse_chantier: result.rows[0]?.adresse_chantier || null });
    } catch (error) {
        console.error("Échec de la récupération de l’adresse du chantier", error);
        return res.status(500).json({ error: "Impossible de récupérer l’adresse du chantier." });
    }
});

router.post("/", requireRole(["ADMIN", "TECHNICIEN"]), async (req, res) => {
    const clientId = positiveId(req.body.client_id);
    if (!clientId) return res.status(400).json({ error: "client_id invalide." });
    const year = installationYear(req.body.annee_installation);
    if (year === undefined) return res.status(400).json({ error: "Année d’installation invalide." });

    try {
        if (!(await technicianHasPermission(req.user, "create_equipment"))) {
            return res.status(403).json({ error: "Vous n’avez pas l’autorisation de créer des machines." });
        }
        if (!(await clientBelongsToTenant(clientId, req.user.entreprise_id))) {
            return res.status(400).json({ error: "Client invalide pour cette entreprise." });
        }

        const result = await pool.query(
            `INSERT INTO equipements
                (entreprise_id, client_id, type, marque, modele, numero_serie, annee_installation)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             RETURNING *`,
            [
                req.user.entreprise_id,
                clientId,
                nullableText(req.body.type) ?? null,
                nullableText(req.body.marque) ?? null,
                nullableText(req.body.modele) ?? null,
                nullableText(req.body.numero_serie) ?? null,
                year,
            ]
        );
        await logActivity({ user: req.user, action: "CREATE", resourceType: "equipement", resourceId: result.rows[0].id, summary: `Matériel ${result.rows[0].type || result.rows[0].id} créé.` });
        return res.status(201).json(result.rows[0]);
    } catch (error) {
        if (error.code === "23514") return res.status(400).json({ error: "Année d’installation invalide." });
        if (error.code === "23505") return res.status(409).json({ error: "Numéro de série déjà utilisé." });
        console.error("Échec de la création de l'équipement", error);
        return res.status(500).json({ error: "Impossible de créer le matériel." });
    }
});

router.put("/:id", requireRole(["ADMIN", "TECHNICIEN"]), async (req, res) => {
    const id = positiveId(req.params.id);
    if (!id) return res.status(400).json({ error: "Identifiant matériel invalide." });

    const allowed = ["client_id", "type", "marque", "modele", "numero_serie", "annee_installation"];
    const supplied = allowed.filter((field) => Object.hasOwn(req.body, field));
    if (supplied.length === 0) return res.status(400).json({ error: "Aucun champ modifiable fourni." });

    const values = [];
    const assignments = [];
    for (const field of supplied) {
        let value;
        if (field === "client_id") {
            value = positiveId(req.body[field]);
            if (!value) return res.status(400).json({ error: "client_id invalide." });
        } else if (field === "annee_installation") {
            value = installationYear(req.body[field]);
            if (value === undefined) return res.status(400).json({ error: "Année d’installation invalide." });
        } else {
            value = nullableText(req.body[field]);
            if (value === undefined) return res.status(400).json({ error: `Champ ${field} invalide.` });
        }
        values.push(value);
        assignments.push(`${field} = $${values.length}`);
    }

    try {
        if (!(await technicianHasPermission(req.user, "edit_equipment"))) {
            return res.status(403).json({ error: "Vous n’avez pas l’autorisation de modifier des machines." });
        }
        if (supplied.includes("client_id")) {
            const clientId = values[supplied.indexOf("client_id")];
            if (!(await clientBelongsToTenant(clientId, req.user.entreprise_id))) {
                return res.status(400).json({ error: "Client invalide pour cette entreprise." });
            }
        }

        values.push(id, req.user.entreprise_id);
        const result = await pool.query(
            `UPDATE equipements
             SET ${assignments.join(", ")}, updated_at = NOW()
             WHERE id = $${values.length - 1} AND entreprise_id = $${values.length}
             RETURNING *`,
            values
        );
        if (result.rowCount === 0) return res.status(404).json({ error: "Matériel introuvable." });
        await logActivity({ user: req.user, action: "UPDATE", resourceType: "equipement", resourceId: id, summary: `Matériel ${result.rows[0].type || id} modifié.` });
        return res.json(result.rows[0]);
    } catch (error) {
        if (error.code === "23514") return res.status(400).json({ error: "Année d’installation invalide." });
        if (error.code === "23505") return res.status(409).json({ error: "Numéro de série déjà utilisé." });
        console.error("Échec de la modification de l'équipement", error);
        return res.status(500).json({ error: "Impossible de modifier l'équipement." });
    }
});

router.delete("/:id", requireRole(["ADMIN"]), async (req, res) => {
    const id = positiveId(req.params.id);
    if (!id) return res.status(400).json({ error: "Identifiant équipement invalide." });

    try {
        const result = await pool.query(
            "DELETE FROM equipements WHERE id = $1 AND entreprise_id = $2 RETURNING id",
            [id, req.user.entreprise_id]
        );
        if (result.rowCount === 0) return res.status(404).json({ error: "Équipement introuvable." });
        await logActivity({ user: req.user, action: "DELETE", resourceType: "equipement", resourceId: id, summary: `Équipement ${id} supprimé.` });
        return res.status(204).send();
    } catch (error) {
        console.error("Échec de la suppression de l'équipement", error);
        return res.status(500).json({ error: "Impossible de supprimer l'équipement." });
    }
});

export default router;
