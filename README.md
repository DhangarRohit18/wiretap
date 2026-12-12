# WireTap

**Interactive HTTP Webhook Sink, Live Request Replay & JSON Schema Breaking-Change Diff Inspector**

WireTap gives API and webhook engineers a unified local/self-hosted workbench to capture arbitrary HTTP traffic, respond deterministically with programmable mock rules, replay captured requests against live target services with structural diffing, and detect breaking JSON contract drift before shipping.

## Key Capabilities

1. **Programmable Webhook Sink & Live Traffic Stream (`/sink/:bucketSlug/*`)**
   - Captures any HTTP method (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, `OPTIONS`) along with exact headers, query parameters, raw request bytes, JSON validity, byte size, and processing latency.
   - Verifies inbound **HMAC-SHA256** signatures (`x-wiretap-signature`, `x-hub-signature-256`, `stripe-signature` `t=...,v1=...`, `x-signature-sha256`, `x-signature`) via `crypto.timingSafeEqual` against each bucket's signing secret.
   - Persists traffic in built-in **`node:sqlite`** and streams captured events in real time over **WebSockets** (`/ws/buckets/:slug`).

2. **Programmable Mock Responder Rules**
   - Ordered priority rules per bucket matching HTTP method and glob path patterns (`/v1/checkout/*`, `*`).
   - Configurable HTTP status codes, simulated latency (`delayMs`), custom response headers, and JSON response templates (`{{request.id}}`, `{{request.method}}`, `{{request.path}}`, `{{timestamp}}`, `{{body.*}}`).

3. **Live HTTP Replay & Structural Response Diff Engine**
   - Replays any captured request (or overridden method/headers/body) to any target HTTP/HTTPS URL using Node's native `fetch()`.
   - Records exact round-trip latency (`durationMs`), persists replay history, and computes structural differences (status delta, header diffs, recursive JSON body diffs) between the original mock response and the replayed target response.
   - Generates copy-ready **cURL** and **TypeScript `fetch()`** snippets for every captured request.

4. **Recursive JSON Schema Inference & Breaking-Change Diff Analyzer**
   - Accepts either two sample JSON payloads (inferring normalized schemas recursively, including `uuid` / `date-time` / `date` / `email` / `uri` formats and array item unions) or explicit JSON Schema / OpenAPI object schemas.
   - Annotates every detected change with an exact **JSONPath** (`$.data.items[*].amount`) and classifies severity across `BREAKING`, `WARNING`, and `NON_BREAKING` with configurable contract direction (`response` vs `request`), yielding a `COMPATIBLE` or `BREAKING_CHANGES_DETECTED` verdict.

## Stack

- **Backend (`backend/`)**: Node.js 24, TypeScript, Express, `ws` WebSockets, built-in `node:sqlite`, `zod`
- **Frontend (`frontend/`)**: Vite, React 18, TypeScript, `lucide-react`
- **Tests**: Node.js built-in test runner (`node --test`)

## Local Development

### 1. Backend
```bash
cd backend
npm install
npm run dev
```
Backend listens on `http://localhost:4000` (with pre-seeded buckets `stripe-webhooks` and `orders-v2-migration`, 6 sample requests, mock rules, and schema diff presets).

### 2. Frontend
```bash
cd frontend
npm install
npm run dev
```
Frontend workbench listens on `http://localhost:5173` and proxies `/api`, `/sink`, and `/ws` to `http://localhost:4000`.

## Verification Commands

```bash
# Backend build & tests
cd backend
npm run build
npm test

# Frontend type-check & production bundle
cd frontend
npm install
npm run build
```

## Docker Compose

```bash
docker compose up --build
```
- Workbench UI: `http://localhost:5173`
- Backend API / Sink: `http://localhost:4000`
