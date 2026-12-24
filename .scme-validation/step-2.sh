npm ci
npm run typecheck
npx eslint apps/scme server/scme
npm run test:migrations:static

npx tsx --test \
  server/scme/*.test.ts \
  server/releasePipelineGovernance.test.ts \
  server/p3SecurityIntegrity.test.ts \
  server/db/databaseAdapters.test.ts \
  server/db/supabaseCompatibility.test.ts

rm -rf dist/scme dist/server.cjs dist/server-app dist/flow-app
npm run build:scme

test -f dist/scme/server.cjs
test -f dist/scme/server.cjs.map
test ! -e dist/server.cjs
test ! -e dist/server-app
test ! -e dist/flow-app

MANIFEST="deploy/cloud-run/curriculum-scme-service.yaml"

grep -Fq 'run.googleapis.com/ingress: internal' "$$MANIFEST"
grep -Fq 'scme-runtime@curious-subject-477114-e4.iam.gserviceaccount.com' "$$MANIFEST"
grep -Fq 'supabase_postgres' "$$MANIFEST"
grep -Fq 'supavisor_transaction' "$$MANIFEST"
grep -Fq 'verify-full' "$$MANIFEST"
grep -Fq 'curriculum-scme-ring/cryptoKeys/curriculum-scme-master-key' "$$MANIFEST"

! grep -Fq 'cloudsql-instances' "$$MANIFEST"
! grep -Fq 'MIGRATION_DATABASE_URL' "$$MANIFEST"
! grep -Fq 'AUDIT_SIGNING_KMS_KEY_VERSION' "$$MANIFEST"

echo "SCME validation checks passed."
