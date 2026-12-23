import { icon } from "../components/icons.js";
import { escapeHtml, formatDate } from "../utils/format.js";
import { userSignatureSourceUrl } from "../utils/media.js";

export function renderClientsView({ clients, currentUser, toolbar = "", pager = "" }) {
    if (!clients.length) {
        const emptyMessage = currentUser.role === "ADMIN"
            ? "Aucun client pour le moment. Ajoutez votre premier client pour planifier des interventions, rattacher du matériel et préparer les destinataires des rapports."
            : "Aucun client visible avec votre compte actuellement.";
        return `<section class="panel">${toolbar}<div class="empty">${emptyMessage}</div>${pager}</section>`;
    }
    return `<section class="panel">${toolbar}<div class="table-wrap"><table><thead><tr><th>Nom</th><th>Email</th><th>Téléphone</th><th>Adresse</th><th></th></tr></thead><tbody>${clients.map((client) => `<tr><td data-label="Nom"><strong>${escapeHtml(client.nom)}</strong></td><td data-label="Email">${escapeHtml(client.email || "—")}</td><td data-label="Téléphone">${escapeHtml(client.telephone || "—")}</td><td data-label="Adresse">${escapeHtml(client.adresse || "—")}</td><td data-label="Actions" class="actions"><button class="secondary" data-open-client="${client.id}">Ouvrir</button>${currentUser.role === "ADMIN" ? `<button class="danger" data-delete-client="${client.id}">Supprimer</button>` : ""}</td></tr>`).join("")}</tbody></table></div>${pager}</section>`;
}

export function renderEquipmentsView({ equipments, currentUser, toolbar = "", pager = "" }) {
    if (!equipments.length) {
        const emptyMessage = currentUser.role === "ADMIN"
            ? "Aucun matériel enregistré. Ajoutez le matériel des clients pour enrichir l’historique d’intervention et les rapports PDF."
            : "Aucun matériel visible avec votre compte actuellement.";
        return `<section class="panel">${toolbar}<div class="empty">${emptyMessage}</div>${pager}</section>`;
    }
    return `<section class="panel">${toolbar}<div class="table-wrap"><table><thead><tr><th>Client</th><th>Type</th><th>Marque / modèle</th><th>N° série</th><th></th></tr></thead><tbody>${equipments.map((equipment) => `<tr><td data-label="Client">${escapeHtml(equipment.client_nom)}</td><td data-label="Type">${escapeHtml(equipment.type || "—")}</td><td data-label="Marque / modèle">${escapeHtml([equipment.marque, equipment.modele].filter(Boolean).join(" · ") || "—")}</td><td data-label="N° série">${escapeHtml(equipment.numero_serie || "—")}</td><td data-label="Actions" class="actions"><button class="secondary" data-open-equipment="${equipment.id}">Voir l’historique</button>${currentUser.role === "ADMIN" || currentUser.permissions?.edit_equipment === true ? `<button class="secondary" data-edit-equipment="${equipment.id}">${icon("edit")} Modifier</button>` : ""}${currentUser.role === "ADMIN" ? `<button class="danger" data-delete-equipment="${equipment.id}">Supprimer</button>` : ""}</td></tr>`).join("")}</tbody></table></div>${pager}</section>`;
}

export function renderTeamView({ technicians }) {
    if (!technicians.length) return `<section class="panel"><div class="empty">Aucun technicien. Utilisez « Ajouter » pour créer le premier compte et assigner les interventions.</div></section>`;
    return `<section class="panel"><div class="panel-head"><div><h2>Collaborateurs techniques</h2><p class="muted">La désactivation conserve le compte. La suppression définitive efface le technicien de la base et désassigne ses interventions.</p></div></div><div class="table-wrap"><table><thead><tr><th>Nom</th><th>Email</th><th>Signature</th><th>Statut</th><th>Créé le</th><th>Actions</th></tr></thead><tbody>${technicians.map((user) => `<tr><td data-label="Nom"><strong>${escapeHtml(user.nom)}</strong></td><td data-label="Email">${escapeHtml(user.email)}</td><td data-label="Signature"><span class="badge ${user.signature_url ? "" : "off"}">${user.signature_url ? "Enregistrée" : "Absente"}</span>${user.signature_url ? `<br><a href="${userSignatureSourceUrl(user.id)}" target="_blank" rel="noopener">Consulter</a>` : ""}</td><td data-label="Statut"><span class="badge ${user.actif ? "" : "off"}">${user.actif ? "Actif" : "Désactivé"}</span></td><td data-label="Créé le">${formatDate(user.created_at)}</td><td data-label="Actions" class="actions team-row-actions">
<button class="secondary" data-edit-technician-profile="${user.id}">${icon("edit")} Modifier</button>
<button class="secondary" data-edit-technician-permissions="${user.id}">Autorisations</button>
${user.actif ? `<button class="secondary team-deactivate-action" data-disable-technician="${user.id}">Désactiver le compte</button>` : `<button class="primary" data-enable-technician="${user.id}">Réactiver le compte</button>`}
<details class="team-actions-menu">
  <summary>Autres actions</summary>
  <div class="team-actions-panel" role="group" aria-label="Autres actions pour ${escapeHtml(user.nom)}">
    <button class="secondary" data-edit-technician-email="${user.id}">Modifier l’e-mail</button>
    ${user.signature_url ? `<button class="secondary" data-delete-technician-signature="${user.id}" data-technician-name="${escapeHtml(user.nom)}">Retirer la signature</button>` : ""}
    <div class="team-danger-zone">
      <span>Action irréversible</span>
      <button class="danger" data-delete-technician="${user.id}" data-technician-name="${escapeHtml(user.nom)}">Supprimer définitivement</button>
    </div>
  </div>
</details>
</td></tr>`).join("")}</tbody></table></div></section>`;
}
