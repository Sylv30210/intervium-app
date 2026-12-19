import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { escapeHtml, formatMoney, statusLabel } from "../../Frontend/utils/format.js";
import { icon } from "../../Frontend/components/icons.js";
import { parseEmailList } from "../../Frontend/clients/forms.js";
import { calculateDocumentTotals } from "../../Frontend/documents/totals.js";
import { companyLogoSourceUrl, photoSourceUrl, reportSignatureSourceUrl, signatureSourceUrl, userSignatureSourceUrl } from "../../Frontend/utils/media.js";
import { COLLECTION_PAGE_LIMIT, collectionPageUrl } from "../../Frontend/utils/collections.js";
import { adminCopyRecipients, normalizeEmailList } from "../services/email-admin-copy.js";
import { emailTemplateVariables, renderEmailTemplate } from "../services/email-template.js";

test("les valeurs injectées dans l'interface sont échappées", () => {
    assert.equal(escapeHtml('<img src=x onerror="alert(1)">'), "&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
});

test("les modules clients et documents restent indépendants de l’application", () => {
    assert.deepEqual(parseEmailList("a@example.test; b@example.test\nc@example.test"), ["a@example.test", "b@example.test", "c@example.test"]);
    assert.deepEqual(calculateDocumentTotals([{ quantite: 2, prix_unitaire: 50, taux_tva: 20 }]), { ht: 100, tva: 20 });
});

test("la copie automatique admin des e-mails de rapport reste masquée et sans doublon", () => {
    assert.deepEqual(normalizeEmailList([" Admin@Example.test ", "bad", "admin@example.test"]), ["admin@example.test"]);
    assert.deepEqual(
        adminCopyRecipients(["admin@example.test", "client@example.test"], ["client@example.test"]),
        ["admin@example.test"]
    );
});

test("les utilitaires de présentation restent stables", () => {
    assert.equal(statusLabel("TERMINEE"), "Terminée");
    assert.match(formatMoney(12.5), /12,50/);
    assert.match(icon("search"), /^<svg/);
});

test("les aperçus de médias utilisent les sources authentifiées", () => {
    assert.equal(companyLogoSourceUrl(), "/api/uploads/company-logo/source");
    assert.equal(photoSourceUrl(42), "/api/uploads/photo/42/source");
    assert.equal(signatureSourceUrl(17), "/api/uploads/signature/17/source");
    assert.equal(
        reportSignatureSourceUrl(17, "validation client"),
        "/api/uploads/signature-field/17/validation%20client/source"
    );
    assert.equal(userSignatureSourceUrl(9), "/api/uploads/user-signature/9/source");
});

test("les listes gardent une pagination stable et transmettent la recherche et le tri au serveur", () => {
    assert.equal(COLLECTION_PAGE_LIMIT, 20);
    assert.equal(
        collectionPageUrl("interventions", { page: 2, limit: COLLECTION_PAGE_LIMIT, query: " Provence " }),
        "/interventions?page=2&limit=20&q=Provence"
    );
    assert.equal(
        collectionPageUrl("interventions", { page: 1, limit: COLLECTION_PAGE_LIMIT, sort: "date", direction: "desc" }),
        "/interventions?page=1&limit=20&sort=date&direction=desc"
    );
    assert.equal(
        collectionPageUrl("interventions", { page: 1, limit: COLLECTION_PAGE_LIMIT, sort: "rapport", direction: "desc" }),
        "/interventions?page=1&limit=20&sort=rapport&direction=desc"
    );
});

test("les rapports démarrent avec leur numéro numérique décroissant", async () => {
    const app = await readFile(new URL("../../Frontend/app.js", import.meta.url), "utf8");
    const interventions = await readFile(new URL("../routes/interventions.js", import.meta.url), "utf8");
    assert.match(app, /interventions: \{ page: 1, limit: COLLECTION_PAGE_LIMIT, total: 0, query: "", sort: "rapport", direction: "desc"/);
    assert.match(app, /const initialInterventionsUrl = collectionPageUrl\("interventions", collectionPages\.interventions\)/);
    assert.match(interventions, /regexp_replace\(COALESCE\(i\.numero_rapport, ''\), '\[\^0-9\]', '', 'g'\), ''\)::bigint/);
    assert.match(interventions, /requestedSort = hasRequestedSort \? pagination\.sort : "rapport"/);
});

test("l’historique des matériels expose les interventions du bon matériel", async () => {
    const app = await readFile(new URL("../../Frontend/app.js", import.meta.url), "utf8");
    const resources = await readFile(new URL("../../Frontend/views/resources.js", import.meta.url), "utf8");
    const equipements = await readFile(new URL("../routes/equipements.js", import.meta.url), "utf8");
    assert.match(app, /openEquipmentDetail/);
    assert.match(resources, /Voir l’historique/);
    assert.match(equipements, /router\.get\("\/:id\/interventions"/);
    assert.match(equipements, /i\.equipement_id = \$1/);
    assert.match(equipements, /i\.client_id = \$3/);
});

test("la création reprend uniquement l’adresse du dernier chantier du matériel", async () => {
    const app = await readFile(new URL("../../Frontend/app.js", import.meta.url), "utf8");
    const equipements = await readFile(new URL("../routes/equipements.js", import.meta.url), "utf8");
    assert.match(app, /\/last-address\?client_id=/);
    assert.match(app, /siteAddressManuallyEdited/);
    assert.doesNotMatch(app, /last-address[\s\S]{0,400}(titre|travaux_demandes|compte_rendu)/);
    assert.match(equipements, /router\.get\("\/:id\/last-address"/);
    assert.match(equipements, /i\.date_intervention DESC NULLS LAST/);
    assert.match(equipements, /adresse_chantier IS NOT NULL/);
});

test("le planning charge sa période séparément de la page de rapports affichée", async () => {
    const app = await readFile(new URL("../../Frontend/app.js", import.meta.url), "utf8");
    const interventions = await readFile(new URL("../routes/interventions.js", import.meta.url), "utf8");
    assert.match(app, /\/interventions\/planning\?start=/);
    assert.match(app, /const events = planningEvents\.filter/);
    assert.match(interventions, /router\.get\("\/planning"/);
    assert.match(interventions, /i\.creation_type <> 'RAPPORT_DIRECT'/);
});

test("les fiches rapports exposent la navigation numérique précédent/suivant", async () => {
    const app = await readFile(new URL("../../Frontend/app.js", import.meta.url), "utf8");
    const interventions = await readFile(new URL("../routes/interventions.js", import.meta.url), "utf8");
    assert.match(app, /Rapport précédent/);
    assert.match(app, /Rapport suivant/);
    assert.match(app, /\/neighbors/);
    assert.match(interventions, /router\.get\("\/:id\/neighbors"/);
    assert.match(interventions, /numeric_number > \$2/);
    assert.match(interventions, /numeric_number < \$2/);
});

test("une intervention similaire reprend seulement les données de préparation", async () => {
    const app = await readFile(new URL("../../Frontend/app.js", import.meta.url), "utf8");
    assert.match(app, /async function openNewIntervention\(source = null\)/);
    assert.match(app, /Créer une intervention similaire/);
    assert.match(app, /source\?\.adresse_chantier/);
    assert.match(app, /source\?\.travaux_demandes/);
    assert.match(app, /field\("Date prévue", "date_intervention", "date", true\)/);
    assert.match(app, /name="statut" value="PLANIFIEE"/);
    assert.match(app, /Les dates, le statut, le numéro, les photos, signatures et données d’exécution ne sont pas repris/);
    assert.match(app, /Les champs du rapport restent vides pour cette nouvelle intervention/);
});

test("le sélecteur de photos de rapport laisse le choix entre caméra et photothèque", async () => {
    const app = await readFile(new URL("../../Frontend/app.js", import.meta.url), "utf8");
    assert.match(app, /id: "photo-file"[\s\S]*multiple: true/);
    assert.doesNotMatch(app, /id: "photo-file"[\s\S]{0,300}capture: "environment"/);
});

test("la création d'un rapport direct n'est plus proposée dans l'interface", async () => {
    const app = await readFile(new URL("../../Frontend/app.js", import.meta.url), "utf8");
    assert.doesNotMatch(app, /Créer un rapport direct|data-quick-action=["']direct-report|choose-direct/);
    assert.match(app, /Rapport direct/);
});

test("la saisie du rapport reste ouverte et complète après enregistrement ou signature", async () => {
    const app = await readFile(new URL("../../Frontend/app.js", import.meta.url), "utf8");
    const uploads = await readFile(new URL("../routes/uploads.js", import.meta.url), "utf8");
    assert.match(app, /toast\("Rapport enregistr/);
    assert.doesNotMatch(app, /closeModal\(\);\s*await finishMutation\("interventions", "Rapport enregistr/);
    assert.match(app, /signerName/);
    assert.match(app, /uploads\/signature-field/);
    assert.match(app, /technician_signature/);
    assert.match(app, /Nom du technicien signataire/);
    assert.match(app, /uploads\/user-signature\/me/);
    assert.doesNotMatch(app, /JSON\.stringify\(fullPayload\)/);
    assert.match(uploads, /signerName/);
    assert.match(uploads, /\$\{sectionKey\}_name/);
    assert.match(uploads, /RETURNING id, report_version, donnees_rapport/);
});

test("la suppression définitive de compte exige une zone dangereuse et une confirmation", async () => {
    const app = await readFile(new URL("../../Frontend/app.js", import.meta.url), "utf8");
    const auth = await readFile(new URL("../routes/auth.js", import.meta.url), "utf8");
    assert.match(app, /Zone dangereuse/);
    assert.match(app, /Tapez exactement SUPPRIMER/);
    assert.match(app, /api\(\"\/auth\/account\"/);
    assert.match(auth, /router\.delete\(\"\/account\"/);
    assert.match(auth, /confirmation !== "SUPPRIMER"/);
    assert.match(auth, /res\.clearCookie\(COOKIE_NAME/);
});

test("les modèles d’e-mails remplacent les variables et neutralisent les valeurs absentes", () => {
    const variables = emailTemplateVariables({
        numero_rapport: "2026-0042",
        client_nom: "Client Test",
        titre: "Maintenance",
        adresse_chantier: "12 rue des Fleurs",
        entreprise_nom: "Intervium",
        equipement_type: "Pompe",
        equipement_marque: "ABC",
        equipement_modele: "P-100",
        equipement_numero_serie: "SN42",
        date_intervention: "2026-12-19",
    });
    assert.equal(
        renderEmailTemplate("Rapport {numero} - {client} - {materiel}", variables),
        "Rapport 2026-0042 - Client Test - Pompe · ABC · P-100 · SN42"
    );
    assert.equal(renderEmailTemplate("Test {adresse} {inconnue}", { ...variables, adresse: "" }), "Test");
});

test("une date invalide ne bloque pas la génération des modèles de rapport", () => {
    const variables = emailTemplateVariables({
        numero_rapport: "2026-0042",
        date_intervention: "date-invalide",
    });

    assert.equal(renderEmailTemplate("Rapport {numero} - {date}", variables), "Rapport 2026-0042 -");
});

test("les dates PostgreSQL converties en objets Date restent valides dans les modèles", () => {
    const variables = emailTemplateVariables({
        numero_rapport: "2026-0042",
        date_intervention: new Date("2026-12-19T00:00:00.000Z"),
    });

    assert.equal(renderEmailTemplate("Rapport {numero} - {date}", variables), "Rapport 2026-0042 - 19/12/2026");
});

test("la navigation harmonise les libellés et expose l’historique sur ordinateur", async () => {
    const app = await readFile(new URL("../../Frontend/app.js", import.meta.url), "utf8");
    const routes = await readFile(new URL("../../Frontend/navigation/routes.js", import.meta.url), "utf8");
    assert.match(app, /label: "Tableau de bord"/);
    assert.match(app, /label: "Rapports"/);
    assert.match(app, /label: "Modèles de rapport"/);
    assert.match(app, /navButton\("activity", "Historique", view, "history"\)/);
    assert.match(routes, /activity/);
});

test("les réglages d’e-mails exposent l’objet configurable et les sept variables", async () => {
    const app = await readFile(new URL("../../Frontend/app.js", import.meta.url), "utf8");
    const auth = await readFile(new URL("../routes/auth.js", import.meta.url), "utf8");
    assert.match(app, /name="default_email_subject"/);
    assert.match(app, /Objet généré/);
    assert.match(app, /\{materiel\}[\s\S]*\{date\}[\s\S]*\{adresse\}/);
    assert.match(auth, /default_email_subject/);
});

test("les rapports exposent le choix autre, le nom du signataire et le message e-mail par défaut", async () => {
    const app = await readFile(new URL("../../Frontend/app.js", import.meta.url), "utf8");
    assert.match(app, /data-report-other-for="\$\{escapeHtml\(section\.key\)\}"/);
    assert.match(app, /placeholder="Nom du signataire"/);
    assert.match(app, /default_email_message/);
    assert.match(app, /defaultReportEmailMessage\(item\)/);
});

test("les réglages visuels PDF exposent logo global et styles de titres", async () => {
    const app = await readFile(new URL("../../Frontend/app.js", import.meta.url), "utf8");
    const auth = await readFile(new URL("../routes/auth.js", import.meta.url), "utf8");
    const modeles = await readFile(new URL("../routes/modeles.js", import.meta.url), "utf8");

    assert.match(app, /name="logo_scale"/);
    assert.match(app, /name="report_number_start_sequence"/);
    assert.match(app, /Dernier numéro papier utilisé/);
    assert.match(app, /fieldTitleStyle/);
    assert.match(auth, /logo_scale/);
    assert.match(auth, /report_number_start_sequence/);
    assert.match(modeles, /fieldTitleStyle/);
});
