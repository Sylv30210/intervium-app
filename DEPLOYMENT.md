# Déploiement d'Intervium

## Variables de production

Obligatoires :

- `NODE_ENV=production`
- `DATABASE_URL` : URL Neon poolée (hôte contenant `-pooler`)
- `MIGRATION_DATABASE_URL` : URL Neon directe, utilisée au démarrage pour les migrations
- `JWT_SECRET` : secret aléatoire long ; ne jamais le versionner

Gérées ou facultatives :

- `PORT` : injecté automatiquement par Render ; `5000` par défaut en local
- `DB_POOL_MAX=10`
- `STORAGE_DRIVER=cloudinary` sur Render
- `CLOUDINARY_URL` : URL secrète fournie par Cloudinary
- `UPLOADS_DIRECTORY` : uniquement pour le stockage local en développement
- `FRONTEND_ORIGIN` : seulement si le frontend est hébergé sur un autre domaine ; plusieurs origines peuvent être séparées par des virgules
- `DB_SSL` et `DB_SSL_REJECT_UNAUTHORIZED` : uniquement pour une configuration PostgreSQL sans paramètres SSL dans l'URL

`SESSION_SECRET` n'est pas utilisé : Intervium signe ses cookies de session JWT avec
`JWT_SECRET`.

## Neon

1. Créer un projet et une base dans la région la plus proche de Render.
2. Copier l'URL **poolée** dans `DATABASE_URL`.
3. Copier l'URL **directe** dans `MIGRATION_DATABASE_URL`.
4. Conserver les paramètres SSL fournis par Neon dans les deux URL.
5. Ne pas lancer `schema.sql` manuellement : `npm start` applique automatiquement les migrations numérotées.

## Render avec Blueprint

1. Pousser le projet dans un dépôt GitHub ou GitLab privé.
2. Dans Render, choisir **New > Blueprint** et sélectionner le dépôt.
3. Render détecte `render.yaml`. Renseigner les deux URL Neon lorsqu'elles sont demandées.
4. Renseigner `CLOUDINARY_URL` avec la valeur secrète du tableau de bord Cloudinary.
5. Laisser Render générer `JWT_SECRET`.
6. Créer le service. Le serveur applique les migrations avant d'écouter les connexions.
7. Vérifier `https://<service>.onrender.com/api/health`, puis créer le premier compte ADMIN.

Le Blueprint utilise le plan gratuit et envoie photos, signatures et logos vers
Cloudinary. Aucun média utilisateur ne dépend donc du système de fichiers éphémère
de Render.

## Premier déploiement staging sur Render

Le service `intervium-staging` est épinglé à la branche `dev` et son déploiement
automatique est désactivé jusqu’à vérification manuelle de sa configuration. Il doit
utiliser des valeurs propres au staging dans Render, jamais celles de `intervium` :

- Créer un projet/base Neon de test. Utiliser son URL poolée dans `DATABASE_URL` et
  son URL directe dans `MIGRATION_DATABASE_URL`; les deux doivent viser ce même
  environnement de test, distinct de la production.
- Laisser Render générer `JWT_SECRET` pour le service staging. Fournir des clés
  distinctes de production pour `TOTP_ENCRYPTION_KEY`,
  `EMAIL_CREDENTIALS_ENCRYPTION_KEY`, `GOOGLE_TOKEN_ENCRYPTION_KEY` si utilisé, et
  des identifiants Cloudinary/Sentry/OAuth réservés au staging.
- `EMAIL_SENDING_ENABLED=false` bloque l’envoi par Gmail, Microsoft et SMTP.
  `GMAIL_SENDING_ENABLED=false` désactive en plus l’intégration Gmail. Les tests de
  connexion SMTP ne livrent pas de message, mais peuvent joindre le serveur configuré.
- Copier l’URL publique réellement affichée pour `intervium-staging` dans Render.
  Pour utiliser l’interface servie par Render, définir `APP_URL` et
  `FRONTEND_ORIGIN` sur cette URL sans chemin. Les callbacks OAuth, s’ils sont
  testés, doivent pointer vers cette même origine Render :
  `GOOGLE_REDIRECT_URI=https://<URL-staging>/api/google/callback` et
  `MICROSOFT_REDIRECT_URI=https://<URL-staging>/api/email-connections/microsoft/callback`.
- Ne pas utiliser un Deploy Preview Netlify sans lui configurer un proxy vers le
  staging : le `netlify.toml` versionné cible actuellement le backend de production.

Après avoir vérifié manuellement les valeurs et leur séparation, créer ou synchroniser
le Blueprint dans Render puis lancer manuellement le déploiement staging depuis `dev`. Vérifier
`https://<URL-staging>/api/health` et tester la connexion sans déclencher l’envoi d’un
rapport.

### Vérification réseau de `trust proxy` et `X-Forwarded-For`

Cette vérification nécessite un diagnostic temporaire dans le staging uniquement.
Écrire dans les logs Render, sans les renvoyer dans une réponse HTTP, le
`req.socket.remoteAddress`, l’en-tête `X-Forwarded-For`, `req.ip` et `req.ips`.
Faire des requêtes contrôlées :

1. Directement vers `https://<URL-staging>/api/health`, noter l’IP publique connue
   du poste client et les quatre valeurs journalisées.
2. Envoyer la même requête avec un `X-Forwarded-For` de test réservé à la
   documentation, par exemple `198.51.100.77`; vérifier que Render ne le fait pas
   apparaître comme l’IP client de confiance.
3. Si un frontend Netlify staging est créé, faire le même essai via son proxy vers
   le backend staging et comparer les résultats. Le proxy de production dans
   `netlify.toml` ne doit pas servir à cet essai.
4. N’actualiser `trust proxy` que d’après ces observations et la topologie confirmée
   de Render. Retirer le diagnostic temporaire après le test; ne jamais y journaliser
   les cookies, corps de requête ou identifiants utilisateur.

## Fly.io (alternative)

1. Modifier le nom `app` de `fly.toml` pour qu'il soit unique.
2. Exécuter `fly volumes create intervium_data --region cdg --size 1`.
3. Ajouter les secrets :
   `fly secrets set DATABASE_URL="..." MIGRATION_DATABASE_URL="..." JWT_SECRET="..."`.
4. Exécuter `fly deploy`.
