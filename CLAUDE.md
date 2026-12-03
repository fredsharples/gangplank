# Gangplank

Golden Gate Ferry board: Firebase Hosting (`public/`) plus Cloud Functions (`functions/`). See README.md.

- Edit `public/index.src.html`, never `public/index.html` directly. Then run `node scripts/build-html.js`, which rebuilds `index.html` with Leaflet's CSS inlined, and commit both files. CI fails if they're out of step.
- Run the function tests with `cd functions && npm ci && npm test`.
- Don't run `firebase deploy` yourself. Merging to `main` (or pushing to it) runs `.github/workflows/deploy.yml`, which tests and then deploys Hosting, Functions and Firestore rules.
- `functions/.env` is not in git. CI writes it from `functions/.env.example`, overriding any setting that has a repo variable of the same name (e.g. `NWS_CONTACT`, `GATE_OVERRIDES`). Put new non-secret settings in `.env.example`; API keys live in Secret Manager.
