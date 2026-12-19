function formatReportDate(value) {
    let year;
    let month;
    let day;

    if (value instanceof Date) {
        if (Number.isNaN(value.getTime())) return "";
        year = value.getFullYear();
        month = value.getMonth() + 1;
        day = value.getDate();
    } else {
        const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value ?? ""));
        if (!match) return "";
        [, year, month, day] = match;
        year = Number(year);
        month = Number(month);
        day = Number(day);
    }

    const date = new Date(year, month - 1, day, 12);
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return "";
    return new Intl.DateTimeFormat("fr-FR").format(date);
}

export function emailTemplateVariables(intervention, equipment = null) {
    const dateValue = formatReportDate(intervention?.date_intervention);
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
