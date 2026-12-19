export function emailTemplateVariables(intervention, equipment = null) {
    const dateValue = intervention?.date_intervention
        ? new Intl.DateTimeFormat("fr-FR").format(new Date(`${String(intervention.date_intervention).slice(0, 10)}T12:00:00`))
        : "";
    const equipmentParts = equipment
        ? [equipment.type, equipment.marque, equipment.modele, equipment.numero_serie]
        : [intervention?.equipement_type, intervention?.equipement_marque, intervention?.equipement_modele, intervention?.equipement_numero_serie];
    return {
        numero: intervention?.numero_rapport || "",
        client: intervention?.client_nom || "",
        materiel: equipmentParts.filter(Boolean).join(" · "),
        date: dateValue,
        adresse: intervention?.adresse_chantier || "",
        entreprise: intervention?.entreprise_report_settings?.display_name
            || intervention?.entreprise_nom
            || "",
        titre: intervention?.titre || "",
    };
}

export function renderEmailTemplate(template, variables) {
    const source = typeof template === "string" ? template : "";
    return source.replace(/\{([a-zA-Z]+)\}/g, (fullMatch, name) => {
        const key = String(name).toLowerCase();
        return Object.hasOwn(variables, key) ? String(variables[key] || "").trim() : "";
    }).replace(/[ \t]{2,}/g, " ").trim();
}

export function defaultEmailSubject() {
    return "Rapport {numero} - {client} - {materiel}";
}

export function defaultEmailMessage() {
    return "Bonjour,\n\nVeuillez trouver ci-joint le rapport « {titre} ».\n\nCordialement,\n{entreprise}";
}
