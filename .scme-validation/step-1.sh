docker run -d \
  --name scme-postgres \
  --network cloudbuild \
  --network-alias scme-postgres \
  -e POSTGRES_USER=scme_ci_migrator \
  -e POSTGRES_PASSWORD=scme_ci_migrator_password \
  -e POSTGRES_DB=scme_ci_db \
  postgres:17-alpine

POSTGRES_IP="$$(docker inspect \
  -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' \
  scme-postgres)"

test -n "$$POSTGRES_IP"
printf '%s' "$$POSTGRES_IP" > /workspace/.scme-postgres-ip

READY=false
for attempt in $$(seq 1 60); do
  if docker exec scme-postgres \
    pg_isready -U scme_ci_migrator -d scme_ci_db; then
    READY=true
    break
  fi
  sleep 2
done

if [ "$$READY" != true ]; then
  echo "PostgreSQL did not become ready."
  exit 1
fi

docker exec scme-postgres psql -v ON_ERROR_STOP=1 \
  -U scme_ci_migrator -d scme_ci_db \
  -c "CREATE ROLE scme_ci_user LOGIN PASSWORD 'scme_ci_password';" \
  -c "GRANT CONNECT ON DATABASE scme_ci_db TO scme_ci_user;"
