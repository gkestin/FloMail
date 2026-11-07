#!/bin/bash
# FloMail GCP Deployment Script
# Usage: ./deploy.sh

set -e

echo "🚀 FloMail GCP Deployment"
echo "========================="

# Check if .env.local exists
if [ ! -f .env.local ]; then
    echo "❌ Error: .env.local file not found"
    exit 1
fi

# Load environment variables
source .env.local

# Validate required variables
required_vars=(
    "NEXT_PUBLIC_FIREBASE_API_KEY"
    "NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN"
    "NEXT_PUBLIC_FIREBASE_PROJECT_ID"
    "NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET"
    "NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID"
    "NEXT_PUBLIC_FIREBASE_APP_ID"
    "OPENAI_API_KEY"
    "ANTHROPIC_API_KEY"
    "GOOGLE_CLIENT_ID"
    "GOOGLE_CLIENT_SECRET"
)

for var in "${required_vars[@]}"; do
    if [ -z "${!var}" ]; then
        echo "❌ Error: $var is not set in .env.local"
        exit 1
    fi
done

echo "✅ Environment variables validated"

# Set project
gcloud config set project flomail25

echo "☁️ Starting Cloud Build (this may take 3-5 minutes)..."

# Build substitutions string (include TAVILY_API_KEY if set)
SUBSTITUTIONS="_NEXT_PUBLIC_FIREBASE_API_KEY=$NEXT_PUBLIC_FIREBASE_API_KEY,_NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN=$NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN,_NEXT_PUBLIC_FIREBASE_PROJECT_ID=$NEXT_PUBLIC_FIREBASE_PROJECT_ID,_NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET=$NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET,_NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID=$NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID,_NEXT_PUBLIC_FIREBASE_APP_ID=$NEXT_PUBLIC_FIREBASE_APP_ID,_OPENAI_API_KEY=$OPENAI_API_KEY,_ANTHROPIC_API_KEY=$ANTHROPIC_API_KEY,_GOOGLE_CLIENT_ID=$GOOGLE_CLIENT_ID,_GOOGLE_CLIENT_SECRET=$GOOGLE_CLIENT_SECRET"

# Add optional TAVILY_API_KEY if set
if [ -n "$TAVILY_API_KEY" ]; then
    SUBSTITUTIONS="$SUBSTITUTIONS,_TAVILY_API_KEY=$TAVILY_API_KEY"
    echo "✅ TAVILY_API_KEY found - web search enabled"
else
    echo "⚠️  TAVILY_API_KEY not set - web search will be disabled"
fi

# Add optional ELEVENLABS_API_KEY if set
if [ -n "$ELEVENLABS_API_KEY" ]; then
    SUBSTITUTIONS="$SUBSTITUTIONS,_ELEVENLABS_API_KEY=$ELEVENLABS_API_KEY"
    echo "✅ ELEVENLABS_API_KEY found - voice mode enabled"
else
    echo "⚠️  ELEVENLABS_API_KEY not set - voice mode will be disabled"
fi

# v2 server-side vars (cron, voice custom-LLM, Gmail push, agent). Optional:
# warn when missing, never fail -- the matching feature is simply off.
# See docs/runbook/cron.md.
optional_vars=(
    "CRON_SECRET:/api/cron/process will reject every call (snooze wake, pending sends stay client-only)"
    "ELEVENLABS_CUSTOM_LLM_SECRET:ElevenLabs custom-LLM endpoint (/api/agent/llm) will reject calls"
    "PUBSUB_VERIFICATION_TOKEN:Gmail Pub/Sub push (/api/gmail/push) will reject calls"
    "PUBLIC_BASE_URL:callbacks that need the public URL will fall back to the request host"
    "GCP_PROJECT:defaults to the Firebase project id where needed"
    "GMAIL_PUBSUB_TOPIC:Gmail watch (new-mail notifications) will be disabled"
)

for entry in "${optional_vars[@]}"; do
    var="${entry%%:*}"
    note="${entry#*:}"
    if [ -n "${!var}" ]; then
        SUBSTITUTIONS="$SUBSTITUTIONS,_${var}=${!var}"
        echo "✅ $var found"
    else
        echo "⚠️  $var not set - $note"
    fi
done

# Run Cloud Build with substitutions
gcloud builds submit \
  --config=cloudbuild.yaml \
  --substitutions="$SUBSTITUTIONS"

# Get the service URL
echo ""
echo "✅ Deployment complete!"
echo ""
echo "🌐 Your app is live at:"
gcloud run services describe flomail --region us-central1 --format="value(status.url)"
echo ""
echo "ℹ️  First deploy of the v2 background jobs? Follow docs/runbook/cron.md:"
echo "   grant roles/datastore.user to the Cloud Run service account, deploy the"
echo "   Firestore indexes, and create the every-minute Cloud Scheduler job."
