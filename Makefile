.PHONY: dev-api dev-web generate fmt build check

dev-api:
	bun build --compile --minify --outfile bin/mobius-bun server/src/main.ts
	MOBIUS_BUN=$(CURDIR)/bin/mobius-bun go run ./cmd/mobius

dev-web:
	cd web && bun run dev

generate:
	go tool sqlc generate
	go tool gork openapi generate --build ./cmd/mobius --source ./internal/api --output api/openapi.json
	cd web && bun run gen:api

fmt:
	golangci-lint fmt
	cd web && bun run format
	cd server && bun run format

build:
	cd web && bun run build
	go build -o bin/mobius ./cmd/mobius
	bun build --compile --minify --outfile bin/mobius-bun server/src/main.ts

check:
	.mobius/check
