# Migration des médias Cloudinary vers le mode authentifié

Cette migration protège les photos, signatures et logos déjà présents dans Cloudinary. Elle renomme les médias du préfixe `intervium/` en livraison `authenticated`, puis met à jour les URL enregistrées dans PostgreSQL.

## Ordre impératif

1. Déployer d'abord une version du backend contenant `storage.js` et `pdf.js` mis à jour. Cette version sait lire les médias authentifiés et les anciennes URL pendant la transition.
2. Dans le Shell du service backend Render, lancer d'abord la simulation :
   `cd Backend && npm run migrate:cloudinary-private`
3. Vérifier que le compte Cloudinary correspond et que le nombre de références en base est cohérent.
4. Si la simulation est correcte, lancer :
   `cd Backend && npm run migrate:cloudinary-private -- --apply`
5. Vérifier les photos, signatures, logos et la génération PDF dans Intervium. Une URL Cloudinary non signée en mode `authenticated` ne doit plus être accessible publiquement.

## Garanties et limites

- Sans `--apply`, le script ne modifie ni Cloudinary ni PostgreSQL.
- Le script vérifie le nom du compte Cloudinary, les références manquantes et les collisions avant de commencer.
- Les médias non référencés sous `intervium/` sont également protégés.
- Les URL SQL sont mises à jour dans une transaction. Si l'opération SQL échoue après le renommage, le backend contient un mécanisme de transition pour retrouver les médias renommés.
- La migration invalide les anciennes URL publiques sur le CDN. Les copies déjà en cache peuvent rester accessibles pendant la propagation de l'invalidation Cloudinary.

Ne lancer `--apply` qu'après le déploiement du backend compatible.
