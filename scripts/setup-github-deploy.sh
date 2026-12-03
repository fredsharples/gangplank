#!/usr/bin/env bash
# One-time setup so GitHub Actions can deploy this repo to Firebase without a stored key.
# Creates a deploy service account, trusts GitHub's OIDC tokens from this repo's main branch
# (Workload Identity Federation), and sets the repo variables the workflow reads.
# Needs: gcloud (logged in as a project owner) and gh (logged in to GitHub).
set -euo pipefail

PROJECT=ggferry-board-ob8c
REPO=fredsharples/gangplank
POOL=github
PROVIDER=gangplank
SA_NAME=github-deploy
SA="$SA_NAME@$PROJECT.iam.gserviceaccount.com"

NUMBER=$(gcloud projects describe "$PROJECT" --format='value(projectNumber)')

gcloud services enable iam.googleapis.com iamcredentials.googleapis.com sts.googleapis.com --project "$PROJECT"

gcloud iam service-accounts describe "$SA" --project "$PROJECT" >/dev/null 2>&1 ||
  gcloud iam service-accounts create "$SA_NAME" --project "$PROJECT" --display-name "GitHub Actions deploy"

# What `firebase deploy` needs here: Hosting, 2nd-gen Functions (Cloud Run, Artifact Registry),
# the scheduled function (Cloud Scheduler), its secrets, and Firestore rules.
for ROLE in roles/firebase.admin roles/cloudfunctions.admin roles/run.admin roles/iam.serviceAccountUser \
            roles/cloudscheduler.admin roles/secretmanager.admin roles/artifactregistry.admin \
            roles/serviceusage.serviceUsageConsumer roles/serviceusage.serviceUsageViewer; do
  gcloud projects add-iam-policy-binding "$PROJECT" --member "serviceAccount:$SA" --role "$ROLE" --condition=None --quiet >/dev/null
done

gcloud iam workload-identity-pools describe "$POOL" --project "$PROJECT" --location global >/dev/null 2>&1 ||
  gcloud iam workload-identity-pools create "$POOL" --project "$PROJECT" --location global --display-name "GitHub"

# Only workflow runs from this repo's main branch can use the deploy account.
gcloud iam workload-identity-pools providers describe "$PROVIDER" --project "$PROJECT" --location global --workload-identity-pool "$POOL" >/dev/null 2>&1 ||
  gcloud iam workload-identity-pools providers create-oidc "$PROVIDER" --project "$PROJECT" --location global \
    --workload-identity-pool "$POOL" --display-name "gangplank main" \
    --issuer-uri "https://token.actions.githubusercontent.com" \
    --attribute-mapping "google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.ref=assertion.ref" \
    --attribute-condition "assertion.repository=='$REPO' && assertion.ref=='refs/heads/main'"

gcloud iam service-accounts add-iam-policy-binding "$SA" --project "$PROJECT" --role roles/iam.workloadIdentityUser \
  --member "principalSet://iam.googleapis.com/projects/$NUMBER/locations/global/workloadIdentityPools/$POOL/attribute.repository/$REPO" >/dev/null

gh variable set GCP_WIF_PROVIDER --repo "$REPO" --body "projects/$NUMBER/locations/global/workloadIdentityPools/$POOL/providers/$PROVIDER"
gh variable set GCP_DEPLOY_SA --repo "$REPO" --body "$SA"

echo "Done. Pushes to main now deploy; run it by hand with: gh workflow run 'Test and deploy' --repo $REPO"
