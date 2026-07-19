#!/bin/bash
# Double-cliquez ce fichier pour lancer la plateforme de documents.
cd "$(dirname "$0")"
echo "Démarrage de la plateforme..."
node server.js
