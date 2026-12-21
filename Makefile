SHELL := /bin/bash
COMPOSE := docker compose --env-file .env.docker
export GIT_COMMIT := $(shell git rev-parse HEAD)
export BUILD_TIME := $(shell date '+%Y-%m-%d %H:%M:%S')
.PHONY: test test-db check build up down logs-api db-status db-verify db-init db-upgrade
test:
	cd node-api && XRUGC_PROVIDERS_LOOPBACK=1 npm test
test-db:
	docker pull mysql:8.4
	cd node-api && XRUGC_SCHEMA_DOCKER_TEST=1 node --test test/schema.test.js
check:
	./scripts/docker/check-env.sh
build: check
	$(COMPOSE) build api
up: check
	$(COMPOSE) up -d --build --wait
down:
	$(COMPOSE) down
logs-api:
	$(COMPOSE) logs -f api
db-status db-verify:
	$(COMPOSE) exec -T api node src/console/index.js $(subst db-,db/,$@)
db-init db-upgrade:
	@test -n "$(DB)" || { echo 'Supply DB=<local database name> to confirm the target.' >&2; exit 2; }
	$(COMPOSE) exec -T api node src/console/index.js $(subst db-,db/,$@) --confirm="$(DB)"
