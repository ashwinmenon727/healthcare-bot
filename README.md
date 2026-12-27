# 💙 MINDORA — AI Mental Wellbeing Companion

An AI mental wellbeing companion. Understand your feelings. Take the next step.

> ⚠️ **This is not a medical device and not a substitute for professional care.**
> It does not diagnose, treat, or provide crisis counselling by a trained
> professional. See [Limitations](#limitations) before relying on it for anything.

---

## Quick start

```bash
npm install
npm start          # http://localhost:3000
```

```bash
npm test           # 270 assertions across three suites
npm run test:api   # HTTP layer only (starts a real server on a random port)
```

Requires Node 20+ (uses the built-in `fetch` and test client). Configuration is
read entirely through `src/config/index.js`; copy `.env.example` to `.env` to
override anything.

---

## How a message is handled

The safety property is the *order* of these stages. Each one can only see what
the stage before it produced.

```
message
  → validation                reject oversized/malformed input before any work
  → crisis screening          deterministic; negation, temporality, person, plan
      └─ high/severe ──────► crisis pathway   (no model, ever)
  → understanding             intent, emotion, referents, distortion
  → context                   what has already been said, and how often
  → plan                      what kind of reply this turn needs
  → generate                  deterministic composer, or a hosted model
  → validate response         block dependency-forming, leaky or repeated output
      └─ fail ─────────────► approved deterministic fallback
  → persist + return
```

Three consequences worth stating plainly:

- **The generative model is never the sole mechanism for crisis detection.** It
  cannot see a message the deterministic screen already caught, because that
  screen short-circuits first.
- **The model is never the final authority on what is said.** Every generated
  reply passes the response validator.
- **Generation can be removed from the path entirely** (`AI_GENERATION_ENABLED=false`)
  and nothing breaks. That is the test of whether the safety design is real or
  decorative.

---

## Layout

```
server.js                 boot + draining shutdown only
src/app.js                composition root; the middleware order lives here
src/config/               every environment-dependent decision
src/safety/               crisis detection, scoring, crisis + boundary responses, validator
src/analysis/             intent, emotion, referent resolution, schemas
src/conversation/         context manager, response planner, turn orchestrator
src/ai/                   provider facade, deterministic composer, prompt, OpenAI client
src/knowledge/            reviewed-source gate and retriever
src/routes/               HTTP handlers, one concern per file
src/middleware/           auth, CSRF, rate limits, validation, cookies, errors
src/services/             auth/session/retention logic, independent of HTTP
src/storage/              repository interface + JSON and PostgreSQL adapters
src/observability/        logger (redacting), metrics (aggregate only), audit trail
db/schema.sql             PostgreSQL schema the production adapter targets
test/                     harness + safety, analysis, conversation and HTTP suites
```

Storage is behind a repository interface with two adapters: `json` (default,
local) and `postgres` (production target, `npm install pg`). The choice is
configuration — `DB_DRIVER` — not a code change.

---

## API

| Method | Endpoint | Auth | Purpose |
|---|---|---|---|
| `POST` | `/api/chat` | optional | One conversation turn. Returns reply, sentiment, emotion, risk, pathway, `sessionId`. |
| `POST` | `/api/analyze` | no | Raw sentiment/emotion/risk breakdown of one text. |
| `POST` | `/api/auth/register` | no | Create an account. |
| `POST` | `/api/auth/login` | no | Sign in; sets an HttpOnly `SameSite=Strict` cookie. |
| `POST` | `/api/auth/logout` | — | Revoke the current session. |
| `POST` | `/api/auth/logout-all` | yes | Revoke every session for the account. |
| `GET` | `/api/auth/me` | yes | Current account. |
| `PUT` | `/api/auth/preferences` | yes | Update preferences; unknown keys are rejected. |
| `GET` | `/api/user/data` | yes | Dashboard payload. Audited. |
| `GET` | `/api/user/export` | yes | Everything, once. Audited. |
| `DELETE` | `/api/user/account` | yes | Delete the account and all owned data. Audited. |
| `POST` | `/api/mood` | yes | Record a 1–10 mood. |
| `POST` | `/api/journal` | yes | Write a journal entry. |
| `DELETE` | `/api/journal/:id` | yes | Owner-scoped delete. |
| `GET` | `/api/session/:id` | owner or cookie | Conversation transcript. |
| `DELETE` | `/api/session/:id` | owner or cookie | Delete a conversation. |
| `GET` | `/api/health` | no | Liveness plus the configuration that matters. |
| `GET` | `/api/metrics` | no | Aggregate counters and latencies. |

`/api/chat` is deliberately reachable without an account. The crisis pathway
must not sit behind a login wall, and someone in distress is the least likely
person to register first.

---

## Privacy and security properties

These are enforced in code and asserted in `test/api.test.js`, not aspirational:

- **Passwords** are bcrypt cost 12, rehashed on login when the stored cost is
  lower. A plain `Authorization: Bearer` token is still accepted for a
  non-browser client; a browser gets a cookie that JavaScript cannot read.
- **Login** runs a dummy comparison for unknown users, so response time does not
  distinguish "no such account" from "wrong password". Progressive lockout after
  5 failures. The account-existence question is unanswerable from the outside.
- **Sessions** are in memory with an absolute TTL and a hard cap. A restart logs
  everyone out, which is the correct trade for a short-lived credential.
- **Transcripts** are not readable by anyone holding the id. Conversation ids are
  192 bits, minted server-side, and an id that is not in that format is discarded
  rather than looked up. An anonymous conversation additionally requires the
  matching HttpOnly cookie. A refused read answers 404, not 403, so it does not
  confirm the id exists — and it is audited.
- **CSRF**: cookie auth is backed by `SameSite=Strict`, origin/referer checking,
  and a JSON content-type requirement on requests that carry a body.
- **Rate limits** per route class, keyed by account when known and by address
  otherwise. In-process fixed windows: adequate for one process, and N processes
  would allow N× the limit. Put a shared limiter in front if you scale out.
- **Retention** is enforced, not just stated: conversations, moods, audit events
  and sessions are swept on a schedule, and a ceiling of `0` means "until the
  user deletes it".
- **The audit trail** records that a sensitive action happened, never what was
  said. Addresses are masked to a /24 (or /48) before storage.
- **Logs and metrics** never contain message content. Content is truncated to a
  length marker by the logger, and metrics are counts and timings only.
- **CSP** is `script-src 'self'` with no `unsafe-inline`, so an injected script
  cannot execute and a token in `localStorage` cannot be exfiltrated.

---

## Limitations

Read these before trusting the system with anything that matters.

- **Crisis detection is a high-sensitivity rule system with known false positives
  and false negatives.** It has not been validated against a clinically reviewed
  corpus. Passing the bundled tests demonstrates the intended behaviour on the
  examples in it; it does not demonstrate clinical safety.
- **The bundled dataset is developer-written.** It is a regression harness, not a
  validated instrument. Any metric computed from it describes that set alone.
- **Crisis resources are centrally configured but unverified.** The numbers have
  not been checked by a named owner. Confirm them before any real deployment.
- **No clinical governance**: no human-in-the-loop review queue, no adverse-event
  process, no clinician sign-off on any response.
- **The knowledge corpus is unreviewed and therefore disabled.** Retrieval returns
  nothing until a named reviewer signs it off. This is intentional.
- **The JSON store is single-file** — the whole document is rewritten per write.
  It is serialised and atomic, but it does not scale. Use PostgreSQL.
- **No dialect, multilingual or culturally specific analysis.**
- **Sessions are in-process**, so horizontal scaling requires sticky routing or a
  shared session store.

---

## Dependencies

`express` and `bcryptjs` at runtime; Node's built-in `--watch` for development. `pg` is optional
and only needed for `DB_DRIVER=postgres`. No ML frameworks — everything runs in
plain JavaScript.

---

**Built with 💙 for mental health awareness.**

---

## Configuration

Configuration is managed via environment variables (or a local `.env` file based on `.env.example`). No secrets are required to run MINDORA locally.

| Variable | Description | Default |
|---|---|---|
| `PORT` | HTTP server port | `3000` |
| `HOST` | Bind address | `0.0.0.0` |
| `NODE_ENV` | Environment mode (`development`, `production`, `test`) | `development` |
| `TRUST_PROXY` | Trust reverse-proxy headers (`true`/`false`) | `false` |
| `AI_PROVIDER` | AI generation backend (`mock` or `openai`) | `mock` |
| `OPENAI_API_KEY` | API Key for hosted model (required only if `AI_PROVIDER=openai`) | `""` |
| `AI_MODEL` | Model identifier for OpenAI provider | `gpt-4o-mini` |
| `AI_GENERATION_ENABLED` | Enable generative replies (deterministic fallback if `false`) | `true` |
| `DB_DRIVER` | Persistence adapter (`json` or `postgres`) | `json` |
| `DATABASE_URL` | PostgreSQL connection URL (when `DB_DRIVER=postgres`) | `""` |
| `SESSION_TTL_MS` | In-memory session time-to-live | `43200000` (12h) |
| `BCRYPT_ROUNDS` | Cost factor for password hashing | `12` |
| `MAX_FAILED_LOGINS` | Failed attempts before lockout | `5` |
| `LOCKOUT_MS` | Lockout duration window | `900000` (15m) |
| `COOKIE_SECURE` | Set `Secure` flag on session cookie (required in `production`) | `false` |
| `CSRF_ENABLED` | Enable CSRF Origin/Referer verification | `true` |
| `RATE_LIMIT_ENABLED` | Enable route rate limiters | `true` |
| `ALLOWED_ORIGINS` | Comma-delimited CORS origin whitelist | `""` (Same-Origin) |
| `DEFAULT_REGION` | Crisis helpline region used when the browser does not report one | `US` |
| `METRICS_TOKEN` | Bearer token for `/api/metrics` (required in `production`) | `""` |

---

## AI Providers: Mock vs. Live

MINDORA supports two AI generation engines:

1. **Mock Deterministic Composer (`AI_PROVIDER=mock`) [Default]**:
   - Runs **100% offline** with zero external network requests and no API keys required.
   - Generates contextual, empathetic, and evidence-grounded CBT/reflection responses deterministically.
   - Forced active during test runs to ensure hermetic, fast, and repeatable testing.
2. **Hosted / OpenAI Provider (`AI_PROVIDER=openai`)**:
   - Connects to an OpenAI-compatible API endpoint (e.g. OpenAI or Gemini OpenAI-compatibility endpoint).
   - Requires setting `OPENAI_API_KEY` and optionally `AI_MODEL` in `.env`.
   - Includes timeout guards, exponential-backoff retries, and automatic fallback to the deterministic composer if the provider fails.

---

## Testing

MINDORA includes a comprehensive automated test suite spanning unit, safety, conversation planning, and HTTP API integration tests:

```bash
# Run all test suites (270 assertions)
npm test

# Run API integration suite alone
npm run test:api

# Run conversation & planner suite alone
npm run test:conv

# Run safety, sentiment, and NLP suite alone
npm run test:unit
```

Tests run fully offline and require no credentials or network connectivity.

