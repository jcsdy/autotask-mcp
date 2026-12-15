# Autotask PSA MCP Server

[![CI](https://github.com/jcsdy/autotask-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/jcsdy/autotask-mcp/actions/workflows/ci.yml)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-24-brightgreen.svg)](https://nodejs.org/)

**Give your AI assistant direct access to Kaseya Autotask PSA.** Search and update tickets, log time, look up companies, contacts and assets, review contracts, quotes and invoices, and work with projects through natural language.

This is a [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server that connects Claude (or any MCP-compatible client) to the [Autotask REST API](https://ww1.autotask.net/help/DeveloperHelp/Content/APIs/REST/REST_API_Home.htm). It runs in Docker and is designed to be published with **Cloudflare Tunnel** behind **Cloudflare Access** (SSO), with a bearer token option for deployments that don't use Access.

> **Self-hosted, single tenant.** Autotask credentials come from environment variables, and people sign in with Cloudflare Access or a bearer token. Clients never send Autotask credentials themselves.

> **Read-only by default.** Out of the box, the server exposes only the 68 tools that read data. Set `READ_ONLY=false` to enable the 44 tools that create and update tickets, log time, change contracts and quotes, and so on.

## Table of Contents

- [Quick Start](#quick-start)
- [Prerequisites](#prerequisites)
- [Getting Your Autotask Credentials](#getting-your-autotask-credentials)
- [Configuration (.env)](#configuration-env)
- [Docker Compose](#docker-compose)
- [Securing the Server](#securing-the-server)
  - [Cloudflare Tunnel + Access](#option-a-cloudflare-tunnel--access-sso-recommended)
  - [Bearer token](#option-b-bearer-token)
- [Connecting MCP Clients](#connecting-mcp-clients)
- [Tools](#tools)
- [Impersonation](#impersonation)
- [Rate Limits](#rate-limits)
- [Development](#development)
- [Troubleshooting](#troubleshooting)

---

## Quick Start

No clone or build needed: the image is published to GitHub Container Registry.

```bash
# 1. Get the compose file and the .env template
mkdir autotask-mcp && cd autotask-mcp
curl -fsSLO https://raw.githubusercontent.com/jcsdy/autotask-mcp/main/docker-compose.yml
curl -fsSL https://raw.githubusercontent.com/jcsdy/autotask-mcp/main/.env.example -o .env

# 2. Configure
nano .env        # set the AUTOTASK_* credentials and an auth method (see below)

# 3. Start
docker compose up -d

# 4. Check it's running
curl http://127.0.0.1:8080/health
docker compose logs -f autotask-mcp
```

The MCP endpoint is `http://<host>:8080/mcp`. To publish it with Cloudflare Tunnel, see [Securing the Server](#securing-the-server).

---

## Prerequisites

- **Docker** with the Compose plugin (`docker compose version` should work)
- An **Autotask PSA** account where you can create an **API-only user**; see [Getting Your Autotask Credentials](#getting-your-autotask-credentials).
- One of:
  - a **Cloudflare** account with a domain, for Cloudflare Tunnel + Access (recommended), or
  - a **bearer token** you generate yourself (`openssl rand -hex 32`)
- Node.js 24 only if you want to build or run without Docker

---

## Getting Your Autotask Credentials

The server signs in to Autotask as an **API-only user**. You need three values from it.

1. In Autotask, go to **Admin → Account Settings & Users → Resources/Users (HR) → Resources/Users**.
2. Click the arrow next to **New** and choose **New API User**.
3. Fill in the name and email, and pick a **Security Level** (the built-in **API User (system)** level, or a copy of it with fewer rights).
4. Under **Credentials**, click **Generate Key** and **Generate Secret**:
   - the **Username (Key)** goes in `AUTOTASK_USERNAME`
   - the **Password (Secret)** goes in `AUTOTASK_SECRET`
5. Under **API Tracking Identifier**, choose **Custom (Internal Integration)** and give it a name, or pick your integration vendor. The tracking identifier it shows goes in `AUTOTASK_INTEGRATION_CODE`.
6. Save.

Things to know:

- **The server can do whatever that API user can do.** Its security level decides which entities the AI can read and change. Keep `READ_ONLY=true` (the default) unless you need writes.
- **Copy the secret straight away.** Autotask shows it only once; generate a new one if you lose it.
- **The zone is found automatically.** On first use the server asks Autotask which data centre your account is in. Set `AUTOTASK_API_URL` only to override that.
- **Use a dedicated API user** for this server, so its traffic doesn't use up the [rate limit](#rate-limits) of other integrations.

---

## Configuration (.env)

Docker Compose reads `.env` from the same folder as `docker-compose.yml` and passes the values to the container. Start from the template ([`.env.example`](.env.example)) and edit it.

### Required

| Variable | Description |
|---|---|
| `AUTOTASK_USERNAME` | API user's Username (Key), an email address |
| `AUTOTASK_SECRET` | API user's Password (Secret) |
| `AUTOTASK_INTEGRATION_CODE` | API Tracking Identifier |
| **At least one auth method:** | |
| `CF_ACCESS_TEAM_DOMAIN` + `CF_ACCESS_AUD` | Cloudflare Access: your team domain (e.g. `acme.cloudflareaccess.com`) and the Access application's AUD tag. |
| `MCP_BEARER_TOKEN` | Static bearer token(s), comma-separated. |

The HTTP server **refuses to start** with no auth method configured, unless you set `ALLOW_UNAUTHENTICATED=true` (only for a port reachable solely from a trusted network).

### Optional

| Variable | Default | Description |
|---|---|---|
| `READ_ONLY` | `true` | Set to `false` to enable tools that create, change or delete data |
| `ALLOWED_HOSTS` | any | Host-header allowlist (DNS-rebinding protection), e.g. your public hostname plus `localhost` |
| `AUTOTASK_API_URL` | auto-detected | Zone URL, e.g. `https://webservices15.autotask.net/atservicesrest/` |
| `AUTOTASK_IMPERSONATION_RESOURCE_ID` | — | Attribute writes to this Autotask resource instead of the API user; see [Impersonation](#impersonation) |
| `LAZY_LOADING` | `false` | `true` exposes 3 discovery meta-tools instead of the full tool list, to save context |
| `CLOUDFLARE_TUNNEL_TOKEN` | — | Needed only for the bundled `cloudflared` service (`--profile tunnel`) |
| `CHANGE_RECEIPTS` | `off` | `on` adds an undo receipt to ticket updates (`result._meta`), used by `autotask_revert_ticket_update` |
| `AUTOTASK_MAX_INFLIGHT` | `3` | Maximum Autotask calls in flight at once; more are queued |
| `AUTOTASK_ENHANCE_CONCURRENCY` | `3` | Parallel lookups used to add company and resource names to search results |
| `MCP_PATH` | `/mcp` | MCP endpoint path |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` |
| `LOG_FORMAT` | `json` in Docker | `json` or `simple` (logs go to stderr) |
| `TRANSPORT` / `HOST` / `PORT` | `http` / `0.0.0.0` / `8080` | Set by the Docker image; change only when running outside Docker (`TRANSPORT` defaults to `stdio` there) |
| `ALLOW_UNAUTHENTICATED` | `false` | Allow HTTP with no inbound auth |

The compose file passes through the required settings plus `READ_ONLY`, `AUTOTASK_API_URL`, `ALLOWED_HOSTS`, `AUTOTASK_IMPERSONATION_RESOURCE_ID`, `LAZY_LOADING` and `LOG_LEVEL`. To use any other setting from this table, add it under `environment:` in `docker-compose.yml`, e.g. `CHANGE_RECEIPTS: ${CHANGE_RECEIPTS:-off}`.

### Example `.env`

```bash
# --- Autotask ---
AUTOTASK_USERNAME=abcd1234efgh@example.com
AUTOTASK_SECRET=paste-api-secret
AUTOTASK_INTEGRATION_CODE=ABCDEFGHIJKLMNOPQRSTUVWXYZ

# --- Auth: Cloudflare Access (recommended) ---
CF_ACCESS_TEAM_DOMAIN=acme.cloudflareaccess.com
CF_ACCESS_AUD=4714c1358e65fe4b408ad6d432a5f878f08194bdb4752441fd56faefa9b2b6f2

# --- Auth: bearer token (optional, or instead of Cloudflare Access) ---
MCP_BEARER_TOKEN=

# --- Server ---
ALLOWED_HOSTS=autotask-mcp.example.com,localhost,127.0.0.1,autotask-mcp
READ_ONLY=true

# --- Cloudflare Tunnel (only with --profile tunnel) ---
CLOUDFLARE_TUNNEL_TOKEN=eyJhIjoi...
```

> Never commit `.env`; it's already in `.gitignore`.

---

## Docker Compose

```yaml
services:
  autotask-mcp:
    container_name: autotask-mcp
    image: ghcr.io/jcsdy/autotask-mcp:latest
    restart: unless-stopped
    ports:
      - 8080:8080
    environment:
      AUTOTASK_USERNAME: ${AUTOTASK_USERNAME}
      AUTOTASK_SECRET: ${AUTOTASK_SECRET}
      AUTOTASK_INTEGRATION_CODE: ${AUTOTASK_INTEGRATION_CODE}
      AUTOTASK_API_URL: ${AUTOTASK_API_URL:-}
      CF_ACCESS_TEAM_DOMAIN: ${CF_ACCESS_TEAM_DOMAIN:-}
      CF_ACCESS_AUD: ${CF_ACCESS_AUD:-}
      MCP_BEARER_TOKEN: ${MCP_BEARER_TOKEN:-}
      READ_ONLY: ${READ_ONLY:-true}
      ALLOWED_HOSTS: ${ALLOWED_HOSTS:-}
      AUTOTASK_IMPERSONATION_RESOURCE_ID: ${AUTOTASK_IMPERSONATION_RESOURCE_ID:-}
      LAZY_LOADING: ${LAZY_LOADING:-false}
      LOG_LEVEL: ${LOG_LEVEL:-info}
```

The full [`docker-compose.yml`](docker-compose.yml) also has an optional `cloudflared` service, which only starts with `--profile tunnel`.

| | |
|---|---|
| **Image** | `ghcr.io/jcsdy/autotask-mcp`, Node 24 Alpine, for `linux/amd64` and `linux/arm64` |
| **Port** | `8080` (MCP endpoint `/mcp`, health check `/health`) |
| **Volume** | None needed: the server keeps no state on disk |

### Image tags

| Tag | Contents |
|---|---|
| `latest` | Latest build of `main` |
| `1.0.0`, `1.0`, `1` | Releases (pin one of these in production, e.g. `image: ghcr.io/jcsdy/autotask-mcp:1.0.0`) |
| `sha-<commit>` | A specific commit |

### Start and stop

```bash
docker compose up -d                       # server only
docker compose --profile tunnel up -d      # server + Cloudflare Tunnel

docker compose ps                          # status and health
docker compose logs -f autotask-mcp        # follow server logs
docker compose up -d                       # apply changes after editing .env
docker compose down                        # stop
```

### Updating

```bash
docker compose pull
docker compose up -d
```

### Building the image yourself

To run your own changes instead of the published image:

```bash
git clone https://github.com/jcsdy/autotask-mcp.git
cd autotask-mcp
cp .env.example .env       # then edit
docker build -t ghcr.io/jcsdy/autotask-mcp:latest .
docker compose up -d
```

Compose uses the image you just built because it has the same name. Run `docker compose pull` later to go back to the published one.

### Without Compose

```bash
docker run -d \
  --name autotask-mcp \
  --env-file .env \
  -p 8080:8080 \
  --restart unless-stopped \
  ghcr.io/jcsdy/autotask-mcp:latest
```

---

## Securing the Server

A request is accepted if **any** auth method you've turned on accepts it. Autotask credentials never come from the client: every request uses the `AUTOTASK_*` values from `.env`.

### Option A: Cloudflare Tunnel + Access (SSO). Recommended.

Cloudflare Tunnel publishes the server without opening any ports. Cloudflare Access puts your SSO login in front of it, and its **Managed OAuth** feature lets Claude complete that login. The server itself has no login page: it checks the signed token (`Cf-Access-Jwt-Assertion`) that Access adds to every request, so anything that bypasses Cloudflare is rejected.

All of these steps are in the [Cloudflare Zero Trust dashboard](https://one.dash.cloudflare.com/).

#### 1. Create the tunnel

1. Go to **Networks → Tunnels → Create a tunnel**, choose **Cloudflared**, and give it a name.
2. Copy the tunnel token (the long `eyJ...` string in the install command) into `CLOUDFLARE_TUNNEL_TOKEN` in your `.env`.
3. Under **Public hostnames**, add a hostname, e.g. `autotask-mcp.example.com`:
   - **Type:** `HTTP`
   - **URL:** `autotask-mcp:8080` (the Compose service name). If you run `cloudflared` outside this compose file, use `localhost:8080` or the server's IP instead.

#### 2. Create the Access application

1. Go to **Access → Applications → Add an application → Self-hosted**.
2. Set the **domain** to your public hostname, e.g. `autotask-mcp.example.com`, with no path.
3. Add an **Access policy**, e.g. **Allow** with an **Include** rule for your SSO group or email domain. Only these people will be able to use the connector.
4. Save the application. Create only **one** Access application for this hostname, or it's unclear which one applies.

#### 3. Turn on Managed OAuth

Open the application, go to **Additional settings → OAuth**, and configure **Managed OAuth**:

| Setting | Value |
|---|---|
| **Allow localhost clients** | On (needed for Claude Code and other local tools) |
| **Allow loopback clients** | On |
| **Allowed redirect URIs** | Add both:<br>`https://claude.ai/api/mcp/auth_callback`<br>`https://claude.com/api/mcp/auth_callback` |
| **Grant session duration** | How long Claude stays connected before you sign in again, e.g. `168h` (7 days). "Same as session duration" often means signing in daily. |
| **Access token lifetime** | Default (15 minutes). Claude renews these automatically. |

Save. Claude's callback is currently `claude.ai`, and the `claude.com` one is listed in case it changes.

If you register the server under Cloudflare's **MCP servers** screen instead, turn on **Protect this server with Managed OAuth**. Don't use its **OAuth credentials** options (Automatic / Manual): those are for MCP servers that run their own OAuth, and this one doesn't.

#### 4. Connect the server to Access

In the application's **Additional settings → AUD tag**, copy the tag. Then set these in your `.env`:

```bash
CF_ACCESS_TEAM_DOMAIN=yourteam.cloudflareaccess.com   # Zero Trust → Settings: "Team domain"; no https://
CF_ACCESS_AUD=<the AUD tag>
ALLOWED_HOSTS=autotask-mcp.example.com,localhost,127.0.0.1
```

Keep `127.0.0.1` in `ALLOWED_HOSTS`: Docker's health check uses it.

#### 5. Start everything

```bash
docker compose --profile tunnel up -d
docker compose logs -f autotask-mcp
```

Then [add the connector in Claude](#claude-claudeai-desktop-mobile).

### Option B: bearer token

For deployments without Cloudflare Access, such as a private network, another reverse proxy, or scripts:

```bash
openssl rand -hex 32      # put the result in MCP_BEARER_TOKEN
```

Clients send `Authorization: Bearer <token>`. To rotate without downtime, list the old and new tokens comma-separated, move clients over, then remove the old one.

You can turn on both options, e.g. staff sign in with SSO through Access while an automation uses a bearer token. In that case the Access application must also let the automation through, for example with a service-token policy.

---

## Connecting MCP Clients

### Claude (claude.ai, desktop, mobile)

1. In Claude, go to **Settings → Connectors → Add custom connector**.
2. Enter a name, e.g. `Autotask`, and the URL `https://autotask-mcp.example.com/mcp` (with `/mcp` on the end). Leave **Advanced settings** empty.
3. Click **Add**, then **Connect**. Claude opens your Cloudflare Access login; sign in with SSO.
4. Once connected, ask Claude to run `autotask_test_connection` to confirm the Autotask side works.

claude.ai connectors support OAuth only, so they need [Option A](#option-a-cloudflare-tunnel--access-sso-recommended). On a Team or Enterprise plan, an owner may need to add the connector for the organisation first.

### Claude Code

```bash
# Behind Cloudflare Access (OAuth sign-in in the browser)
claude mcp add --transport http autotask https://autotask-mcp.example.com/mcp

# With a bearer token
claude mcp add --transport http autotask https://autotask-mcp.example.com/mcp \
  --header "Authorization: Bearer <token>"
```

### Local stdio (Claude Desktop config, no Docker networking)

```json
{
  "mcpServers": {
    "autotask": {
      "command": "node",
      "args": ["/path/to/autotask-mcp/dist/entry.js"],
      "env": {
        "AUTOTASK_USERNAME": "abcd1234efgh@example.com",
        "AUTOTASK_SECRET": "your-api-secret",
        "AUTOTASK_INTEGRATION_CODE": "your-tracking-identifier"
      }
    }
  }
}
```

stdio is the default outside Docker and needs no inbound auth: only the local client can reach it.

---

## Tools

Tools marked ✏️ create, change or delete data in Autotask and only appear when `READ_ONLY=false`. Search and detail tools add human-readable company and resource names to each result in an `_enhanced` field.

| Area | Tools |
|---|---|
| Connection & picklists | `autotask_test_connection`, `autotask_list_queues`, `autotask_list_ticket_statuses`, `autotask_list_ticket_priorities`, `autotask_get_field_info` |
| Companies | `autotask_search_companies`, `autotask_get_company`, `autotask_create_company` ✏️, `autotask_update_company` ✏️, `autotask_get_company_site_configuration`, `autotask_update_company_site_configuration` ✏️ |
| Company notes | `autotask_get_company_note`, `autotask_search_company_notes`, `autotask_create_company_note` ✏️ |
| Contacts | `autotask_search_contacts`, `autotask_create_contact` ✏️, `autotask_update_contact` ✏️ |
| Tickets | `autotask_search_tickets`, `autotask_get_ticket_details`, `autotask_create_ticket` ✏️, `autotask_update_ticket` ✏️, `autotask_revert_ticket_update` ✏️, `autotask_get_ticket_history`, `autotask_search_ticket_history` |
| Ticket notes & attachments | `autotask_get_ticket_note`, `autotask_search_ticket_notes`, `autotask_create_ticket_note` ✏️, `autotask_get_ticket_attachment`, `autotask_search_ticket_attachments`, `autotask_create_ticket_attachment` ✏️, `autotask_get_ticket_note_attachment`, `autotask_search_ticket_note_attachments` |
| Ticket charges & checklists | `autotask_get_ticket_charge`, `autotask_search_ticket_charges`, `autotask_create_ticket_charge` ✏️, `autotask_update_ticket_charge` ✏️, `autotask_delete_ticket_charge` ✏️, `autotask_search_ticket_checklist_items`, `autotask_create_ticket_checklist_item` ✏️, `autotask_update_ticket_checklist_item` ✏️, `autotask_delete_ticket_checklist_item` ✏️ |
| Projects | `autotask_search_projects`, `autotask_create_project` ✏️, `autotask_update_project` ✏️, `autotask_search_tasks`, `autotask_create_task` ✏️, `autotask_list_phases`, `autotask_create_phase` ✏️, `autotask_get_project_note`, `autotask_search_project_notes`, `autotask_create_project_note` ✏️ |
| Time & billing | `autotask_create_time_entry` ✏️, `autotask_search_time_entries`, `autotask_search_billing_items`, `autotask_get_billing_item`, `autotask_search_billing_item_approval_levels` |
| Expenses | `autotask_get_expense_report`, `autotask_search_expense_reports`, `autotask_create_expense_report` ✏️, `autotask_create_expense_item` ✏️ |
| Quotes & opportunities | `autotask_get_quote`, `autotask_search_quotes`, `autotask_create_quote` ✏️, `autotask_get_quote_item`, `autotask_search_quote_items`, `autotask_create_quote_item` ✏️, `autotask_update_quote_item` ✏️, `autotask_delete_quote_item` ✏️, `autotask_get_opportunity`, `autotask_search_opportunities`, `autotask_create_opportunity` ✏️, `autotask_update_opportunity` ✏️ |
| Invoices | `autotask_search_invoices`, `autotask_get_invoice_details` |
| Contracts | `autotask_search_contracts`, `autotask_get_contract`, `autotask_list_expiring_contracts`, `autotask_search_contract_services`, `autotask_search_contract_service_units`, `autotask_search_contract_service_bundles`, `autotask_search_contract_service_bundle_units`, `autotask_get_contract_recurring_lines`, `autotask_create_contract` ✏️, `autotask_create_contracts_bulk` ✏️, `autotask_update_contract` ✏️, `autotask_create_contract_service` ✏️, `autotask_update_contract_service` ✏️ |
| Products & services | `autotask_get_product`, `autotask_search_products`, `autotask_get_service`, `autotask_search_services`, `autotask_get_service_bundle`, `autotask_search_service_bundles` |
| Resources | `autotask_search_resources`, `autotask_search_resource_roles` |
| Configuration items | `autotask_search_configuration_items` |
| Service calls | `autotask_search_service_calls`, `autotask_get_service_call`, `autotask_create_service_call` ✏️, `autotask_update_service_call` ✏️, `autotask_delete_service_call` ✏️, `autotask_search_service_call_tickets`, `autotask_create_service_call_ticket` ✏️, `autotask_delete_service_call_ticket` ✏️, `autotask_search_service_call_ticket_resources`, `autotask_create_service_call_ticket_resource` ✏️, `autotask_delete_service_call_ticket_resource` ✏️ |
| Discovery | `autotask_list_categories`, `autotask_list_category_tools`, `autotask_execute_tool`, `autotask_router` |
| Escape hatch | `autotask_raw_request` ✏️ (any Autotask REST endpoint; can write) |

With writes enabled, every tool carries MCP annotations, so clients can require approval for anything that isn't read-only. `autotask_execute_tool` stays available in read-only mode but refuses to run a write tool.

With `LAZY_LOADING=true`, clients first see only `autotask_list_categories`, `autotask_list_category_tools` and `autotask_execute_tool`, and load the rest by category. The server also exposes `autotask://companies`, `autotask://contacts` and `autotask://tickets` resources, and a few prompts.

### Example prompts

- "Show me open tickets for Contoso that haven't been updated in a week."
- "Log 30 minutes against ticket T20240611.0042: replaced the switch."
- "Which contracts expire in the next 60 days?"
- "Summarise this month's time entries for Jo by company."

---

## Impersonation

By default Autotask records every change as made by the API user. To attribute writes (tickets, notes, time entries and other [entities that support impersonation](https://autotask.net/help/developerhelp/content/apis/REST/Entities/_EntitiesOverview.htm)) to a real person:

- set `AUTOTASK_IMPERSONATION_RESOURCE_ID` to that person's Autotask resource ID, or
- have an authenticated client send `X-Impersonation-Resource-Id: <id>` to override it for one request.

Autotask's requirements: the API user's security level must allow impersonation on the entity, the impersonated resource's security level must allow it to be impersonated, and both must have permission to add or edit the entity. If Autotask rejects an impersonated call, the error says which resource was being impersonated and the call isn't retried as the API user.

---

## Rate Limits

Autotask limits each integration code to roughly **10,000 requests an hour** (warnings and occasional `HTTP 429`) and **20,000 an hour** (hard stop until the window rolls). AI workflows fan out quickly, so the server:

- turns 429s into structured errors with `retry_after_seconds`, telling the model not to retry and to narrow the query
- queues calls beyond `AUTOTASK_MAX_INFLIGHT` (default 3) instead of tripping Autotask's concurrent-thread limit, and retries thread-limit 429s on read-only calls
- adds hints to tools that tend to be called in loops (notes, time entries, attachments) to scope by parent and date first

To raise the limit, edit the API user in Autotask and adjust the threshold under its API Tracking Identifier. Using a dedicated API user for this server keeps it from starving your other integrations.

---

## Development

```bash
git clone https://github.com/jcsdy/autotask-mcp.git
cd autotask-mcp
npm install
```

```bash
npm run build     # compile TypeScript to dist/
npm test          # unit tests (Jest)
npm run smoke     # run the built server: auth checks plus both MCP protocol eras
npm run dev       # run from source with tsx (set the env vars first)
npm start         # run dist/index.js
```

### Publishing a release

The [Publish Docker image](.github/workflows/docker-publish.yml) workflow builds and pushes the image on every push to `main` (`latest`) and on every version tag:

```bash
git tag v1.0.0
git push origin v1.0.0     # publishes 1.0.0, 1.0 and 1
```

**First publish only:** GitHub creates the package as private. To let `docker compose pull` work without logging in, open the package on GitHub (your profile → **Packages** → `autotask-mcp`) → **Package settings** → **Change visibility** → **Public**.

### Project structure

```
autotask-mcp/
├── src/
│   ├── entry.ts              # stdio entry point (keeps stdout clean)
│   ├── index.ts              # Main entry point
│   ├── mcp/
│   │   ├── server.ts         # Server factory, HTTP/stdio transport
│   │   ├── auth.ts           # Cloudflare Access JWT + bearer token, Host allowlist
│   │   └── prompts.ts        # MCP prompts
│   ├── handlers/             # Tool definitions and handlers, resources
│   ├── services/             # Autotask REST client and service layer
│   └── utils/                # Config, logging, mapping, formatting
├── tests/                    # Jest tests
├── scripts/smoke.mjs         # End-to-end self-test of the built server
├── ui/                       # Ticket card MCP App (built into src/generated)
├── Dockerfile                # Node 24 Alpine, non-root, healthcheck
├── docker-compose.yml        # Pulls the published image; optional cloudflared
└── .env.example              # Configuration template
```

Built with the MCP TypeScript SDK v2 (`@modelcontextprotocol/server`) and `jose`.

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| `docker compose up` says the image is denied or not found | The package hasn't been published yet, or is still private. See the first-publish steps in [Publishing a release](#publishing-a-release), or build it yourself. |
| Container exits with "Refusing to start the HTTP server without authentication" | Set `CF_ACCESS_TEAM_DOMAIN` + `CF_ACCESS_AUD` and/or `MCP_BEARER_TOKEN` in `.env`. |
| Tools say credentials are missing, or `/health` shows `"autotaskConfigured": false` | Set `AUTOTASK_USERNAME`, `AUTOTASK_SECRET` and `AUTOTASK_INTEGRATION_CODE`, then `docker compose up -d`. |
| `autotask_test_connection` fails with 401 | Wrong key, secret or tracking identifier, or the API user is inactive. Regenerate the secret in Autotask if unsure. |
| "Autotask zone auto-detection failed" | `AUTOTASK_USERNAME` isn't the API user's key, or the server can't reach `webservices.autotask.net`. Set `AUTOTASK_API_URL` to your zone URL. |
| Tool calls fail with 403 or "permission" errors | The API user's security level doesn't allow that entity or action. |
| Write tools are missing | `READ_ONLY` defaults to `true`. Set `READ_ONLY=false` and restart. |
| HTTP 429 / "thread threshold" | See [Rate Limits](#rate-limits). |
| Claude's sign-in fails with a redirect URI error | Add both Claude callback URLs to **Allowed redirect URIs** in the Access application's Managed OAuth settings. |
| Sign-in works but every tool call gets 401 | `CF_ACCESS_AUD` doesn't match the application's AUD tag, or `CF_ACCESS_TEAM_DOMAIN` includes `https://`. The logs show "Rejected Cloudflare Access JWT". |
| Container shows `unhealthy` | `ALLOWED_HOSTS` is set but doesn't include `127.0.0.1`. |
| 403 "Invalid Host" | Add the hostname in the error to `ALLOWED_HOSTS`. |
| Check auth end to end | Ask the assistant to run `autotask_test_connection`. |

## License

Apache License 2.0. See [LICENSE](LICENSE).
