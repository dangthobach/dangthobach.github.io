---
tags: [moc, api, rest, graphql, grpc, design]
type: moc
domain: knowledge-management
status: active
created: 2026-04-12
updated: 2026-04-12
---

# 📡 MOC — API Design & Protocols

> **Mục tiêu:** Hiểu toàn bộ API landscape — từ protocol selection đến design principles đến security. Áp dụng trực tiếp vào Spring Boot controllers và Axum handlers.

---

## 🔌 Protocol Selection

- API Protocols 101
  → REST vs gRPC vs GraphQL vs WebSocket vs SSE. Decision matrix theo latency, payload size, streaming needs.
- SOAP vs REST vs GraphQL vs RPC
  → Historical context + khi nào mỗi protocol phù hợp. gRPC = Protobuf + HTTP/2 = typed + streaming.
- Sync vs Async Communication
  → REST/gRPC (sync) vs Kafka/AMQP (async). Khi nào mỗi loại. Timeout implications.

### REST
- API Design Best Practices
  → Resource naming, HTTP verbs semantics, status codes, versioning, pagination, filtering.
- Mastering API Design
  → Contract-first design. OpenAPI spec. Backward compatibility. Breaking vs non-breaking changes.
- REST API Design: Idempotency, Pagination, Security
  → Idempotency keys cho POST. Cursor-based vs offset pagination. HTTPS, CORS, rate limiting.
- Mastering Idempotency
  → Implementation patterns: idempotency key header, database upsert, Redis dedup. **Critical cho payment APIs.**

### GraphQL
- GraphQL Crash Course
  → Schema, Query, Mutation, Subscription. N+1 problem và DataLoader solution. SDL syntax.
- GraphQL 101 — Beyond REST
  → Over-fetching vs under-fetching problem. Federation cho microservices. Khi nào GraphQL không phù hợp.

---

## 🔢 Versioning

- API Versioning Strategies
  → URL versioning (`/v1/`), Header versioning, Query param versioning. Pros/cons. Sunset strategy.

---

## 🚪 API Gateway

- API Gateway — Fundamentals
  → Routing, authentication, rate limiting, SSL termination, request transformation. Kong, AWS API GW.
- API Gateway vs Service Mesh
  → API Gateway = North-South (client→service). Service Mesh = East-West (service→service). Istio vs Kong.
- Scaling the API Layer
  → Horizontal scaling, caching at gateway, request coalescing, response compression.

---

## 🔐 Security

- API Security Best Practices
  → Auth (OAuth2/JWT/API Keys), authorization (RBAC/ABAC), input validation, rate limiting, HTTPS everywhere, secrets management.
- Rate Limiting Strategies
  → Fixed window, Sliding window, Token bucket, Leaky bucket. Redis implementation. Per-user vs per-IP.

---

## 🔗 Liên kết

- [[MOC-Java]] — Spring MVC controllers, `@RestController`, Spring Security
- [[MOC-Distributed-Systems]] — Service communication patterns
- [[MOC-System-Design]] — API layer trong system architecture
- [[Rust-Zero-To-Hero/Bai-10-Axum-Core|Bài 10: Axum Core]] — Rust API implementation
- [[Rust-Zero-To-Hero/Bai-13-Serde-Reqwest-JWT|Bài 13: JWT]] — Rust auth implementation
