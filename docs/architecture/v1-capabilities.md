# v1 capability matrix

The evidence-based status of Customer Fabric's v1 capabilities ([#81](https://github.com/buelbuel/customer-fabric/issues/81), parent [#71](https://github.com/buelbuel/customer-fabric/issues/71)). GitHub issues remain the backlog; this page only says what exists and how it is proven. Everything runs on synthetic data only.

**Status values**

- **Verified:** implemented, with named tests in CI. Green CI proves only the behaviour those tests assert, never production readiness. Demos marked *local* are not run in CI; their rows also cite tests that are.
- **Partial:** implemented, but the issue's acceptance criteria are not all met.
- **Missing:** required for v1, not implemented.
- **Blocked:** waiting for a security, privacy or maintainer decision.
- **Out of scope:** an explicit non-goal.

Updated 2026-11-29 from `main` at the merge of [#184](https://github.com/buelbuel/customer-fabric/pull/184). "PR" marks work under review.

## Customer identity (CDC)

| Capability | Status | Evidence | Issue |
| --- | --- | --- | --- |
| Customer self-service: registration, login, verification, recovery, settings (Kratos password and code) | Verified, **blocked for real data** | `make m1-smoke`, `make m1-browser`, `make m1-session-smoke`; `customer_auth`, `customer_identity_store` tests | [#17](https://github.com/buelbuel/customer-fabric/issues/17), [#70](https://github.com/buelbuel/customer-fabric/issues/70), [#104](https://github.com/buelbuel/customer-fabric/issues/104) |
| Concurrent settings updates leave no stale recovery address | Blocked (upstream Kratos race; mitigation needs a design decision) | `make m1-settings-race` measures it | [#70](https://github.com/buelbuel/customer-fabric/issues/70) |
| Blocked logins never return another account's verification continuation | Blocked (fixed on Kratos `master`, unreleased) | concurrency test in [#104](https://github.com/buelbuel/customer-fabric/issues/104) | [#104](https://github.com/buelbuel/customer-fabric/issues/104) |
| MFA, passkeys, social and enterprise federation for customers | Missing | customer Kratos enables password and code only | [#79](https://github.com/buelbuel/customer-fabric/issues/79), [#62](https://github.com/buelbuel/customer-fabric/issues/62) |
| OIDC provider: authorization code with PKCE, exact redirects (Hydra) | Verified | `make m1-browser` (code flow with PKCE, exact redirects, consent, single-use codes); `oauth_tokens` test for scoped API tokens ([ADR 0012](../adr/0012-oidc-provider.md)) | [#72](https://github.com/buelbuel/customer-fabric/issues/72) |
| Application registration: register, list, delete | Verified | `make m1-contracts` against Hydra | [#73](https://github.com/buelbuel/customer-fabric/issues/73) |
| Application update and secret rotation | Verified | `applications` test, `make m1-contracts` token-endpoint probes against Hydra | [#73](https://github.com/buelbuel/customer-fabric/issues/73) |
| Post-logout redirect URIs and per-application token lifetimes | Verified | `applications` test; `make m1-browser` (RP-initiated logout, issued token lifetime); `make m1-contracts` | [#73](https://github.com/buelbuel/customer-fabric/issues/73) |
| Application disable and allowed CORS origins | Missing | — | [#73](https://github.com/buelbuel/customer-fabric/issues/73) |
| Token revocation, logout and session lifecycle across applications | Partial: logout confirms non-application logouts and supports post-logout redirects; access JWTs stay valid until expiry (shortenable per application); `prompt=login` and `max_age` are not honoured; whether app logout ends the Kratos session is undecided | `logout_test.go`, `make m1-browser`; ADR 0012 known gaps | [#74](https://github.com/buelbuel/customer-fabric/issues/74), [#180](https://github.com/buelbuel/customer-fabric/issues/180) |
| Customer-owned profile: preferences with versioned replacement | Verified | `preferences` test, `make m1-contracts` | [#75](https://github.com/buelbuel/customer-fabric/issues/75) |
| Existing-account migration and staged cutover | Missing | — | [#82](https://github.com/buelbuel/customer-fabric/issues/82) |
| Named operators with MFA (AAL2) and per-area roles | Verified | `operator_roles`, `operator` tests, `make operator-smoke` ([ADR 0008](../adr/0008-operator-identity.md)) | [#80](https://github.com/buelbuel/customer-fabric/issues/80) |

## Customer data (CDP)

| Capability | Status | Evidence | Issue |
| --- | --- | --- | --- |
| Source-owned records with provenance, idempotent and atomic writes, outbox | Verified | `profiles`, `source_authorization` tests ([ADR 0001](../adr/0001-architecture.md), [ADR 0018](../adr/0018-unified-profiles-identity-resolution.md)) | [#83](https://github.com/buelbuel/customer-fabric/issues/83) |
| Typed, versioned attribute schema, including bounded collections | Verified | `attribute_schema`, `attribute_collections` tests ([ADR 0019](../adr/0019-typed-attribute-collections.md)) | [#83](https://github.com/buelbuel/customer-fabric/issues/83) |
| Attribute access policies by reader and source | Verified | `governed_view`, `customer_view` tests, `make customer-view-demo` | [#83](https://github.com/buelbuel/customer-fabric/issues/83) |
| Retroactive identity resolution by trusted keys; correction without data loss | Verified | `identity_resolution` test | [#76](https://github.com/buelbuel/customer-fabric/issues/76) |
| Unified customer with per-attribute resolution policies | Verified | `identity_resolution` test | [#76](https://github.com/buelbuel/customer-fabric/issues/76) |
| Explained resolution: rule, conflicts and ranked sources with timestamps; three-source scenario | Verified | `customer360` test | [#76](https://github.com/buelbuel/customer-fabric/issues/76) |
| Governed, reader-scoped operator Customer 360: access policies on every operator read, nothing hidden inferable | Verified | `customer360_disclosure`, `customer_view` tests (byte-identical reads after hidden writes, snapshot consistency) | [#76](https://github.com/buelbuel/customer-fabric/issues/76) |
| Segment previews and operational logs under the operator reader | Blocked (maintainer decision) | — | [#178](https://github.com/buelbuel/customer-fabric/issues/178) |
| Disputes and overrides of resolved values; view benchmark at fixture scale | Missing | — | [#76](https://github.com/buelbuel/customer-fabric/issues/76) |
| Verified enterprise associations between customers and source records | Verified | `linking` test, `make m1-linking-smoke` ([ADR 0005](../adr/0005-customer-profile-linking.md), [ADR 0007](../adr/0007-verified-enterprise-associations.md)) | PRs [#5](https://github.com/buelbuel/customer-fabric/pull/5)–[#7](https://github.com/buelbuel/customer-fabric/pull/7) |
| Explainable match candidates and reviews, never merging, under both the matching and operator readers | Verified | `matching`, `matching_scale` tests | [#41](https://github.com/buelbuel/customer-fabric/issues/41), [#178](https://github.com/buelbuel/customer-fabric/issues/178) |
| Behavioural event collection and anonymous-to-known stitching | Missing | — | [#77](https://github.com/buelbuel/customer-fabric/issues/77), [#78](https://github.com/buelbuel/customer-fabric/issues/78) |

## Ingestion and integrations

| Capability | Status | Evidence | Issue |
| --- | --- | --- | --- |
| Ordered, idempotent source events with epochs | Verified | `source_events` test, `make source-events-demo` | [#33](https://github.com/buelbuel/customer-fabric/issues/33) |
| Resumable NDJSON and CSV imports with line-level quarantine | Verified | `imports`, `import_benchmark` tests; `make import-demo` (local) | [#33](https://github.com/buelbuel/customer-fabric/issues/33) |
| Operator import reconciliation: progress, checkpoints, quarantine reasons | Verified | `operator_imports` test, `make m1-contracts` | [#38](https://github.com/buelbuel/customer-fabric/issues/38) |
| Destination diagnostics and gated redrive | Partial (activation redrive exists; import redrive does not) | `activations` test | [#38](https://github.com/buelbuel/customer-fabric/issues/38) |
| Salesforce CDC adapter (Contacts and Accounts) | Blocked: source-delete semantics and mapping configuration are undecided | curated fixtures in `tests/fixtures/enterprise` and the test normalizer `backend/tests/enterprise/normalize.go` only | [#39](https://github.com/buelbuel/customer-fabric/issues/39) |
| Connector contract ADR | Missing | — | [#32](https://github.com/buelbuel/customer-fabric/issues/32) |

## Consent, governance and activation

| Capability | Status | Evidence | Issue |
| --- | --- | --- | --- |
| Purposes, policy versions, evidence and effective permission | Verified | `consent_registry`, `consent_evidence`, `consent_evaluate`, `customer_consent` tests ([ADR 0011](../adr/0011-customer-consent-api.md)) | [#22](https://github.com/buelbuel/customer-fabric/issues/22)–[#25](https://github.com/buelbuel/customer-fabric/issues/25) |
| Source consent with vetted authorities and verification | Verified, **blocked for real data** | `source_consent`, `source_consent_trust`, `consent_verification` tests ([ADR 0015](../adr/0015-source-consent.md), [ADR 0017](../adr/0017-source-consent-trust.md)) | [#154](https://github.com/buelbuel/customer-fabric/issues/154) |
| Processing restrictions and legal holds | Verified | `restrictions`, `legal_holds` tests | [#30](https://github.com/buelbuel/customer-fabric/issues/30) |
| Retention of eventing and notification data | Verified | `retention` test, `TestRetentionKeepsOnlyWhatAHoldPreserves` ([ADR 0014](../adr/0014-temporal-workflows.md)) | [#64](https://github.com/buelbuel/customer-fabric/issues/64) |
| Erasure, retention of grants, associations and provenance, restore protection | Blocked (ADR 0009/0010, PR [#101](https://github.com/buelbuel/customer-fabric/pull/101)) | — | [#27](https://github.com/buelbuel/customer-fabric/issues/27), [#28](https://github.com/buelbuel/customer-fabric/issues/28) |
| Subject access request and export | Missing | — | [#29](https://github.com/buelbuel/customer-fabric/issues/29) |
| Governed segments, snapshots, audience jobs | Verified | `segments`, `snapshots`, `audience_jobs`, `audience_scale` tests | [#42](https://github.com/buelbuel/customer-fabric/issues/42), [#43](https://github.com/buelbuel/customer-fabric/issues/43) |
| Consent-gated activation to signed webhooks | Verified | `activations`, `withdrawals`, `signing_secrets` tests; `make activation-demo` (local) | [#44](https://github.com/buelbuel/customer-fabric/issues/44) |
| Outbox relay to Kafka and Temporal notification workflows (opt-in) | Verified | `outbox_relay`, `workflows`, `notifications`, `commit_order` tests, `make events-test` | [#64](https://github.com/buelbuel/customer-fabric/issues/64) |

## Production prerequisites (not v1 features, but gates)

| Gate | Status | Issue |
| --- | --- | --- |
| Production credentials and RBAC for sources | Missing | [#46](https://github.com/buelbuel/customer-fabric/issues/46) |
| Least-privilege database roles | Missing | [#47](https://github.com/buelbuel/customer-fabric/issues/47) |
| TLS, secrets management, EU deployment boundary | Missing | [#48](https://github.com/buelbuel/customer-fabric/issues/48) |
| Encrypted backup and restore with erasure re-application | Missing | [#49](https://github.com/buelbuel/customer-fabric/issues/49) |
| Independent threat model and privacy review | Missing | [#51](https://github.com/buelbuel/customer-fabric/issues/51) |
| Signed releases, SBOM, vulnerability response | Partial (CI SBOM and pinning in PR [#136](https://github.com/buelbuel/customer-fabric/pull/136), maintainer merge) | [#58](https://github.com/buelbuel/customer-fabric/issues/58) |

## Out of scope

Visual authentication or journey builders, mandatory client SDKs, multi-brand configuration, and any dependency of self-hosted installs on Cloud.
