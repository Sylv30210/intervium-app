# Sauvegardes chiffrées Intervium

Le workflow `.github/workflows/database-backup.yml` prépare une sauvegarde quotidienne chiffrée, vérifie son intégrité avec `pg_restore --list`, puis l'envoie dans un bucket S3 privé.

## Configuration requise

Dans les paramètres GitHub du dépôt, ajouter les secrets :

- `BACKUP_DATABASE_URL` : URL PostgreSQL d'un rôle dédié à la sauvegarde, avec les droits de lecture nécessaires à `pg_dump`.
- `BACKUP_ENCRYPTION_KEY` : clé aléatoire de 32 octets, encodée en hexadécimal (64 caractères) ou en Base64.
- `BACKUP_AWS_ROLE_ARN` : rôle IAM assumable par GitHub Actions via OIDC.

Ajouter les variables de dépôt :

- `BACKUP_AWS_REGION` : région AWS du bucket.
- `BACKUP_S3_BUCKET` : nom du bucket privé.

## Sécurité du bucket et du rôle AWS

- Activer le blocage de tout accès public.
- Activer le versioning et le chiffrement côté serveur.
- Configurer une règle Lifecycle pour conserver les sauvegardes selon la politique de rétention souhaitée (par exemple 30 à 90 jours).
- Limiter le rôle IAM au préfixe `intervium/*` du bucket. Le workflow a besoin de `s3:PutObject` et `s3:GetObject` sur ce préfixe pour envoyer le fichier et vérifier sa présence.
- Restreindre la confiance OIDC au dépôt `Sylv30210/intervium-app` et à la branche `main`.

Le fichier est déjà chiffré en AES-256-GCM avant son envoi. Le chiffrement S3 ajoute une seconde protection. Ne stocker la clé de déchiffrement ni dans le dépôt, ni dans le bucket.

## Validation avant confirmation

1. Configurer les secrets et variables ci-dessus.
2. Lancer manuellement le workflow « Encrypted database backup ».
3. Vérifier que le job crée, vérifie et envoie bien le fichier.
4. Effectuer un exercice de restauration dans une base isolée et vérifier les données restaurées.
5. Seulement après ces étapes, passer `NEON_BACKUPS_CONFIRMED` à `true` dans la configuration de production.

La configuration actuelle conserve volontairement `NEON_BACKUPS_CONFIRMED=false` tant que ces vérifications externes n'ont pas été réalisées.
