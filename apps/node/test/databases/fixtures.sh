#!/usr/bin/env bash
# Conformance run, locally and in CI. Requires Docker, Bash and the installed workspace.
# Containers share only synthetic data, have no host mounts and publish ephemeral loopback ports.
set -euo pipefail
cd "$(dirname "$0")/../.."

containers=()
network="$(docker network create "ak-db-test-$$")"
cleanup() {
  if (( ${#containers[@]} )); then
    docker rm --force --volumes "${containers[@]}" >/dev/null
  fi
  docker network rm "$network" >/dev/null
}
trap cleanup EXIT

start_database() {
  local port="$1"
  shift
  database="$(docker run --detach --network "$network" --publish "127.0.0.1::${port}" "$@")"
  containers+=("$database")
  address="$(docker port "$database" "$port")"
  [[ "$address" =~ ^127\.0\.0\.1:[0-9]+$ ]]
}
wait_until_ready() {
  for _ in {1..90}; do
    if docker exec "$database" "$@" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  echo "Local database fixture did not become ready" >&2
  return 1
}

orders="CREATE TABLE orders(tenant VARCHAR(80),ref VARCHAR(80),status VARCHAR(80),qty INTEGER,paid BOOLEAN);
INSERT INTO orders VALUES ('shop-A','A123','paid',3,true),('shop-a','A123','hidden',4,false),
('shop-A','A124','paid',3,true),('shop-A','A125','pending',2,false);"

start_database 5432 -e POSTGRES_HOST_AUTH_METHOD=trust postgres:16-alpine
wait_until_ready pg_isready -h 127.0.0.1 -U postgres
docker exec -i "$database" psql -v ON_ERROR_STOP=1 -U postgres <<SQL
$orders
CREATE USER ak_reader;
GRANT USAGE ON SCHEMA public TO ak_reader;
GRANT SELECT ON orders TO ak_reader;
CREATE DATABASE writes;
SQL
export AK_TEST_POSTGRES_URL="postgres://ak_reader@$address/postgres"
export AK_TEST_POSTGRES_WRITE_URL="postgres://postgres@$address/writes"

start_database 3306 -e MYSQL_ALLOW_EMPTY_PASSWORD=yes mysql:8.4
wait_until_ready mysqladmin ping -h 127.0.0.1 -u root
docker exec -i "$database" mysql -u root <<SQL
CREATE DATABASE shop;
USE shop;
$orders
CREATE USER ak_reader;
GRANT SELECT ON shop.orders TO ak_reader;
CREATE DATABASE writes;
CREATE USER ak_writer;
GRANT ALL ON writes.* TO ak_writer;
SQL
export AK_TEST_MYSQL_URL="mysql://ak_reader@$address/shop"
export AK_TEST_MYSQL_WRITE_URL="mysql://ak_writer@$address/writes"

start_database 27017 mongo:8.0
wait_until_ready mongosh --quiet --eval 'db.runCommand({ping:1})'
docker exec "$database" mongosh shop --quiet --eval "
db.orders.insertMany([
  {tenant:'shop-A',ref:'A123',status:'paid',qty:3,paid:true},
  {tenant:'shop-a',ref:'A123',status:'hidden',qty:4,paid:false},
  {tenant:'shop-A',ref:'A124',status:'paid',qty:3,paid:true},
  {tenant:'shop-A',ref:'A125',status:'pending',qty:2,paid:false},
  {tenant:['shop-A'],ref:'A123',status:'filtered',qty:42,paid:true}
]);db.orders.countDocuments({})"
export AK_TEST_MONGODB_URL="mongodb://$address/shop"
export AK_TEST_MONGODB_WRITE_URL="mongodb://$address/writes"

../../node_modules/.bin/vitest run test/databases/drivers.test.ts test/databases/writes.test.ts
# One PostgreSQL write database serves both files, so they run one after the other.
../../node_modules/.bin/vitest run test/database-runner/writes-gateway.test.ts
