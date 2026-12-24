POSTGRES_IP="$$(cat /workspace/.scme-postgres-ip)"
export DATABASE_URL="postgres://scme_ci_user:scme_ci_password@$${POSTGRES_IP}:5432/scme_ci_db"
export MIGRATION_DATABASE_URL="postgres://scme_ci_migrator:scme_ci_migrator_password@$${POSTGRES_IP}:5432/scme_ci_db"

npm run db:migrate
npm run test:scme
