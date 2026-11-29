#!/usr/bin/env bash
# FloMail v2 bring-up: everything that needs YOUR Google/GitHub credentials, in one go.
# Idempotent — safe to re-run. See docs/RUNBOOK.md for what each step is for.
#
#   ./scripts/v2-bringup.sh                 # push, IAM, rules+indexes, tool-set bake-off, deploy, scheduler, verify
#   ./scripts/v2-bringup.sh --skip-bakeoff  # re-runs: reuse the last bake-off verdict (.flomail-bakeoff.json)
#   ./scripts/v2-bringup.sh --with-push     # also set up Gmail Pub/Sub push (new-mail alerts)
#   ./scripts/v2-bringup.sh --no-deploy     # everything except the bake-off and the Cloud Build deploy
#
# The deploy gate (step 5): the voice tool set ships as v2 only when the bake-off passes on
# this build (scripts/voice/bakeoff-gate.mjs: v1 vs v2 on the corpus, ≤ ~5 min, ≤ ~$1, the
# estimate printed first); a failure — or a bake-off that cannot run — deploys TOOLSET_VOICE=v1
# and says why. The value goes to Cloud Run through deploy.sh / cloudbuild.yaml; .env.local
# is never edited.
#
set -uo pipefail
cd "$(dirname "$0")/.."

PROJECT="${GCP_PROJECT_OVERRIDE:-flomail25}"
REGION="us-central1"
SERVICE="flomail"
ENV_FILE="${FLOMAIL_ENV_FILE:-.env.local}"
INDEX_WAIT_SEC="${INDEX_WAIT_SEC:-600}"
WITH_PUSH=0; NO_DEPLOY=0; SKIP_BAKEOFF=0
for a in "$@"; do case "$a" in --with-push) WITH_PUSH=1;; --no-deploy) NO_DEPLOY=1;; --skip-bakeoff) SKIP_BAKEOFF=1;; *) printf 'unknown option: %s\n' "$a"; exit 2;; esac; done

bold() { printf '\n\033[1m== %s ==\033[0m\n' "$*"; }
ok()   { printf '   ✅ %s\n' "$*"; }
warn() { printf '   ⚠️  %s\n' "$*"; }
die()  { printf '\n   ❌ %s\n' "$*"; exit 1; }

# ---------------------------------------------------------------- 0. checks
bold "0. Preconditions"
[ -f "$ENV_FILE" ] || die "$ENV_FILE missing"
set -a; # shellcheck disable=SC1090
source "$ENV_FILE"; set +a
for v in CRON_SECRET PUBLIC_BASE_URL; do
  [ -n "${!v:-}" ] || die "$v missing from $ENV_FILE (see docs/RUNBOOK.md §5)"
done
ok "$ENV_FILE has the v2 secrets"
[ -n "${DEEPGRAM_API_KEY:-}" ] && ok "DEEPGRAM_API_KEY found - live dictation + Aura voices" || warn "DEEPGRAM_API_KEY not set - voice falls back to ElevenLabs Scribe / the browser"
[ -n "${ELEVENLABS_API_KEY:-}" ] && ok "ELEVENLABS_API_KEY found - ElevenLabs voices" || warn "ELEVENLABS_API_KEY not set - voice output uses Deepgram / the system voice"

command -v gcloud >/dev/null || die "gcloud not installed: https://cloud.google.com/sdk/docs/install"
command -v node >/dev/null || die "node not installed (the bake-off and the Firebase CLI need it)"
# The bake-off imports the app's code: its dependencies must match package-lock.json (a merge can add one).
if npm ls --depth=0 >/dev/null 2>&1; then ok "node_modules matches package-lock.json"; else
  warn "node_modules is out of date — running npm install"
  npm install --no-audit --no-fund >/dev/null 2>&1 || die "npm install failed (run it yourself to see why)"
  ok "dependencies installed"
fi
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

# ---------------------------------------------------------------- 5. the deploy gate: which tool set voice ships with
# (The new indexes build in the background meanwhile; step 6 waits for them.)
deployed_toolset_voice() {
  gcloud run services describe "$SERVICE" --region "$REGION" --format=json 2>/dev/null \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const e=(JSON.parse(s).spec.template.spec.containers[0].env||[]).find(x=>x.name==="TOOLSET_VOICE");process.stdout.write(e?e.value||"":"")}catch{}})'
}
TOOLSET_VOICE_DEPLOY="v1"
if [ $NO_DEPLOY = 1 ]; then
  bold "5. Tool-set bake-off — skipped (--no-deploy: nothing to decide)"
elif [ $SKIP_BAKEOFF = 1 ]; then
  bold "5. Tool-set bake-off — skipped (--skip-bakeoff)"
  if [ -f .flomail-bakeoff.json ]; then
    TOOLSET_VOICE_DEPLOY="$(node -e 'const v=require("./.flomail-bakeoff.json");process.stdout.write(v.toolsetVoice==="v2"?"v2":"v1")')"
    ok "reusing the last verdict: TOOLSET_VOICE=$TOOLSET_VOICE_DEPLOY ($(node -e 'const v=require("./.flomail-bakeoff.json");process.stdout.write(`${v.at}, build ${v.commit||"?"}: ${(v.reasons||[])[0]||""}`)'))"
    [ "$(node -e 'process.stdout.write(require("./.flomail-bakeoff.json").commit||"")')" = "$(git rev-parse --short HEAD 2>/dev/null)" ] \
      || warn "that verdict was for another build — run without --skip-bakeoff to judge this one"
  else
    CURRENT="$(deployed_toolset_voice)"
    if [ "$CURRENT" = "v2" ] || [ "$CURRENT" = "v1" ]; then TOOLSET_VOICE_DEPLOY="$CURRENT"; ok "no earlier verdict: keeping the deployed TOOLSET_VOICE=$CURRENT"
    else warn "no earlier verdict and none deployed: TOOLSET_VOICE=v1 (the safe default)"; fi
  fi
else
  bold "5. Tool-set bake-off (v1 vs v2 on the corpus — decides TOOLSET_VOICE)"
  rm -f .flomail-bakeoff.json
  node scripts/voice/bakeoff-gate.mjs --out .flomail-bakeoff.json --log .flomail-bakeoff.log
  if [ -f .flomail-bakeoff.json ]; then
    TOOLSET_VOICE_DEPLOY="$(node -e 'const v=require("./.flomail-bakeoff.json");process.stdout.write(v.toolsetVoice==="v2"?"v2":"v1")')"
    WHY="$(node -e 'process.stdout.write((require("./.flomail-bakeoff.json").reasons||[]).join("; "))')"
    if [ "$TOOLSET_VOICE_DEPLOY" = "v2" ]; then ok "deploying with TOOLSET_VOICE=v2 — $WHY"; else warn "deploying with TOOLSET_VOICE=v1 — $WHY"; fi
  else
    warn "the bake-off gate crashed (no verdict): deploying with TOOLSET_VOICE=v1"
  fi
fi

# ---------------------------------------------------------------- 6. the new indexes must be READY before the app needs them
bold "6. Firestore indexes READY (the cron backstops query them)"
# group:field — collection-group single-field indexes of firestore.indexes.json the jobs query.
NEEDED="agentSessions:pendingSend.commitAt agentSessions:pendingUnsubscribeDueAt agentSessions:pendingUnsubscribe.commitAt followUps:dueAt snoozedEmails:snoozeUntil"
index_ready() {
  local out
  out="$(gcloud firestore indexes fields describe "${1#*:}" --collection-group="${1%%:*}" --project "$PROJECT" --format=json 2>/dev/null)" || return 1
  printf '%s' "$out" | grep -q '"queryScope": "COLLECTION_GROUP"' || return 1
  ! printf '%s' "$out" | grep -q '"state": "\(CREATING\|NEEDS_REPAIR\)"'
}
waited=0
while :; do
  pending=""
  for f in $NEEDED; do index_ready "$f" || pending="$pending ${f/:/.}"; done
  [ -z "$pending" ] && { ok "all ready:$(printf ' %s' $NEEDED | sed 's/:/./g')"; break; }
  if [ "$waited" -ge "$INDEX_WAIT_SEC" ]; then
    warn "still building after ${INDEX_WAIT_SEC}s:$pending — deploying anyway; until they are READY the matching cron job reports an error each minute (jobs are isolated, nothing else stops). Check: gcloud firestore indexes fields list --project $PROJECT"
    break
  fi
  printf '   … building:%s (%ss)\n' "$pending" "$waited"; sleep 15; waited=$((waited + 15))
done

# ---------------------------------------------------------------- 7. deploy
if [ $NO_DEPLOY = 1 ]; then
  bold "7. Deploy — skipped (--no-deploy)"
else
  bold "7. Deploy to Cloud Run (Cloud Build, ~5 min) with TOOLSET_VOICE=$TOOLSET_VOICE_DEPLOY"
  FLOMAIL_TOOLSET_VOICE="$TOOLSET_VOICE_DEPLOY" FLOMAIL_ENV_FILE="$ENV_FILE" ./deploy.sh || die "deploy.sh failed"
fi
URL="$(gcloud run services describe "$SERVICE" --region "$REGION" --format='value(status.url)')"
[ -n "$URL" ] || die "could not read the Cloud Run URL"
ok "service URL: $URL"
[ "$URL" = "${PUBLIC_BASE_URL%/}" ] || warn "PUBLIC_BASE_URL ($PUBLIC_BASE_URL) differs from the service URL ($URL)"

# ---------------------------------------------------------------- 8. scheduler
bold "8. Cloud Scheduler: /api/cron/process every minute"
# ONE job runs every background job (src/lib/server/jobs/index.ts) — pending sends, pending
# unsubscribes, follow-ups, snoozes, watch renewal, the people index: no new Scheduler job.
JOB="flomail-cron-process"
COMMON=(--location "$REGION" --schedule="* * * * *" --time-zone="Etc/UTC" \
  --uri="$URL/api/cron/process" --http-method=POST \
  --message-body='{}' --attempt-deadline=60s)
HEADERS="x-cron-secret=$CRON_SECRET,Content-Type=application/json"
# gcloud echoes rejected arguments; never let the secret reach the terminal.
mask() { sed "s/$CRON_SECRET/<CRON_SECRET>/g" >&2; }
# `create` takes --headers; `update` takes --update-headers (it rejects --headers).
if gcloud scheduler jobs describe "$JOB" --location "$REGION" >/dev/null 2>&1; then
  { gcloud scheduler jobs update http "$JOB" "${COMMON[@]}" --update-headers="$HEADERS" --quiet >/dev/null 2> >(mask); } \
    && ok "scheduler job updated" || warn "could not update the scheduler job (see above)"
else
  { gcloud scheduler jobs create http "$JOB" "${COMMON[@]}" --headers="$HEADERS" --quiet >/dev/null 2> >(mask); } \
    && ok "scheduler job created" || warn "could not create the scheduler job (see above)"
fi

# ---------------------------------------------------------------- 9. verify
bold "9. Verify"
CRON_OUT="$(mktemp "${TMPDIR:-/tmp}/flomail-cron.XXXXXX")"
code_bad="$(curl -s -o /dev/null -w '%{http_code}' -X POST "$URL/api/cron/process")"
code_ok="$(curl -s -o "$CRON_OUT" -w '%{http_code}' -X POST -H "x-cron-secret: $CRON_SECRET" "$URL/api/cron/process")"
[ "$code_bad" = "401" ] && ok "cron rejects calls without the secret (401)" || warn "expected 401 without secret, got $code_bad"
if [ "$code_ok" = "200" ]; then ok "cron runs with the secret: $(head -c 300 "$CRON_OUT")"; else warn "cron with secret returned $code_ok: $(head -c 300 "$CRON_OUT")"; fi
for j in pending-unsubscribes follow-ups; do
  if grep -q "\"$j\":{\"error\"" "$CRON_OUT"; then warn "cron job $j reported an error (an index still building?): $(grep -o "\"$j\":{[^}]*}" "$CRON_OUT" | head -c 200)"
  elif grep -q "\"$j\"" "$CRON_OUT"; then ok "cron job $j ran"
  else warn "cron job $j missing from the cron answer"; fi
done
rm -f "$CRON_OUT"
if [ $NO_DEPLOY = 0 ]; then
  LIVE="$(deployed_toolset_voice)"
  [ "$LIVE" = "$TOOLSET_VOICE_DEPLOY" ] && ok "Cloud Run has TOOLSET_VOICE=$LIVE" || warn "Cloud Run has TOOLSET_VOICE='$LIVE', expected $TOOLSET_VOICE_DEPLOY"
fi

# ---------------------------------------------------------------- 10. optional push
if [ $WITH_PUSH = 1 ]; then
  bold "10. Gmail Pub/Sub push (new-mail alerts)"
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
   Voice tool set: TOOLSET_VOICE=$TOOLSET_VOICE_DEPLOY$([ $NO_DEPLOY = 1 ] && echo ' (not deployed: --no-deploy)'). Change it without a bake-off:
   FLOMAIL_TOOLSET_VOICE=v1 ./deploy.sh   (or v2; .env.local is not touched)

   Next, in the app ($URL):
   1. Reload once with Agent v2 OFF — confirm read-aloud / voice settings look right.
   2. Settings → Agent v2 → ON. Try: "summarize", "reply saying I'll be there", "send it", "undo",
      "archive", "next", "what needs me?", "archive all the newsletters".
   3. Voice mode: speak and watch your words appear live. Settings -> Voice picks the recognizer and voice;
      Settings -> Agent activity shows per-turn timings. See docs/VOICE-V3.md.
EOF
