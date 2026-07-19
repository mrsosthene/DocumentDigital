# Document Digital

Plateforme web locale de consultation et de téléchargement de documents privés.
Navigation dans les dossiers, aperçu des PDF et images, téléchargement d'un
fichier ou d'un dossier entier en ZIP, recherche par nom, accès protégé par mot
de passe. **Aucune dépendance externe** — uniquement les modules intégrés de
Node.js.

## Prérequis

- [Node.js](https://nodejs.org/) 18 ou plus récent (`node -v` pour vérifier).

## Lancer en local

```bash
node server.js
```

Puis ouvrir http://localhost:4321

Sur macOS, il est aussi possible de double-cliquer sur `Démarrer.command`.

## Où sont les documents ?

Le serveur expose le **dossier parent** de ce dépôt (`..`). Les documents ne
font donc **pas** partie du code source : placez vos dossiers de documents à côté
de `_platform`, ils apparaissent automatiquement dans l'interface.

Pour servir un autre emplacement, définir la variable `DOCS_ROOT` :

```bash
DOCS_ROOT="/chemin/vers/mes/documents" node server.js
```

## Mot de passe

Au premier lancement, un mot de passe par défaut (`documents`) est créé et son
hash est stocké dans `config.json` (fichier ignoré par git). Pour le changer :

```bash
node server.js --set-password
```

## Configuration

| Variable    | Défaut                | Description                          |
|-------------|-----------------------|--------------------------------------|
| `PORT`      | `4321`                | Port d'écoute HTTP                   |
| `DOCS_ROOT` | dossier parent (`..`) | Racine des documents à exposer       |

## Sécurité

- Le serveur n'écoute que sur `127.0.0.1` (accès local à la machine).
- Protection contre le *path traversal* : les accès sont confinés à `DOCS_ROOT`.
- Le mot de passe n'est jamais stocké en clair (hash scrypt salé).
