#!/bin/bash
# Double-cliquez ce fichier pour lancer la plateforme de documents.
cd "$(dirname "$0")"

# Sert en priorité le dossier "Document digital" de Google Drive (s'il existe),
# sinon le dossier parent local. Aucune adresse e-mail écrite en dur.
DRIVE_DOCS=""
for base in "$HOME/Library/CloudStorage/"GoogleDrive-*; do
  for mydrive in "$base/Mon Drive" "$base/My Drive"; do
    if [ -d "$mydrive/Document digital" ]; then
      DRIVE_DOCS="$mydrive/Document digital"
      break 2
    fi
  done
done

if [ -n "$DRIVE_DOCS" ]; then
  export DOCS_ROOT="$DRIVE_DOCS"
  echo "Documents servis depuis Google Drive :"
  echo "  $DOCS_ROOT"
else
  echo "Documents servis depuis le dossier local."
fi

echo "Démarrage de la plateforme..."
node server.js
