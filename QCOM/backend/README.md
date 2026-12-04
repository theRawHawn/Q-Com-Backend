# QCOM Unified Quick Commerce Backend Engine

QCOM is an enterprise-grade backend platform powering a 10-to-20 minute quick-commerce marketplace in India. It serves four distinct applications: Customer PWA, Seller Portal, Delivery Partner App, and Admin Operations Portal.

---

## Documentation Quick Links

| Document | Purpose |
| :--- | :--- |
| [PRD.md](./PRD.md) | Product requirements, business domain, and applications |
| [DESIGN.md](./DESIGN.md) | Architectural choices, trade-offs, and domain design |
| [ARCHITECTURE.md](./ARCHITECTURE.md) | Component inventory, topology, and scaling strategy |
| [DATABASE.md](./DATABASE.md) | PostgreSQL 16 + PostGIS schema, migrations (001-036), and least-privilege roles |
| [API.md](./API.md) | HTTP and WebSocket API contracts and error schemas |
| [AUTH.md](./AUTH.md) | Authentication flows, session lifecycle, rotation, and IDOR protection |
| [SECURITY.md](./SECURITY.md) | Defense-in-depth security, Zod v4 hygiene, DB privilege isolation & DPDP hardening |
| [DEPLOYMENT.md](./DEPLOYMENT.md) | Production deployment topology, separated DB roles, WAL PITR, RPO/RTO & shutdown drain |
| [PLAN.md](./PLAN.md) | Engineering milestones and forward roadmap |
| [SETUP.md](./SETUP.md) | Local development setup and environment configuration |
| [FEATURES.md](./FEATURES.md) | Feature matrix and implementation status |
| [INTEGRATIONS.md](./INTEGRATIONS.md) | Service adapters, Redis, alert webhooks, and payment provider abstraction |
| [TESTING.md](./TESTING.md) | Test organization (66 suites), PostGIS/backup/PITR/load drills, and PG16/Redis concurrency/multi-instance suites |
| [DEBUGGING.md](./DEBUGGING.md) | Troubleshooting guides, observability probes, and incident runbooks (`runbooks/01–14`) |
| [AGENTS.md](./AGENTS.md) | Instructions and rules for AI coding assistants |
| [MCP.md](./MCP.md) | Model Context Protocol implementation status (Not Implemented) |

### Preserved documentation variants

The repository previously tracked lowercase and uppercase versions of several documentation paths. Those names collide on case-insensitive worktrees such as Windows. The uppercase files linked above remain canonical; the lowercase contents were preserved at unique paths for later review:

- `api-lowercase.md`
- `architecture-lowercase.md`
- `auth-lowercase.md`
- `database-lowercase.md`
- `testing-lowercase.md`

Keep these paths distinct until their contents are deliberately reconciled.

---

## Quick Start

### 1. Prerequisites
- Node.js v20+ / v22+
- PostgreSQL 16 + PostGIS (`>= 3.4`, `postgis/postgis:16-3.4-alpine` for dev/CI)
- Redis **7.0.15** (`redis:7.0.15-alpine`) for local integration testing and GitHub Actions CI parity (production environments may use managed HA Redis `>= 7.0.15` for distributed rate limits and Pub/Sub)

### 2. Environment Configuration
Copy `.env.example` to `.env` and configure your database target:
```bash
cp .env.example .env
```
When running behind a reverse proxy, set `TRUST_PROXY_CIDRS` to a comma-separated list of the proxy's exact IPs/CIDRs. Leave it empty for direct connections; arbitrary `X-Forwarded-For` headers are not trusted.

### 3. Verify Redis Version & Initialize Database
```bash
npm --prefix QCOM/backend run verify:redis
npm --prefix QCOM/backend run db:migrate
npm --prefix QCOM/backend run db:seed
```

### 4. Running Backend
```bash
npm --prefix QCOM/backend run dev
```

### 5. Running the Complete Automated Test Suite (66 Suites + Real-Service Integration)
```bash
npm --prefix QCOM/backend test
npm --prefix QCOM/backend run test:integration:real-services
```
Verified end-to-end against real `PostgreSQL 16.4` (`PostGIS 3.4.3`), `Redis 7.0.15`, multi-instance Express workers, and the non-root production `Dockerfile` container in GitHub Actions CI Run `47388950173`.
