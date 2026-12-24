#!/usr/bin/env bash
# Proposed Tideon extension. Install only after operator review and explicit VPS authorization.
# This file is not invoked by GitHub Actions and does not alter ci-smoke.
set -euo pipefail

readonly TARGET_DIR=/opt/tideon/apps/alves-glass
readonly COMPOSE_PROJECT=alvesglass-homologation
readonly RELEASE_SCRIPT="$TARGET_DIR/deploy/homologation/operator-release.sh"
readonly LOCK_DIR="$TARGET_DIR/.alvesglass-release.lock"

manifest=$(node "$TARGET_DIR/deploy/homologation/promotion-manifest.mjs" deploy alves-glass "$@")
runtime=$(node -e 'const m=JSON.parse(process.argv[1]); console.log(m.images.runtime)' "$manifest")
migrations=$(node -e 'const m=JSON.parse(process.argv[1]); console.log(m.images.migrations)' "$manifest")
bootstrap=$(node -e 'const m=JSON.parse(process.argv[1]); console.log(m.images.bootstrap)' "$manifest")

[[ -d "$TARGET_DIR" && -f "$RELEASE_SCRIPT" ]] || { echo 'alves-glass target is incomplete' >&2; exit 1; }
[[ "${COMPOSE_PROJECT_NAME:-$COMPOSE_PROJECT}" == "$COMPOSE_PROJECT" ]] || { echo 'compose project mismatch' >&2; exit 1; }
[[ ! -e "$LOCK_DIR" ]] || { echo 'alves-glass promotion already locked' >&2; exit 1; }
mkdir "$LOCK_DIR"
trap 'rmdir "$LOCK_DIR"' EXIT

export HOMOLOGATION_TARGET="$TARGET_DIR"
export COMPOSE_PROJECT_NAME="$COMPOSE_PROJECT"
export HOMOLOGATION_RUNTIME_IMAGE="$runtime"
export HOMOLOGATION_MIGRATIONS_IMAGE="$migrations"
export HOMOLOGATION_BOOTSTRAP_IMAGE="$bootstrap"

# operator-release.sh remains the only execution path. It enforces receipt, checkout,
# Compose validation, pull=never, explicit migration approval and compatible rollback.
exec "$RELEASE_SCRIPT" deploy