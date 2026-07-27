# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0] - 2026-07-27

### Added

- canonical JSON event envelopes and exact-body HMAC signatures
- bounded full-jitter retries with capped `Retry-After`
- framework-independent delivery store and worker contracts
- PostgreSQL migrations, idempotent enqueue, leases, attempt history, and replay
- SSRF-safe HTTP transport with DNS pinning and bounded response evidence
- deterministic testkit adapters
- Fastify control plane with OpenAPI and server-sent updates
- React operations console and five executable receiver profiles
- Node 22, 24, and 26 verification, PostgreSQL 17 integration tests, and
  Playwright browser journeys

[Unreleased]: https://github.com/wasiliy-strecker/durable-webhook-kit/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/wasiliy-strecker/durable-webhook-kit/releases/tag/v0.1.0
