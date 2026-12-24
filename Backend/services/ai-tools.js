import pool from "../config/database.js";
import { callInterviumApi } from "./ai-internal-api.js";
import { redactAiSensitiveText, sanitizeAiValue } from "./ai-safety.js";

const MAX_RESULTS = 10;
const ACTIONS = {
 create_client:{category:"clients",type:"CREATE",method:"POST",path:()=>"/api/clients"},
 create_client_contact:{category:"clients",type:"CREATE",method:"POST",path:a=>`/api/clients/${positiveId(a.client_id)}/contacts`},
 update_client_contact:{category:"clients",type:"UPDATE",method:"PUT",path:a=>`/api/clients/${positiveId(a.client_id)}/contacts/${positiveId(a.contact_id)}`,alwaysConfirm:true},
 delete_client_contact:{category:"clients",type:"DELETE",method:"DELETE",path:a=>`/api/clients/${positiveId(a.client_id)}/contacts/${positiveId(a.contact_id)}`,alwaysConfirm:true},
 update_client:{category:"clients",type:"UPDATE",method:"PUT",path:a=>`/api/clients/${positiveId(a.id)}`},
 delete_client:{category:"clients",type:"DELETE",method:"DELETE",path:a=>`/api/clients/${positiveId(a.id)}`,alwaysConfirm:true},
 create_equipment:{category:"equipements",type:"CREATE",method:"POST",path:()=>"/api/equipements"},
 update_equipment:{category:"equipements",type:"UPDATE",method:"PUT",path:a=>`/api/equipements/${positiveId(a.id)}`},
 delete_equipment:{category:"equipements",type:"DELETE",method:"DELETE",path:a=>`/api/equipements/${positiveId(a.id)}`,alwaysConfirm:true},
 create_report:{category:"interventions",type:"CREATE",method:"POST",path:()=>"/api/interventions",alwaysConfirm:true},
 update_report:{category:"interventions",type:"UPDATE",method:"PUT",path:a=>`/api/interventions/${positiveId(a.id)}`,alwaysConfirm:true},
 send_report:{category:"documents",type:"SEND",method:"POST",path:a=>`/api/interventions/${positiveId(a.id)}/email`,alwaysConfirm:true},
 delete_report:{category:"interventions",type:"DELETE",method:"DELETE",path:a=>`/api/interventions/${positiveId(a.id)}`,alwaysConfirm:true},
 export_report_pdf:{category:"documents",type:"EXPORT",method:"GET",path:a=>`/api/interventions/${positiveId(a.id)}/pdf`},
 create_report_template:{category:"modeles",type:"CREATE",method:"POST",path:()=>"/api/modeles"},
 update_report_template:{category:"modeles",type:"UPDATE",method:"PUT",path:a=>`/api/modeles/${positiveId(a.id)}`,alwaysConfirm:true},
 delete_report_template:{category:"modeles",type:"DELETE",method:"DELETE",path:a=>`/api/modeles/${positiveId(a.id)}`,alwaysConfirm:true},
 create_commercial_document:{category:"documents",type:"CREATE",method:"POST",path:()=>"/api/documents",alwaysConfirm:true},
 update_commercial_document:{category:"documents",type:"UPDATE",method:"PUT",path:a=>`/api/documents/${positiveId(a.id)}`,alwaysConfirm:true},
 delete_commercial_document:{category:"documents",type:"DELETE",method:"DELETE",path:a=>`/api/documents/${positiveId(a.id)}`,alwaysConfirm:true},
};
function positiveId(v){const n=Number(v);return Number.isSafeInteger(n)&&n>0?n:null;}
function queryText(v){return typeof v==="string"&&v.trim().length>=2?v.trim().slice(0,100):null;}
async function accessClause(user,{intervention="i",client="c",start=2,technicianAlwaysOwn=false}={}){if(user.role==="TECHNICIEN"){const r=await pool.query("SELECT permissions FROM utilisateurs WHERE id=$1 AND entreprise_id=$2",[user.id,user.entreprise_id]);if(technicianAlwaysOwn||r.rows[0]?.permissions?.view_all_reports===false)return{sql:` AND ${intervention}.technicien_id=$${start}`,values:[user.id]};}if(user.role==="CLIENT")return{sql:` AND ${client}.utilisateur_id=$${start}`,values:[user.id]};return{sql:"",values:[]};}
function compact(v,d=0){if(v==null)return v;if(d>4)return "[contenu imbriqué omis]";if(typeof v==="string"){if(/^data:/i.test(v))return "[contenu de fichier omis]";if(/cloudinary|\/uploads\//i.test(v))return "[média stocké dans Intervium]";return redactAiSensitiveText(v.slice(0,800));}if(["number","boolean"].includes(typeof v))return v;if(Array.isArray(v))return v.slice(0,15).map(x=>compact(x,d+1));if(typeof v==="object")return Object.fromEntries(Object.entries(v).filter(([k])=>!/token|secret|password|credential|smtp|api[_-]?key|private[_-]?key|authorization|cookie|session|bearer/i.test(k)).slice(0,30).map(([k,x])=>[k,compact(x,d+1)]));return undefined;}
async function getIntervention(a,u){const id=positiveId(a.id);if(!id)return{error:"Identifiant intervention invalide."};const x=await accessClause(u,{start:3});const r=await pool.query(`SELECT i.id,i.numero_rapport,i.titre,i.description,i.adresse_chantier,i.travaux_demandes,i.compte_rendu,i.statut,i.date_intervention,i.heure,i.donnees_rapport,i.report_locked_at,c.nom AS client_nom,e.type AS equipement_type,e.marque AS equipement_marque,e.modele AS equipement_modele,e.numero_serie AS equipement_numero_serie,u.nom AS technicien_nom,COALESCE(m.nom,i.modele_rapport_snapshot->>'nom') AS modele_rapport_nom,COALESCE(m.sections,i.modele_rapport_snapshot->'sections') AS modele_rapport_sections,COALESCE(m.pdf_config,i.modele_rapport_snapshot->'pdf_config','{}'::jsonb) AS modele_pdf_config FROM interventions i JOIN clients c ON c.id=i.client_id AND c.entreprise_id=i.entreprise_id LEFT JOIN equipements e ON e.id=i.equipement_id AND e.entreprise_id=i.entreprise_id LEFT JOIN utilisateurs u ON u.id=i.technicien_id AND u.entreprise_id=i.entreprise_id LEFT JOIN modeles_rapport m ON m.id=i.modele_rapport_id AND m.entreprise_id=i.entreprise_id WHERE i.id=$1 AND i.entreprise_id=$2 ${x.sql}`,[id,u.entreprise_id,...x.values]);return r.rowCount?{intervention:compact(r.rows[0])}:{error:"Intervention introuvable ou inaccessible."};}
async function searchInterventions(a,u){const q=queryText(a.query);if(!q)return{error:"Recherche intervention invalide."};const x=await accessClause(u,{start:3});const r=await pool.query(`SELECT i.id,i.numero_rapport,i.titre,i.statut,i.date_intervention,i.heure,c.nom AS client_nom,e.type AS equipement_type,e.modele AS equipement_modele FROM interventions i JOIN clients c ON c.id=i.client_id AND c.entreprise_id=i.entreprise_id LEFT JOIN equipements e ON e.id=i.equipement_id AND e.entreprise_id=i.entreprise_id WHERE i.entreprise_id=$1 AND (i.titre ILIKE $2 OR i.numero_rapport ILIKE $2 OR c.nom ILIKE $2) ${x.sql} ORDER BY i.date_intervention DESC NULLS LAST,i.id DESC LIMIT ${MAX_RESULTS}`,[u.entreprise_id,`%${q}%`,...x.values]);return{interventions:r.rows};}
async function searchClients(a,u){const q=queryText(a.query);if(!q)return{error:"Recherche client invalide."};const f=u.role==="CLIENT"?" AND c.utilisateur_id=$3":"";const values=[u.entreprise_id,`%${q}%`];if(u.role==="CLIENT")values.push(u.id);const r=await pool.query(`SELECT c.id,c.nom FROM clients c WHERE c.entreprise_id=$1 AND (c.nom ILIKE $2 OR c.email ILIKE $2) ${f} ORDER BY c.nom LIMIT ${MAX_RESULTS}`,values);return{clients:r.rows};}
async function clientStatistics(_a,u){const clientFilter=u.role==="CLIENT"?" AND utilisateur_id=$2":"";const values=[u.entreprise_id];if(u.role==="CLIENT")values.push(u.id);const r=await pool.query(`SELECT COUNT(*)::INTEGER AS total FROM clients WHERE entreprise_id=$1 ${clientFilter}`,values);return{clients_total:r.rows[0]?.total??0};}
function boundedPagination(a){const requestedLimit=a.limit===undefined?25:Number(a.limit);const requestedOffset=a.offset===undefined?0:Number(a.offset);return{limit:Number.isSafeInteger(requestedLimit)?Math.min(50,Math.max(1,requestedLimit)):25,offset:Number.isSafeInteger(requestedOffset)?Math.max(0,requestedOffset):0};}
async function getClient(a,ctx){
 const id=positiveId(a.id);if(!id)return{error:"Identifiant client invalide."};
 const {limit,offset}=boundedPagination(a);
 try{
  const response=await callInterviumApi({user:ctx.user,baseUrl:ctx.baseUrl,origin:ctx.origin,method:"GET",path:`/api/clients/${id}?limit=${limit}&offset=${offset}`});
  const data=response.data;
  if(!data?.client)return{error:"Client introuvable ou inaccessible."};
  const current=await settings(ctx.user);
  const canReadQuotes=ctx.user.role==="ADMIN"&&current.category_permissions?.documents===true;
  return {
   client:compact(data.client),
   equipements:(data.equipements||[]).map(compact),
   interventions:(data.interventions||[]).map(compact),
   contacts:(data.contacts||[]).map(compact),
   devis:canReadQuotes?(data.devis||[]).map(compact):[],
   pagination:{...data.pagination,devis_total:canReadQuotes?Number(data.pagination?.devis_total||0):0}
  };
 }catch(error){
  if(error.status===404)return{error:"Client introuvable ou inaccessible."};
  throw error;
 }
}
async function getClientHistory(a,u){
 const id=positiveId(a.id);if(!id)return{error:"Identifiant client invalide."};
 const {limit,offset}=boundedPagination(a);
 const clientFilter=u.role==="CLIENT"?" AND utilisateur_id=$3":"";
 const clientValues=[id,u.entreprise_id];if(u.role==="CLIENT")clientValues.push(u.id);
 const accessible=await pool.query(`SELECT id FROM clients WHERE id=$1 AND entreprise_id=$2 ${clientFilter}`,clientValues);
 if(!accessible.rowCount)return{error:"Client introuvable ou inaccessible."};
 const access=await accessClause(u,{start:3,technicianAlwaysOwn:true});
 const values=[id,u.entreprise_id,...access.values,limit,offset];
 const limitPosition=3+access.values.length,offsetPosition=limitPosition+1;
 const [countResult,historyResult]=await Promise.all([
  pool.query(`SELECT COUNT(*)::INTEGER AS total FROM interventions i JOIN clients c ON c.id=i.client_id AND c.entreprise_id=i.entreprise_id WHERE i.client_id=$1 AND i.entreprise_id=$2 ${access.sql}`,[id,u.entreprise_id,...access.values]),
  pool.query(`SELECT i.id,i.numero_rapport,i.titre,i.description,i.adresse_chantier,i.travaux_demandes,i.compte_rendu,i.statut,i.date_intervention,i.heure,i.donnees_rapport,i.report_locked_at,i.created_at,u.nom AS technicien_nom,e.type AS equipement_type,e.marque AS equipement_marque,e.modele AS equipement_modele,e.numero_serie AS equipement_numero_serie FROM interventions i JOIN clients c ON c.id=i.client_id AND c.entreprise_id=i.entreprise_id LEFT JOIN utilisateurs u ON u.id=i.technicien_id AND u.entreprise_id=i.entreprise_id LEFT JOIN equipements e ON e.id=i.equipement_id AND e.entreprise_id=i.entreprise_id WHERE i.client_id=$1 AND i.entreprise_id=$2 ${access.sql} ORDER BY i.date_intervention DESC NULLS LAST,i.id DESC LIMIT $${limitPosition} OFFSET $${offsetPosition}`,values)
 ]);
 return {client_id:id,interventions:historyResult.rows.map(compact),pagination:{limit,offset,total:countResult.rows[0].total}};
}
async function searchEquipements(a,u){const q=queryText(a.query);if(!q)return{error:"Recherche matériel invalide."};const f=u.role==="CLIENT"?" AND c.utilisateur_id=$3":"";const values=[u.entreprise_id,`%${q}%`];if(u.role==="CLIENT")values.push(u.id);const r=await pool.query(`SELECT e.id,e.client_id,e.type,e.marque,e.modele,e.numero_serie,e.annee_installation,c.nom AS client_nom FROM equipements e JOIN clients c ON c.id=e.client_id AND c.entreprise_id=e.entreprise_id WHERE e.entreprise_id=$1 AND (e.type ILIKE $2 OR e.marque ILIKE $2 OR e.modele ILIKE $2 OR e.numero_serie ILIKE $2) ${f} ORDER BY e.id DESC LIMIT ${MAX_RESULTS}`,values);return{equipements:r.rows};}
async function getCompanySettings(_a,ctx){if(ctx.user.role!=="ADMIN")return{error:"Les paramètres de l'entreprise sont réservés aux administrateurs."};const s=await settings(ctx.user);if(s.category_permissions?.parametres!==true)return{error:"La consultation des paramètres est désactivée dans les permissions IA."};const r=await pool.query("SELECT nom,report_settings,updated_at FROM entreprises WHERE id=$1",[ctx.user.entreprise_id]);return r.rowCount?{entreprise:compact(r.rows[0])}:{error:"Entreprise introuvable."};}
async function getSystemStatus(_a,ctx){if(ctx.user.role!=="ADMIN")return{error:"L'état du système est réservé aux administrateurs."};const s=await settings(ctx.user);if(s.category_permissions?.parametres!==true)return{error:"La consultation des paramètres est désactivée dans les permissions IA."};const r=await callInterviumApi({user:ctx.user,baseUrl:ctx.baseUrl,method:"GET",path:"/api/admin/status"});return compact(r.data);}
async function getEmailConnections(_a,ctx){const r=await callInterviumApi({user:ctx.user,baseUrl:ctx.baseUrl,method:"GET",path:"/api/email-connections"});return compact(r.data);}
async function getNotifications(a,ctx){const query=a.unread===true?"?unread=true":"";const r=await callInterviumApi({user:ctx.user,baseUrl:ctx.baseUrl,method:"GET",path:`/api/notifications${query}`});return compact(r.data);}
async function globalSearch(a,ctx){const q=queryText(a.query);if(!q)return{error:"Recherche trop courte."};const r=await callInterviumApi({user:ctx.user,baseUrl:ctx.baseUrl,method:"GET",path:`/api/search?q=${encodeURIComponent(q)}&limit=20`});return compact(r.data);}
async function getActivity(a,ctx){if(ctx.user.role!=="ADMIN")return{error:"L'historique d'activité est réservé aux administrateurs."};const page=Number.isSafeInteger(Number(a.page))?Math.max(1,Math.min(1000,Number(a.page))):1;const r=await callInterviumApi({user:ctx.user,baseUrl:ctx.baseUrl,method:"GET",path:`/api/activity?page=${page}&limit=25`});return compact(r.data);}
async function searchCommercialDocuments(a,u){if(u.role!=="ADMIN")return{error:"Les documents commerciaux sont réservés aux administrateurs."};const q=queryText(a.query);const r=await pool.query(`SELECT d.id,d.numero,d.type,d.statut,d.date_emission,d.date_echeance,d.total_ht,d.total_tva,d.total_ttc,d.devise,c.nom AS client_nom FROM documents_commerciaux d JOIN clients c ON c.id=d.client_id AND c.entreprise_id=d.entreprise_id WHERE d.entreprise_id=$1 AND ($2::text IS NULL OR d.numero ILIKE $2 OR c.nom ILIKE $2) ORDER BY d.date_emission DESC,d.id DESC LIMIT ${MAX_RESULTS}`,[u.entreprise_id,q?`%${q}%`:null]);return{documents:r.rows};}
async function getEquipmentHistory(a,ctx){const id=positiveId(a.id);if(!id)return{error:"Identifiant matériel invalide."};const r=await callInterviumApi({user:ctx.user,baseUrl:ctx.baseUrl,origin:ctx.origin,method:"GET",path:`/api/equipements/${id}/interventions`});return compact(r.data);}
async function clientsWithoutRecentInterventions(a,u){const months=Number.isSafeInteger(Number(a.months))?Math.min(120,Math.max(1,Number(a.months))):6;const values=[u.entreprise_id,months];let clientFilter="",technicianFilter="";if(u.role==="CLIENT"){values.push(u.id);clientFilter=" AND c.utilisateur_id=$3";}if(u.role==="TECHNICIEN"){const p=await pool.query("SELECT permissions FROM utilisateurs WHERE id=$1 AND entreprise_id=$2",[u.id,u.entreprise_id]);if(p.rows[0]?.permissions?.view_all_reports===false){values.push(u.id);technicianFilter=" AND i.technicien_id=$3";}}const technicianLatest=technicianFilter?"AND i2.technicien_id=$3":"";const r=await pool.query(`SELECT c.id,c.nom,c.email,c.telephone,c.adresse,(SELECT MAX(i2.date_intervention) FROM interventions i2 WHERE i2.client_id=c.id AND i2.entreprise_id=c.entreprise_id ${technicianLatest}) AS derniere_intervention FROM clients c WHERE c.entreprise_id=$1 ${clientFilter} AND NOT EXISTS(SELECT 1 FROM interventions i WHERE i.client_id=c.id AND i.entreprise_id=c.entreprise_id AND i.date_intervention>=CURRENT_DATE-($2::int*INTERVAL '1 month') ${technicianFilter}) ORDER BY derniere_intervention ASC NULLS FIRST,c.nom LIMIT ${MAX_RESULTS}`,values);return{periode_mois:months,clients:r.rows.map(({id,nom,derniere_intervention})=>({id,nom,derniere_intervention}))};}
async function getEquipement(a,u){const id=positiveId(a.id);if(!id)return{error:"Identifiant matériel invalide."};const f=u.role==="CLIENT"?" AND c.utilisateur_id=$3":"";const values=[id,u.entreprise_id];if(u.role==="CLIENT")values.push(u.id);const r=await pool.query(`SELECT e.id,e.client_id,e.type,e.marque,e.modele,e.numero_serie,e.date_installation,e.annee_installation,c.nom AS client_nom FROM equipements e JOIN clients c ON c.id=e.client_id AND c.entreprise_id=e.entreprise_id WHERE e.id=$1 AND e.entreprise_id=$2 ${f}`,values);return r.rowCount?{equipement:compact(r.rows[0])}:{error:"Matériel introuvable ou inaccessible."};}
async function upcoming(_a,u){const x=await accessClause(u,{start:2,technicianAlwaysOwn:true});const r=await pool.query(`SELECT i.id,i.numero_rapport,i.titre,i.statut,i.date_intervention,i.heure,c.nom AS client_nom FROM interventions i JOIN clients c ON c.id=i.client_id AND c.entreprise_id=i.entreprise_id WHERE i.entreprise_id=$1 AND i.creation_type <> 'RAPPORT_DIRECT' AND i.date_intervention>=CURRENT_DATE AND i.statut IN ('PLANIFIEE','EN_COURS') ${x.sql} ORDER BY i.date_intervention,i.heure NULLS LAST LIMIT ${MAX_RESULTS}`,[u.entreprise_id,...x.values]);return{interventions:r.rows};}
async function statistics(_a,u){const x=await accessClause(u,{start:2,technicianAlwaysOwn:true});const r=await pool.query(`SELECT COUNT(*)::INTEGER AS total,COUNT(*) FILTER(WHERE i.statut='TERMINEE')::INTEGER AS terminees_ce_mois,COUNT(*) FILTER(WHERE i.statut='PLANIFIEE' AND i.date_intervention=CURRENT_DATE+1)::INTEGER AS prevues_demain FROM interventions i JOIN clients c ON c.id=i.client_id AND c.entreprise_id=i.entreprise_id WHERE i.entreprise_id=$1 AND i.date_intervention>=date_trunc('month',CURRENT_DATE) ${x.sql}`,[u.entreprise_id,...x.values]);return{statistiques:r.rows[0]};}
async function templates(a,u){if(!["ADMIN","TECHNICIEN"].includes(u.role))return{error:"Accès aux modèles refusé."};const q=queryText(a.query);const r=await pool.query(`SELECT id,nom,description,sections,pdf_config,actif FROM modeles_rapport WHERE entreprise_id=$1 AND (actif=TRUE OR $2='ADMIN') AND ($3::text IS NULL OR nom ILIKE $3) ORDER BY actif DESC,nom LIMIT ${MAX_RESULTS}`,[u.entreprise_id,u.role,q?`%${q}%`:null]);return{modeles:r.rows.map(x=>compact(x))};}
async function technicians(a,u){if(!["ADMIN","SUPER_DEVELOPPEUR"].includes(u.role))return{error:"Accès à l'équipe refusé."};const q=queryText(a.query);const r=await pool.query(`SELECT id,nom,role,actif FROM utilisateurs WHERE entreprise_id=$1 AND role='TECHNICIEN' AND ($2::text IS NULL OR nom ILIKE $2) ORDER BY nom LIMIT ${MAX_RESULTS}`,[u.entreprise_id,q?`%${q}%`:null]);return{techniciens:r.rows};}
async function settings(u){const r=await pool.query("SELECT mode,category_permissions FROM ai_user_settings WHERE utilisateur_id=$1 AND entreprise_id=$2",[u.id,u.entreprise_id]);return r.rows[0]||{mode:"ask_each",category_permissions:{clients:true,equipements:true,interventions:true,modeles:true,documents:true,equipe:true,parametres:false}};}
async function summary(name,a,user){
 const labels={create_client:"Créer un client",update_client:"Modifier un client",delete_client:"Supprimer un client",create_client_contact:"Ajouter un contact client",update_client_contact:"Modifier un contact client",delete_client_contact:"Supprimer un contact client",create_equipment:"Créer une machine",update_equipment:"Modifier une machine",delete_equipment:"Supprimer une machine",create_report:"Créer un rapport",update_report:"Modifier un rapport",send_report:"Envoyer un rapport",delete_report:"Supprimer un rapport",export_report_pdf:"Exporter un rapport en PDF",create_report_template:"Créer un modèle",update_report_template:"Modifier un modèle",delete_report_template:"Supprimer un modèle",create_commercial_document:"Créer un document commercial",update_commercial_document:"Modifier un document commercial",delete_commercial_document:"Supprimer un document commercial"};
 let target=a.id?`#${a.id}`:a.nom||a.titre||null;
 if(name==="send_report"){const recipients=[...(Array.isArray(a.recipients)?a.recipients:[]),...(Array.isArray(a.free_recipients)?a.free_recipients:[])];target=`Rapport #${a.id} → ${[...new Set(recipients)].join(", ")}`;}
 else if(name==="create_client")target=a.nom;
 else if(name==="create_equipment")target=[a.type,a.marque,a.modele,a.numero_serie,`client #${a.client_id}`].filter(Boolean).join(" · ");
 else if(name==="create_report")target=`${a.titre} · client #${a.client_id}`;
 else if(name==="create_report_template")target=a.nom;
 else if(name==="update_report_template")target=`Modèle #${a.id} · ${a.nom||"modification"}`;
 else if(name==="create_client_contact")target=`${a.nom} · client #${a.client_id}`;
 else if(name==="update_client_contact")target=`Contact #${a.contact_id} · client #${a.client_id}`;
 else if(name.startsWith("update_"))target=`#${a.id||a.contact_id} · champs : ${Object.keys(a).filter(k=>!["id","client_id","contact_id","expected_version"].includes(k)).join(", ")}`;
 const lookups={
  delete_client:["SELECT nom AS label FROM clients WHERE id=$1 AND entreprise_id=$2",[a.id,user.entreprise_id]],
  delete_equipment:["SELECT CONCAT_WS(' · ',type,marque,modele,numero_serie) AS label FROM equipements WHERE id=$1 AND entreprise_id=$2",[a.id,user.entreprise_id]],
  delete_report:["SELECT CONCAT_WS(' · ',numero_rapport,titre) AS label FROM interventions WHERE id=$1 AND entreprise_id=$2",[a.id,user.entreprise_id]],
  delete_report_template:["SELECT nom AS label FROM modeles_rapport WHERE id=$1 AND entreprise_id=$2",[a.id,user.entreprise_id]],
  delete_commercial_document:["SELECT CONCAT_WS(' · ',type,numero) AS label FROM documents_commerciaux WHERE id=$1 AND entreprise_id=$2",[a.id,user.entreprise_id]],
  delete_client_contact:["SELECT nom AS label FROM contacts_clients WHERE id=$1 AND client_id=$2 AND entreprise_id=$3",[a.contact_id,a.client_id,user.entreprise_id]],
 };
 if(lookups[name] && user.role==="ADMIN"){const [sql,values]=lookups[name];const result=await pool.query(sql,values);if(result.rows[0]?.label)target=result.rows[0].label;}
 return{title:labels[name]||name,target};
}
async function execute(name,args,ctx){const action=ACTIONS[name];const path=action.path(args);if(path.includes("/null"))throw new Error("Identifiant invalide.");const body=["DELETE","HEAD","GET"].includes(action.method)?undefined:Object.fromEntries(Object.entries(args).filter(([key])=>key!=="id"));if(name==="create_report"&&!body.statut)body.statut=body.creation_type==="RAPPORT_DIRECT"?"TERMINEE":"PLANIFIEE";const r=await callInterviumApi({user:ctx.user,baseUrl:ctx.baseUrl,origin:ctx.origin,method:action.method,path,body});return{http_status:r.status,result:compact(r.data??{success:true})};}
async function handleAction(name,args,ctx){
 const action=ACTIONS[name],s=await settings(ctx.user);
 if(name==="create_report"){
  if(!["ADMIN","TECHNICIEN"].includes(ctx.user.role))return{error:"Seuls les administrateurs et techniciens peuvent créer des rapports."};
  if(ctx.user.role==="TECHNICIEN"){
   const permissions=await pool.query("SELECT permissions FROM utilisateurs WHERE id=$1 AND entreprise_id=$2 AND role='TECHNICIEN'",[ctx.user.id,ctx.user.entreprise_id]);
   if(permissions.rows[0]?.permissions?.create_reports!==true)return{error:"Vous n’êtes pas autorisé à créer des rapports."};
  }
 }
 if(name==="update_report"){
  if(!["ADMIN","TECHNICIEN"].includes(ctx.user.role))return{error:"Seuls les administrateurs et techniciens peuvent modifier des interventions."};
  const [permissionResult,interventionResult]=await Promise.all([
   ctx.user.role==="TECHNICIEN"
    ?pool.query("SELECT permissions FROM utilisateurs WHERE id=$1 AND entreprise_id=$2 AND role='TECHNICIEN'",[ctx.user.id,ctx.user.entreprise_id])
    :Promise.resolve({rows:[]}),
   pool.query("SELECT technicien_id,report_version FROM interventions WHERE id=$1 AND entreprise_id=$2",[positiveId(args.id),ctx.user.entreprise_id])
  ]);
  if(!interventionResult.rowCount)return{error:"Intervention introuvable ou inaccessible."};
  if(ctx.user.role==="TECHNICIEN"){
   const own=Number(interventionResult.rows[0].technicien_id)===Number(ctx.user.id);
   const permissions=permissionResult.rows[0]?.permissions||{};
   if(!(own?permissions.edit_own_reports===true:permissions.edit_all_reports===true))return{error:"Vous n’êtes pas autorisé à modifier cette intervention."};
  }
  if(args.expected_version===undefined)args={...args,expected_version:Number(interventionResult.rows[0].report_version)};
  if(!Number.isSafeInteger(Number(args.expected_version))||Number(args.expected_version)<1)return{error:"Version de rapport invalide."};
 }
 if(s.mode==="deny_all")return{error:"Mode « Tout refuser » : aucune modification n'a été effectuée."};
 if(s.category_permissions?.[action.category]!==true)return{error:`La catégorie « ${action.category} » est désactivée dans les permissions IA.`};
 const info=await summary(name,args,ctx.user),callId=ctx.toolCallId||null;
 let row;
 const inserted=await pool.query(`INSERT INTO ai_actions(entreprise_id,utilisateur_id,conversation_id,tool_name,category,action_type,request,tool_call_id) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8) ON CONFLICT(entreprise_id,utilisateur_id,tool_call_id) WHERE tool_call_id IS NOT NULL DO NOTHING RETURNING id,status`,[ctx.user.entreprise_id,ctx.user.id,ctx.conversationId||null,name,action.category,action.type,JSON.stringify({args,summary:info}),callId]);
 if(inserted.rowCount)row=inserted.rows[0];
 else if(callId){const existing=await pool.query("SELECT id,status,result,error_message FROM ai_actions WHERE entreprise_id=$1 AND utilisateur_id=$2 AND tool_call_id=$3",[ctx.user.entreprise_id,ctx.user.id,callId]);row=existing.rows[0];}
 if(!row)return{error:"Impossible d'enregistrer l'action IA."};
 if(row.status==="EXECUTED")return{action_completed:true,action_id:row.id,...info,...(row.result||{})};
 if(row.status==="FAILED")return{action_completed:false,action_id:row.id,error:row.error_message||"Cette action a déjà échoué."};
 if(row.status==="REJECTED")return{action_completed:false,action_id:row.id,error:"Cette action a déjà été refusée."};
 if(row.status==="EXPIRED")return{action_completed:false,action_id:row.id,error:"Cette confirmation a expiré. Demandez une nouvelle action."};
 if(row.status==="EXECUTING")return{action_in_progress:true,action_id:row.id,...info};
 if(s.mode==="ask_each"||action.alwaysConfirm||ctx.forceConfirmation===true)return{confirmation_required:true,action_id:row.id,status:row.status,...info,message:"En attente de confirmation. L'action n'a pas été exécutée."};
 const claim=await pool.query("UPDATE ai_actions SET status='EXECUTING',confirmed_at=NOW() WHERE id=$1 AND status='PENDING' RETURNING id",[row.id]);
 if(!claim.rowCount)return{action_in_progress:true,action_id:row.id,...info};
 try{
  const result=await execute(name,args,ctx);
  await pool.query("UPDATE ai_actions SET status='EXECUTED',result=$1::jsonb,completed_at=NOW() WHERE id=$2",[JSON.stringify(result),row.id]);
  await persistActionResultToConversation(ctx.conversationId,row.id,name,{args},result);
  return{action_completed:true,action_id:row.id,...info,...result};
 }
 catch(e){await pool.query("UPDATE ai_actions SET status='FAILED',error_message=$1,completed_at=NOW() WHERE id=$2",[String(e.message).slice(0,500),row.id]);return{action_completed:false,action_id:row.id,error:e.message};}
}
export function buildConfirmedActionMessage(toolName, request, result) {
 const args=request?.args&&typeof request.args==="object"?request.args:{};
 const labels={
  create_client:"Client",update_client:"Client",delete_client:"Client",
  create_equipment:"Machine",update_equipment:"Machine",delete_equipment:"Machine",
  create_report:"Rapport d’intervention",update_report:"Rapport d’intervention",delete_report:"Rapport d’intervention",
  send_report:"Rapport",export_report_pdf:"Rapport",
  create_report_template:"Modèle de rapport",update_report_template:"Modèle de rapport",delete_report_template:"Modèle de rapport",
  create_client_contact:"Contact client",update_client_contact:"Contact client",delete_client_contact:"Contact client",
  create_commercial_document:"Document commercial",update_commercial_document:"Document commercial",delete_commercial_document:"Document commercial",
 };
 const verbs={
  create_client:"créé",update_client:"modifié",delete_client:"supprimé",
  create_equipment:"créée",update_equipment:"modifiée",delete_equipment:"supprimée",
  create_report:"créé",update_report:"modifié",delete_report:"supprimé",
  send_report:"envoyé",export_report_pdf:"exporté en PDF",
  create_report_template:"créé",update_report_template:"modifié",delete_report_template:"supprimé",
  create_client_contact:"ajouté",update_client_contact:"modifié",delete_client_contact:"supprimé",
  create_commercial_document:"créé",update_commercial_document:"modifié",delete_commercial_document:"supprimé",
 };
 const target=toolName.includes("client")?(args.nom||null):toolName.includes("report")?(args.titre||null):null;
 const resourceId=positiveId(result?.result?.id??args.id);
 const label=labels[toolName]||"Action";
 const safeTarget=typeof target==="string"?redactAiSensitiveText(target).slice(0,120):null;
 return `${label}${safeTarget?` « ${safeTarget} »`:resourceId?` #${resourceId}`:""} : ${verbs[toolName]||"exécutée"} avec succès${resourceId?` (ID ${resourceId})`:""}. Cette action a déjà été exécutée ; ne la répète pas.`;
}

async function persistActionResultToConversation(conversationId,actionId,toolName,request,result){
 if(!conversationId)return;
 try{
  const content=buildConfirmedActionMessage(toolName,request,result);
  await pool.query("INSERT INTO ai_messages (conversation_id,role,content,metadata) VALUES ($1,'assistant',$2,$3::jsonb)",[conversationId,content,JSON.stringify({ai_action_id:actionId,tool_name:toolName,action_status:"EXECUTED"})]);
  await pool.query("UPDATE ai_conversations SET updated_at=NOW() WHERE id=$1",[conversationId]);
 }catch(error){
  console.error("Impossible de conserver le résultat de confirmation IA",{code:error.code});
 }
}

export async function confirmAiAction(id,ctx){
 const allowed=await pool.query("SELECT category,created_at < NOW() - INTERVAL '15 minutes' AS expired FROM ai_actions WHERE id=$1 AND entreprise_id=$2 AND utilisateur_id=$3 AND status='PENDING'",[id,ctx.user.entreprise_id,ctx.user.id]);
 if(!allowed.rowCount)return{status:404,error:"Action en attente introuvable."};
 if(allowed.rows[0].expired){
  await pool.query("UPDATE ai_actions SET status='EXPIRED',completed_at=NOW() WHERE id=$1 AND entreprise_id=$2 AND utilisateur_id=$3 AND status='PENDING' AND created_at < NOW() - INTERVAL '15 minutes'",[id,ctx.user.entreprise_id,ctx.user.id]);
  return{status:410,error:"Cette confirmation a expiré après 15 minutes. Demandez à l'IA de préparer une nouvelle action."};
 }
 const s=await settings(ctx.user);
 if(s.mode==="deny_all"||s.category_permissions?.[allowed.rows[0].category]!==true)return{status:403,error:"Les permissions IA actuelles ne permettent plus cette action."};
 const claim=await pool.query("UPDATE ai_actions SET status='EXECUTING',confirmed_at=NOW() WHERE id=$1 AND entreprise_id=$2 AND utilisateur_id=$3 AND status='PENDING' AND created_at >= NOW() - INTERVAL '15 minutes' RETURNING tool_name,request,conversation_id",[id,ctx.user.entreprise_id,ctx.user.id]);
 if(!claim.rowCount)return{status:409,error:"Cette action a déjà été prise en charge ou sa confirmation a expiré."};
 const {tool_name,request,conversation_id}=claim.rows[0],args=request?.args;
 if(!args||typeof args!=="object"){await pool.query("UPDATE ai_actions SET status='FAILED',error_message='Demande invalide',completed_at=NOW() WHERE id=$1",[id]);return{status:400,error:"Demande d'action invalide."};}
 try{
  const result=await execute(tool_name,args,ctx);
  await pool.query("UPDATE ai_actions SET status='EXECUTED',result=$1::jsonb,completed_at=NOW() WHERE id=$2",[JSON.stringify(result),id]);
  await persistActionResultToConversation(conversation_id,id,tool_name,request,result);
  return{status:200,action:{id,status:"EXECUTED",result}};
 }
 catch(e){await pool.query("UPDATE ai_actions SET status='FAILED',error_message=$1,completed_at=NOW() WHERE id=$2",[String(e.message).slice(0,500),id]);return{status:e.status||500,error:e.message,action:{id,status:"FAILED"}};}
}
const TOOL_CATEGORIES={
 get_intervention:"interventions",search_interventions:"interventions",get_upcoming_interventions:"interventions",get_intervention_statistics:"interventions",
 get_client:["clients","equipements","interventions"],get_client_history:["clients","interventions"],search_clients:"clients",get_client_statistics:"clients",
 get_equipement:"equipements",search_equipements:"equipements",get_equipment_history:"equipements",
 clients_without_recent_interventions:["clients","interventions"],
 search_report_templates:"modeles",search_technicians:"equipe",get_notifications:"equipe",
 get_email_connections:"documents",get_company_settings:"parametres",get_system_status:"parametres",
 global_search:["clients","equipements","interventions"],get_activity_history:"equipe",search_commercial_documents:"documents"
};
export function isAiMutationTool(name){return Object.hasOwn(ACTIONS,name);}

export async function runAiTool(name,args,ctx){
 if(!args||typeof args!=="object"||Array.isArray(args))return{error:"Paramètres invalides."};
 const safeArgs=sanitizeAiValue(args);
 const action=ACTIONS[name],handlerCategory=action?.category||TOOL_CATEGORIES[name];
 if(!action&&!handlerCategory)return{error:"Outil inconnu."};
 const current=await settings(ctx.user);
 if(current.mode==="deny_all")return{error:"Mode « Tout refuser » : aucune consultation ni modification n'est autorisée."};
 const requiredCategories=Array.isArray(handlerCategory)?handlerCategory:handlerCategory?[handlerCategory]:[];
 const denied=requiredCategories.find(category=>current.category_permissions?.[category]!==true);
 if(denied)return{error:`La catégorie « ${denied} » est désactivée dans les permissions IA.`};
 if(action)return handleAction(name,safeArgs,ctx);
 const h={get_intervention:getIntervention,search_interventions:searchInterventions,get_client:getClient,get_client_history:getClientHistory,search_clients:searchClients,get_client_statistics:clientStatistics,get_equipement:getEquipement,search_equipements:searchEquipements,get_equipment_history:getEquipmentHistory,clients_without_recent_interventions:clientsWithoutRecentInterventions,get_upcoming_interventions:upcoming,get_intervention_statistics:statistics,search_report_templates:templates,search_technicians:technicians,get_notifications:getNotifications,get_email_connections:getEmailConnections,get_company_settings:getCompanySettings,get_system_status:getSystemStatus,global_search:globalSearch,get_activity_history:getActivity,search_commercial_documents:searchCommercialDocuments}[name];
 const contextTools=new Set(["get_client","get_equipment_history","get_notifications","get_email_connections","get_company_settings","get_system_status","global_search","get_activity_history"]);
 return h(safeArgs,contextTools.has(name)?ctx:ctx.user);
}

const idSchema={type:"object",properties:{id:{type:"integer"}},required:["id"]};
const querySchema={type:"object",properties:{query:{type:"string"}} ,required:["query"]};
const clientSchema={type:"object",properties:{nom:{type:"string"},email:{type:"string"},telephone:{type:"string"},adresse:{type:"string"},report_emails:{type:"array",items:{type:"string"}}},required:["nom"]};
const equipmentSchema={type:"object",properties:{client_id:{type:"integer"},type:{type:"string"},marque:{type:"string"},modele:{type:"string"},numero_serie:{type:"string"},annee_installation:{type:"integer"}},required:["client_id"]};
const contactSchema={type:"object",properties:{client_id:{type:"integer"},contact_id:{type:"integer"},nom:{type:"string"},fonction:{type:"string"},email:{type:"string"},telephone:{type:"string"},destinataire_rapport:{type:"boolean"}},required:["client_id","nom"]};
const reportSchema={type:"object",properties:{client_id:{type:"integer"},equipement_id:{type:"integer"},technicien_id:{type:"integer"},titre:{type:"string"},creation_type:{type:"string",enum:["PLANIFIEE","RAPPORT_DIRECT"]},description:{type:"string"},adresse_chantier:{type:"string"},travaux_demandes:{type:"string"},compte_rendu:{type:"string"},statut:{type:"string"},date_intervention:{type:"string"},heure:{type:"string"},modele_rapport_id:{type:"integer"},donnees_rapport:{type:"object"}},required:["client_id","titre"]};
const addId=s=>({type:"object",properties:{id:{type:"integer"},...s.properties},required:["id"]});
const reportUpdateSchema={type:"object",properties:{
 id:{type:"integer"},expected_version:{type:"integer",minimum:1},
 client_id:{type:"integer"},equipement_id:{type:"integer",nullable:true},technicien_id:{type:"integer",nullable:true},
 titre:{type:"string"},description:{type:"string"},adresse_chantier:{type:"string"},travaux_demandes:{type:"string"},
 compte_rendu:{type:"string"},statut:{type:"string",enum:["PLANIFIEE","EN_COURS","TERMINEE","ANNULEE"]},
 date_intervention:{type:"string"},heure:{type:"string"},modele_rapport_id:{type:"integer",nullable:true},donnees_rapport:{type:"object"}
},required:["id"]};
const templateSchema={type:"object",properties:{nom:{type:"string"},description:{type:"string"},sections:{type:"array",items:{type:"object"}},pdf_config:{type:"object"},actif:{type:"boolean"}},required:["nom","sections"]};
const documentSchema={"type":"object","properties":{"client_id":{"type":"integer"},"type":{"type":"string","enum":["DEVIS","FACTURE","AVOIR"]},"statut":{"type":"string","enum":["BROUILLON","ENVOYE","ACCEPTE","PAYE","ANNULE"]},"date_emission":{"type":"string"},"date_echeance":{"type":"string"},"devise":{"type":"string"},"mode_paiement":{"type":"string"},"notes":{"type":"string"},"lignes":{"type":"array","items":{"type":"object","properties":{"description":{"type":"string"},"quantite":{"type":"number"},"prix_unitaire":{"type":"number"},"taux_tva":{"type":"number"}},"required":["description","quantite","prix_unitaire"]}}},"required":["client_id","type","lignes"]};

export const AI_TOOL_DECLARATIONS=[
{name:"get_intervention",description:"Consulte une intervention accessible.",parametersJsonSchema:idSchema},{name:"search_interventions",description:"Recherche des interventions accessibles.",parametersJsonSchema:querySchema},{name:"get_client",description:"Consulte la fiche métier complète d’un client accessible : identité, coordonnées, équipements, interventions visibles, contacts et devis uniquement pour un administrateur autorisé. Pagination des interventions et devis via limit et offset.",parametersJsonSchema:{type:"object",properties:{id:{type:"integer"},limit:{type:"integer",minimum:1,maximum:50},offset:{type:"integer",minimum:0}},required:["id"]}},{name:"get_client_history",description:"Consulte l’historique complet des interventions d’un client, avec ou sans équipement. Résultats chronologiques du plus récent au plus ancien, paginés. Les techniciens ne voient que leurs propres interventions et les clients uniquement leurs propres données.",parametersJsonSchema:{type:"object",properties:{id:{type:"integer"},limit:{type:"integer",minimum:1,maximum:50},offset:{type:"integer",minimum:0}},required:["id"]}},{name:"search_clients",description:"Recherche des clients accessibles.",parametersJsonSchema:querySchema},{name:"get_client_statistics",description:"Retourne le nombre exact de clients accessibles à l’utilisateur connecté, sans pagination ni recherche.",parametersJsonSchema:{type:"object",properties:{}}},{name:"get_equipement",description:"Consulte une machine accessible.",parametersJsonSchema:idSchema},{name:"search_equipements",description:"Recherche des machines accessibles.",parametersJsonSchema:querySchema},{name:"get_equipment_history",description:"Consulte l’historique des interventions d’une machine accessible.",parametersJsonSchema:idSchema},{name:"clients_without_recent_interventions",description:"Liste les clients sans intervention récente sur la période demandée. Pour un technicien, les rapports sont limités à ceux auxquels il a accès.",parametersJsonSchema:{type:"object",properties:{months:{type:"integer",description:"Nombre de mois, 6 par défaut, de 1 à 120."}}}},
{name:"get_upcoming_interventions",description:"Liste les prochaines interventions accessibles.",parametersJsonSchema:{type:"object",properties:{}}},{name:"get_intervention_statistics",description:"Statistiques des interventions accessibles.",parametersJsonSchema:{type:"object",properties:{}}},{name:"search_report_templates",description:"Recherche les modèles de rapports accessibles.",parametersJsonSchema:querySchema},{name:"search_technicians",description:"Recherche les techniciens, réservé aux administrateurs.",parametersJsonSchema:querySchema},{name:"get_notifications",description:"Consulte les notifications de l’utilisateur connecté.",parametersJsonSchema:{type:"object",properties:{unread:{type:"boolean"}}}},{name:"get_email_connections",description:"Liste les comptes e-mail connectés de l’utilisateur sans exposer leurs identifiants ni leurs jetons.",parametersJsonSchema:{type:"object",properties:{}}},{name:"get_company_settings",description:"Consulte les paramètres de rapport de l’entreprise. Administrateur et permission Paramètres IA requis.",parametersJsonSchema:{type:"object",properties:{}}},{name:"get_system_status",description:"Consulte l’état technique du service. Administrateur et permission Paramètres IA requis.",parametersJsonSchema:{type:"object",properties:{}}},{name:"global_search",description:"Recherche dans les clients, machines et interventions accessibles.",parametersJsonSchema:querySchema},{name:"get_activity_history",description:"Consulte l’historique des opérations de l’entreprise. Réservé aux administrateurs.",parametersJsonSchema:{type:"object",properties:{page:{type:"integer"}}}},{name:"search_commercial_documents",description:"Recherche les devis, factures et avoirs enregistrés. Réservé aux administrateurs.",parametersJsonSchema:querySchema},
{name:"create_client",description:"Crée un client avec les coordonnées fournies.",parametersJsonSchema:clientSchema},
{name:"create_client_contact",description:"Ajoute un contact à un client. Réservé aux administrateurs.",parametersJsonSchema:contactSchema},{name:"update_client_contact",description:"Modifie un contact client. Confirmation requise.",parametersJsonSchema:{type:"object",properties:{client_id:{type:"integer"},contact_id:{type:"integer"},nom:{type:"string"},fonction:{type:"string"},email:{type:"string"},telephone:{type:"string"},destinataire_rapport:{type:"boolean"}},required:["client_id","contact_id","nom"]}},{name:"delete_client_contact",description:"Supprime un contact client. Confirmation obligatoire.",parametersJsonSchema:{type:"object",properties:{client_id:{type:"integer"},contact_id:{type:"integer"}},required:["client_id","contact_id"]}},{name:"update_client",description:"Modifie un client existant.",parametersJsonSchema:addId(clientSchema)},{name:"delete_client",description:"Supprime un client et ses données liées. Confirmation obligatoire.",parametersJsonSchema:idSchema},{name:"create_equipment",description:"Crée une machine liée à un client.",parametersJsonSchema:equipmentSchema},{name:"update_equipment",description:"Modifie une machine ou son association client.",parametersJsonSchema:addId(equipmentSchema)},{name:"delete_equipment",description:"Supprime une machine. Confirmation obligatoire.",parametersJsonSchema:idSchema},{name:"create_report",description:"Crée un rapport avec la numérotation annuelle et les validations de l'application.",parametersJsonSchema:reportSchema},{name:"update_report",description:"Modifie partiellement une intervention existante. Fournir uniquement les champs à modifier, avec id obligatoire. La modification attend toujours une confirmation explicite. Les permissions, le verrouillage et la version sont revérifiés par la route métier au moment de l'exécution.",parametersJsonSchema:reportUpdateSchema},{name:"send_report",description:"Envoie un rapport à des destinataires enregistrés. Confirmation obligatoire. Fournir id et recipients.",parametersJsonSchema:{type:"object",properties:{id:{type:"integer"},recipients:{type:"array",items:{type:"string"}},free_recipients:{type:"array",items:{type:"string"}},connection_id:{type:"integer"},subject:{type:"string"},message:{type:"string"}},required:["id","recipients"]}},
{name:"delete_report",description:"Supprime un rapport selon les permissions métier. Confirmation obligatoire.",parametersJsonSchema:idSchema},
{name:"export_report_pdf",description:"Génère le PDF réel du rapport accessible et fournit son chemin de téléchargement. Consulte get_intervention avant l’export pour vérifier le bon rapport et son modèle. L’export est en lecture seule et respecte les permissions de la route métier.",parametersJsonSchema:idSchema},
{name:"create_report_template",description:"Crée un modèle de rapport. Réservé aux administrateurs.",parametersJsonSchema:templateSchema},
{name:"update_report_template",description:"Modifie un modèle de rapport. Réservé aux administrateurs.",parametersJsonSchema:addId(templateSchema)},
{name:"delete_report_template",description:"Supprime un modèle de rapport. Confirmation obligatoire.",parametersJsonSchema:idSchema},{name:"create_commercial_document",description:"Enregistre un devis, une facture ou un avoir dans le module de documents commerciaux. Le document est un enregistrement interne, pas une certification de conformité comptable.",parametersJsonSchema:documentSchema},{name:"update_commercial_document",description:"Modifie un document commercial existant.",parametersJsonSchema:addId(documentSchema)},{name:"delete_commercial_document",description:"Supprime un document commercial. Confirmation obligatoire.",parametersJsonSchema:idSchema}
];
