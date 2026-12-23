#!/usr/bin/env bash
# Full verification against throwaway PostgreSQL/PostGIS and Redis databases.
# Needs Node 20.19+ or 22.12+, Docker, curl and openssl. Run from the project root: bash scripts/verify.sh
set -euo pipefail
exec > >(tee verify.log) 2>&1

step() { printf '\n=== %s\n' "$*"; }
server=''
trap '[ -n "$server" ] && kill "$server" 2>/dev/null || true' EXIT

export NODE_ENV=test LOG_LEVEL=warn PORT=3999 EVAL_HOOK_ENABLED=false
export DATABASE_URL=postgres://tomato:tomato@localhost:5432/tomato_verify
export REDIS_URL=redis://localhost:6379/15
export JWT_SECRET="$(openssl rand -hex 32)"
export PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test

step services; docker compose up -d --wait
step 'clean database'
docker compose exec -T postgres psql -U tomato -d postgres -v ON_ERROR_STOP=1 \
  -c 'DROP DATABASE IF EXISTS tomato_verify WITH (FORCE)' -c 'CREATE DATABASE tomato_verify'
step 'clean redis db 15'
docker compose exec -T redis redis-cli -n 15 FLUSHDB >/dev/null
step install; if [ -f package-lock.json ]; then npm ci; else npm install; fi
step lint; npm run lint -- --max-warnings=0
step typecheck; npm run typecheck
step build; npm run build
step 'unit tests'; npm run test:unit
step 'migrate clean database, then again'; npm run migrate:prod; npm run migrate:prod
step 'integration tests'; npm run test:integration
step 'start, health check, graceful shutdown'
node dist/server.js & server=$!
for _ in $(seq 30); do curl -fs "localhost:$PORT/health" && break; sleep 1; done
echo
curl -fsS "localhost:$PORT/health" >/dev/null
curl -fsS "localhost:$PORT/docs" >/dev/null
curl -fsS "localhost:$PORT/docs/openapi.json" >/dev/null
[ "$(curl -s -o /dev/null -w '%{http_code}' -X POST "localhost:$PORT/api/eval/actors")" = 404 ]
kill -TERM "$server"; wait "$server"; server=''
step 'ALL CHECKS PASSED'
