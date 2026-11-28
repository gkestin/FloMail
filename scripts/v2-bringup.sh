#!/usr/bin/env bash
# FloMail v2 bring-up: everything that needs YOUR Google/GitHub credentials, in one go.
# Idempotent — safe to re-run. See docs/RUNBOOK.md for what each step is for.
#
#   ./scripts/v2-bringup.sh              # push, IAM, rules+indexes, deploy, scheduler, verify
#   ./scripts/v2-bringup.sh --with-push  # also set up Gmail Pub/Sub push (new-mail alerts)
#   ./scripts/v2-bringup.sh --no-deploy  # everything except the Cloud Build deploy
#
set -uo pipefail
cd "$(dirname "$0")/.."

PROJECT="${GCP_PROJECT_OVERRIDE:-flomail25}"
REGION="us-central1"
SERVICE="flomail"
WITH_PUSH=0; NO_DEPLOY=0
for a in "$@"; do case "$a" in --with-push) WITH_PUSH=1;; --no-deploy) NO_DEPLOY=1;; esac; done

bold() { printf '\n\033[1m== %s ==\033[0m\n' "$*"; }
ok()   { printf '   ✅ %s\n' "$*"; }
warn() { printf '   ⚠️  %s\n' "$*"; }
die()  { printf '\n   ❌ %s\n' "$*"; exit 1; }

# ---------------------------------------------------------------- 0. checks
bold "0. Preconditions"
[ -f .env.local ] || die ".env.local missing"
set -a; # shellcheck disable=SC1091
source .env.local; set +a
for v in CRON_SECRET PUBLIC_BASE_URL; do
  [ -n "${!v:-}" ] || die "$v missing from .env.local (see docs/RUNBOOK.md §5)"
done
ok ".env.local has the v2 secrets"
[ -n "${DEEPGRAM_API_KEY:-}" ] && ok "DEEPGRAM_API_KEY found - live dictation + Aura voices" || warn "DEEPGRAM_API_KEY not set - voice falls back to ElevenLabs Scribe / the browser"
[ -n "${ELEVENLABS_API_KEY:-}" ] && ok "ELEVENLABS_API_KEY found - ElevenLabs voices" || warn "ELEVENLABS_API_KEY not set - voice output uses Deepgram / the system voice"

command -v gcloud >/dev/null || die "gcloud not installed: https://cloud.google.com/sdk/docs/install"
ACCT="$(gcloud auth list --filter=status:ACTIVE --format='value(account)' 2>/dev/null | head -1)"
if [ -z "$ACCT" ]; then
  warn "gcloud is not signed in — opening the login flow"
  gcloud auth login || die "gcloud login failed"
  ACCT="$(gcloud auth list --filter=status:ACTIVE --format='value(account)' | head -1)"
fi
gcloud config set project "$PROJECT" >/dev/null 2>&1
ok "gcloud: $ACCT, project $PROJECT"

BRANCH="$(git branch --show-current)"
[ "$BRANCH" = "v2-overhaul" ] || warn "you are on '$BRANCH', not v2-overhaul"

# ---------------------------------------------------------------- 1. push
bold "1. Push branch to GitHub"
if git push -u origin "$BRANCH" 2>&1 | tail -2; then ok "pushed $BRANCH"; else warn "push failed (check GitHub credentials) — continuing"; fi

# ---------------------------------------------------------------- 2. APIs
bold "2. Enable APIs"
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com \
  cloudscheduler.googleapis.com firestore.googleapis.com firebaserules.googleapis.com \
  $([ $WITH_PUSH = 1 ] && echo pubsub.googleapis.com gmail.googleapis.com) --quiet \
  && ok "APIs enabled" || warn "enabling APIs reported an error (often already enabled)"

# ---------------------------------------------------------------- 3. IAM
bold "3. Firestore access for the Cloud Run service account"
SA="$(gcloud run services describe "$SERVICE" --region "$REGION" --format='value(spec.template.spec.serviceAccountName)' 2>/dev/null || true)"
if [ -z "$SA" ]; then
  PN="$(gcloud projects describe "$PROJECT" --format='value(projectNumber)')"
  SA="${PN}-compute@developer.gserviceaccount.com"
fi
gcloud projects add-iam-policy-binding "$PROJECT" --member="serviceAccount:$SA" --role="roles/datastore.user" --quiet >/dev/null \
  && ok "$SA has roles/datastore.user" || die "could not grant roles/datastore.user to $SA"

# ---------------------------------------------------------------- 4. rules + indexes
bold "4. Firestore rules and indexes"
FB="npx --yes firebase-tools@latest"
# A cached Firebase login can be stale (401 on deploy), so probe with a real call.
if ! $FB projects:list --json >/dev/null 2>&1; then
  warn "Firebase CLI not signed in (or token expired) — opening the login flow"
  $FB login --reauth || die "firebase login failed"
fi
$FB deploy --only firestore:rules,firestore:indexes --project "$PROJECT" --non-interactive \
  && ok "rules + indexes deployed" || die "firebase deploy failed"

# ---------------------------------------------------------------- 5. deploy
if [ $NO_DEPLOY = 1 ]; then
  bold "5. Deploy — skipped (--no-deploy)"
else
  bold "5. Deploy to Cloud Run (Cloud Build, ~5 min)"
  ./deploy.sh || die "deploy.sh failed"
fi
URL="$(gcloud run services describe "$SERVICE" --region "$REGION" --format='value(status.url)')"
[ -n "$URL" ] || die "could not read the Cloud Run URL"
ok "service URL: $URL"
[ "$URL" = "${PUBLIC_BASE_URL%/}" ] || warn "PUBLIC_BASE_URL ($PUBLIC_BASE_URL) differs from the service URL ($URL)"

# ---------------------------------------------------------------- 6. scheduler
bold "6. Cloud Scheduler: /api/cron/process every minute"
JOB="flomail-cron-process"
COMMON=(--location "$REGION" --schedule="* * * * *" --time-zone="Etc/UTC" \
  --uri="$URL/api/cron/process" --http-method=POST \
  --headers="x-cron-secret=$CRON_SECRET,Content-Type=application/json" \
  --message-body='{}' --attempt-deadline=60s)
if gcloud scheduler jobs describe "$JOB" --location "$REGION" >/dev/null 2>&1; then
  gcloud scheduler jobs update http "$JOB" "${COMMON[@]}" --quiet >/dev/null && ok "scheduler job updated"
else
  gcloud scheduler jobs create http "$JOB" "${COMMON[@]}" --quiet >/dev/null && ok "scheduler job created"
fi

# ---------------------------------------------------------------- 7. verify
bold "7. Verify"
code_bad="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$URL/api/cron/process")"
code_ok="$(curl -s -o /tmp/flomail-cron.json -w '%{http_code}' -X POST -H "x-cron-secret: $CRON_SECRET" "$URL/api/cron/process")"
[ "$code_bad" = "401" ] && ok "cron rejects calls without the secret (401)" || warn "expected 401 without secret, got $code_bad"
if [ "$code_ok" = "200" ]; then ok "cron runs with the secret: $(cat /tmp/flomail-cron.json | head -c 300)"; else warn "cron with secret returned $code_ok: $(cat /tmp/flomail-cron.json | head -c 300)"; fi

# ---------------------------------------------------------------- 8. optional push
if [ $WITH_PUSH = 1 ]; then
  bold "8. Gmail Pub/Sub push (new-mail alerts)"
  TOPIC="${GMAIL_PUBSUB_TOPIC:-gmail-push}"
  [ -n "${PUBSUB_VERIFICATION_TOKEN:-}" ] || die "PUBSUB_VERIFICATION_TOKEN missing from .env.local"
  gcloud pubsub topics describe "$TOPIC" >/dev/null 2>&1 || gcloud pubsub topics create "$TOPIC" --quiet
  gcloud pubsub topics add-iam-policy-binding "$TOPIC" --member="serviceAccount:gmail-api-push@system.gserviceaccount.com" --role="roles/pubsub.publisher" --quiet >/dev/null
  SUB="${TOPIC}-flomail-push"
  if ! gcloud pubsub subscriptions describe "$SUB" >/dev/null 2>&1; then
    gcloud pubsub subscriptions create "$SUB" --topic "$TOPIC" --push-endpoint="$URL/api/gmail/push?token=$PUBSUB_VERIFICATION_TOKEN" --ack-deadline=30 --quiet >/dev/null
  fi
  ok "topic $TOPIC → push subscription $SUB"
  warn "the app registers the Gmail watch itself on next sign-in; check Cloud Run logs for [gmail-watch]"
fi

bold "Done"
cat <<EOF
   Next, in the app ($URL):
   1. Reload once with Agent v2 OFF — confirm read-aloud / voice settings look right.
   2. Settings → Agent v2 → ON. Try: "summarize", "reply saying I'll be there", "send it", "undo",
      "archive", "next", "what needs me?", "archive all the newsletters".
   3. Voice mode: speak and watch your words appear live. Settings -> Voice picks the recognizer and voice;
      Settings -> Agent activity shows per-turn timings. See docs/VOICE-V3.md.
EOF
