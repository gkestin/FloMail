#!/bin/bash
# FloMail GCP Deployment Script
# Usage: ./deploy.sh

set -e

echo "🚀 FloMail GCP Deployment"
echo "========================="

# The env file (FLOMAIL_ENV_FILE overrides .env.local, e.g. for a dry run)
ENV_FILE="${FLOMAIL_ENV_FILE:-.env.local}"
if [ ! -f "$ENV_FILE" ]; then
    echo "❌ Error: $ENV_FILE file not found"
    exit 1
fi

# Load environment variables
source "$ENV_FILE"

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

# Speech vendors for voice mode (voice v3, docs/VOICE-V3.md). Both optional and
# independent: the server mints short-lived tokens from whichever key is set and
# the client falls back automatically (ElevenLabs <-> Deepgram -> browser voice).
if [ -n "$ELEVENLABS_API_KEY" ]; then
    SUBSTITUTIONS="$SUBSTITUTIONS,_ELEVENLABS_API_KEY=$ELEVENLABS_API_KEY"
    echo "✅ ELEVENLABS_API_KEY found - ElevenLabs speech (TTS with exact captions, Scribe STT)"
else
    echo "⚠️  ELEVENLABS_API_KEY not set - no ElevenLabs voices / Scribe"
fi

if [ -n "$DEEPGRAM_API_KEY" ]; then
    SUBSTITUTIONS="$SUBSTITUTIONS,_DEEPGRAM_API_KEY=$DEEPGRAM_API_KEY"
    echo "✅ DEEPGRAM_API_KEY found - Deepgram speech (Flux STT, Aura TTS, push-to-talk transcription)"
else
    echo "⚠️  DEEPGRAM_API_KEY not set - no Deepgram Flux / Aura (voice mode uses ElevenLabs or the browser's built-in speech)"
fi

if [ -z "$ELEVENLABS_API_KEY" ] && [ -z "$DEEPGRAM_API_KEY" ]; then
    echo "⚠️  No speech vendor key set - voice mode will only have the browser's built-in speech"
fi

# The voice model's tool set (scripts/voice/README.md): the bring-up's bake-off decision
# (FLOMAIL_TOOLSET_VOICE, scripts/v2-bringup.sh) wins; else TOOLSET_VOICE from the env file;
# else v1 — the safe choice for a deploy that did not run the bake-off.
DEPLOY_TOOLSET_VOICE="${FLOMAIL_TOOLSET_VOICE:-${TOOLSET_VOICE:-v1}}"
case "$DEPLOY_TOOLSET_VOICE" in
    v1|v2) ;;
    *) echo "❌ Error: TOOLSET_VOICE must be v1 or v2 (got '$DEPLOY_TOOLSET_VOICE')"; exit 1 ;;
esac
SUBSTITUTIONS="$SUBSTITUTIONS,_TOOLSET_VOICE=$DEPLOY_TOOLSET_VOICE"
echo "✅ TOOLSET_VOICE=$DEPLOY_TOOLSET_VOICE (voice tool set)"
# Text stays v1 unless TOOLSET_TEXT=v2 is set explicitly.
if [ "${TOOLSET_TEXT:-}" = "v2" ]; then
    SUBSTITUTIONS="$SUBSTITUTIONS,_TOOLSET_TEXT=v2"
    echo "✅ TOOLSET_TEXT=v2 (text tool set)"
fi

# Optional allowlist for voice mode (who may mint speech tokens). Commas become
# semicolons: gcloud splits --substitutions / --set-env-vars on commas.
if [ -n "$VOICE_ALLOWED_EMAILS" ]; then
    SUBSTITUTIONS="$SUBSTITUTIONS,_VOICE_ALLOWED_EMAILS=${VOICE_ALLOWED_EMAILS//,/;}"
    echo "✅ VOICE_ALLOWED_EMAILS found - voice mode limited to those accounts"
fi

# Server-side vars (cron, Gmail push). Optional: warn when missing, never
# fail -- the matching feature is simply off. See docs/runbook/cron.md.
optional_vars=(
    "CRON_SECRET:/api/cron/process will reject every call (snooze wake, pending sends stay client-only)"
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
