#!/usr/bin/env bash
# Refresh the two optional browser renderers outside the app dependency graph.
# Review the output, licenses and viewer tree digest before updating the release allowlist.
set -euo pipefail
cd "$(dirname "$0")/../.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
npm install --prefix "$work" --ignore-scripts --no-audit --no-fund highlight.js@11.11.1 docx-preview@0.3.7 esbuild@0.28.1
cp scripts/evolution/highlight-worker.mjs "$work/worker.mjs"
"$work/node_modules/.bin/esbuild" "$work/worker.mjs" --bundle --minify --outfile=public/cassia-viewer/code.js
cp "$work/node_modules/docx-preview/dist/docx-preview.min.js" public/cassia-viewer/word.js
git hash-object public/cassia-viewer/{word,code}.js
