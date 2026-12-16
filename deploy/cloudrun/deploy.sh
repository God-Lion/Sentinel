#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Google Cloud Run Deployment Script
# Builds container via Cloud Build and deploys to Cloud Run with Knative service
# ==============================================================================

PROJECT_ID="${GCP_PROJECT_ID:-$(gcloud config get-value project 2>/dev/null || echo "")}"
REGION="${GCP_REGION:-us-central1}"
SERVICE_NAME="agent-pipeline"
IMAGE_TAG="gcr.io/${PROJECT_ID}/${SERVICE_NAME}:latest"

if [ -z "$PROJECT_ID" ]; then
  echo "Error: GCP_PROJECT_ID is not set and no active gcloud project found."
  echo "Usage: GCP_PROJECT_ID=my-project ./deploy.sh"
  exit 1
fi

echo "🚀 Deploying ${SERVICE_NAME} to Google Cloud Run..."
echo "Project: ${PROJECT_ID}"
echo "Region:  ${REGION}"
echo "Image:   ${IMAGE_TAG}"

# 1. Build and push image using Cloud Build
echo "📦 Building container image with Google Cloud Build..."
gcloud builds submit \
  --project="${PROJECT_ID}" \
  --tag="${IMAGE_TAG}" \
  --config=- <<EOF
steps:
- name: 'gcr.io/cloud-builders/docker'
  args: ['build', '-t', '${IMAGE_TAG}', '-f', 'docker/Dockerfile', '.']
images:
- '${IMAGE_TAG}'
EOF

# 2. Deploy service definition
echo "🚢 Deploying service to Cloud Run..."
sed -e "s|PROJECT_ID|${PROJECT_ID}|g" deploy/cloudrun/service.yaml | \
gcloud run services replace - \
  --project="${PROJECT_ID}" \
  --region="${REGION}"

echo "✅ Deployment completed successfully!"
gcloud run services describe "${SERVICE_NAME}" --project="${PROJECT_ID}" --region="${REGION}" --format="value(status.url)"
