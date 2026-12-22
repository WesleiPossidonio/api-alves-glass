#!/usr/bin/env bash
# Executed only by the authorized operator, from the repository root on the approved target.
set -euo pipefail
action=${1:-}
receipt=${HOMOLOGATION_RELEASE_RECEIPT:-}
[[ -n "$receipt" && -f "$receipt" ]] || { echo 'protected receipt required' >&2; exit 1; }
[[ "$action" =~ ^(preflight|migration|deploy|rollback)$ ]] || { echo 'invalid action' >&2; exit 1; }
node deploy/homologation/release-gate.mjs "$action" "$receipt"
test "$(git rev-parse HEAD)" = "$(node -p "JSON.parse(require('node:fs').readFileSync(process.env.HOMOLOGATION_RELEASE_RECEIPT)).sourceCommit")" || { echo 'source commit mismatch' >&2; exit 1; }
[[ ${HOMOLOGATION_RELEASE_EXECUTE:-no} == yes ]] || { echo 'DRY RUN: no Docker action; execution requires separate operator opt-in' >&2; exit 0; }
[[ -z "$(git status --porcelain)" ]] || { echo 'dirty checkout refused' >&2; exit 1; }

compose=(docker compose -f deploy/homologation/compose.yml)
jobs=(docker compose -f deploy/homologation/compose.yml -f deploy/homologation/compose.jobs.yml)
"${jobs[@]}" config --quiet # Never print the rendered configuration or secrets.
base_config=$(mktemp)
jobs_config=$(mktemp)
trap 'rm -f -- "$base_config" "$jobs_config"' EXIT
chmod 600 "$base_config" "$jobs_config"
"${compose[@]}" config --format json > "$base_config"
docker compose -f deploy/homologation/compose.yml -f deploy/homologation/compose.jobs.yml --profile manual-migration --profile manual-bootstrap config --format json > "$jobs_config"
node deploy/homologation/check-compose.mjs "$base_config" "$jobs_config"

case "$action" in
  preflight)
    # No database service started. Pulling is intentionally excluded from this preflight.
    for image in "$HOMOLOGATION_RUNTIME_IMAGE" "$HOMOLOGATION_MIGRATIONS_IMAGE" "$HOMOLOGATION_BOOTSTRAP_IMAGE"; do
      docker image inspect "$image" --format '{{.Os}}/{{.Architecture}}' | grep -Fx "$(node -p "JSON.parse(require('node:fs').readFileSync(process.env.HOMOLOGATION_RELEASE_RECEIPT)).platform")" >/dev/null
    done
    "${jobs[@]}" run --pull never --rm --no-deps migrations node src/operations/migrate.js status
    ;;
  migration)
    [[ ${HOMOLOGATION_MIGRATION_APPROVED:-no} == yes ]] || exit 1
    "${jobs[@]}" run --pull never --rm --no-deps migrations node src/operations/migrate.js status
    "${jobs[@]}" run --pull never --rm --no-deps migrations node src/operations/migrate.js migrate
    "${jobs[@]}" run --pull never --rm --no-deps migrations node src/operations/migrate.js status
    ;;
  deploy)
    "${compose[@]}" up -d --pull never --no-deps api inventory-outbox inventory-consumer service-orders-outbox service-orders-consumer
    "${compose[@]}" exec -T api node src/operations/probe.js api ready
    for role in inventory-outbox inventory-consumer service-orders-outbox service-orders-consumer; do
      "${compose[@]}" exec -T "$role" node src/operations/probe.js "$role" live
    done
    ;;
  rollback)
    # Compatibility and approval checked above. No schema undo, volume deletion or restore.
    previous=$(node -p "JSON.parse(require('node:fs').readFileSync(process.env.HOMOLOGATION_RELEASE_RECEIPT)).previousRuntime")
    docker image inspect "$previous" --format '{{.Os}}/{{.Architecture}}' >/dev/null
    HOMOLOGATION_RUNTIME_IMAGE="$previous" "${compose[@]}" up -d --pull never --no-deps api inventory-outbox inventory-consumer service-orders-outbox service-orders-consumer
    HOMOLOGATION_RUNTIME_IMAGE="$previous" "${compose[@]}" exec -T api node src/operations/probe.js api ready
    ;;
esac