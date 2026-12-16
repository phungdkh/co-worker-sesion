# Shared AI Sessions MCP Server and Team Collaboration

## Purpose

Build a **Model Context Protocol (MCP) server** paired with a real-time team collaboration hub so **any MCP-compatible AI agent** (e.g., Claude Code, Cursor, Codex, Windsurf, or custom agents) can start or join a shared session, stream progress, and collaborate with a human team when it needs input.

One team member owns a session, other authorized teammates can subscribe to live updates, and **multiple AI agents can connect to the same session** to read shared context, post updates, or hand off work. When an agent requests input, the session owner can either answer directly or ask the team for proposed answers, then send a single accepted final answer back to the waiting agent.

This document is an implementation brief for an agent working in an existing codebase (or greenfield repository). Inspect the current architecture before changing code. Adapt the names and interfaces below to existing conventions, preserve existing single-user behavior where applicable, and reuse existing infrastructure where practical.

## Product scenario

A team of any size—and any number of authorized AI agents—can collaborate on a shared session. Alice starts a task from her AI agent (Agent A), which calls the MCP server to create a session and becomes a participant; Alice is the session owner. Other authorized team members subscribe in the web UI to follow progress, and a second agent (Agent B, e.g., a teammate's agent or a specialized sub-agent) can join the same session via MCP to inspect the event log and contribute updates.

When Agent A needs input, it invokes the MCP `ask_question` tool. Alice can answer immediately or choose **Ask team**. Teammates propose answers in the UI. Alice selects a proposal or writes an edited final answer. Only the accepted final answer is delivered back to the waiting agent.

## MVP decisions and assumptions

* **MCP-first agent integration:** Agents integrate strictly through the MCP server (tools and resources). The server does not couple to a single vendor's agent runtime or scrape terminal output.
* **Cross-agent session sharing:** Multiple authorized MCP clients can attach to the same session to read history, post attributed events, and view question resolutions. Every event records its actor type (`user` or `agent`) and identifier.
* A session belongs to one team and has one human owner.
* Subscription enables live updates; it does not grant permission to control the agent or accept final answers.
* Agent questions initially require an owner response. Opening a question to the team explicitly enables proposals.
* The owner chooses the final answer. Do not implement first-response-wins or automatic voting in the MVP. An AI agent cannot unilaterally accept a final answer on a human-facing question.
* Multiple proposals are allowed; each proposal records its author and creation time.
* Teammates can view session updates and question text according to session access. **Ask team** changes response permissions and sends a team notification; it is not a confidentiality boundary for question text in this MVP.
* Notify all currently authorized team members when the owner chooses **Ask team**, including members who are not currently subscribed. Persist notifications for later retrieval; deliver live notifications to connected members.
* A closed browser, disconnected owner, or restarted MCP client must not discard a shared session or a pending question.
* No automatic answer, expiry, or reassignment is required. A question remains pending until answered, cancelled with the task, or invalidated by the agent.
* Ownership transfer, voting, external notification channels, background mobile push, and autonomous agent-to-agent answer approval are future features.

## User and agent workflow

 1. An authenticated user's AI agent calls the MCP tool `create_session` (or the owner creates a session in the UI). The server persists the session and returns `sessionId`, `runId`, and a shareable session URL.
 2. Authorized teammates open the session in the UI and subscribe to updates via Socket.IO. Other authorized agents may optionally call `join_session` to attach to the same session.
 3. The agent emits progress via `post_session_event` (or `append_output`).
 4. When input is needed, the agent calls the MCP tool `ask_question` with a structured `prompt`, `inputSchema`, and `agentRequestId`.
 5. The server persists the question with its correlation IDs, puts the relevant run/session into `waiting_for_input`, and notifies session subscribers and the owner.
 6. The owner chooses one action in the UI:
    * **Answer now:** submit a final answer directly.
    * **Ask team:** change the question from `owner_only` to `team_open`, persist team notifications, and broadcast the change.
 7. For a team-open question, authorized teammates submit proposals. Proposals appear in real time and do not resume the agent.
 8. The owner selects a proposal or enters an edited final answer, then confirms **Send answer to agent**.
 9. The server atomically accepts one final answer, records a pending `AnswerDelivery`, and notifies both UI subscribers (via Socket.IO) and connected MCP agents (via MCP resource-updated notification and/or polling).
10. The waiting agent retrieves the accepted final answer, calls `ack_answer_delivery` to confirm receipt, and resumes work. All subscribers and participating agents see the resolution and subsequent updates.

```mermaid
flowchart TD
    A["AI Agent calls MCP ask_question"] --> B["Server persists question & notifies UI"]
    B --> C["Owner reviews question"]
    C --> D["Answer directly"]
    C --> E["Ask team"]
    E --> F["Teammates propose answers"]
    F --> G["Owner selects or edits answer"]
    D --> H["Atomically accept final answer"]
    G --> H
    H --> I["Notify agent (MCP) & UI (Socket.IO)"]
    I --> J["Agent retrieves answer & calls ack_answer_delivery"]
    J --> K["Agent resumes & posts events"]
```

## Architecture

Required stack: **Node.js (Active LTS) + TypeScript**, using:

* **`@modelcontextprotocol/sdk`** for the MCP server (for AI agents).
* **Socket.IO** attached to an HTTP framework such as **Fastify** or **Express** (for human-facing web UI real-time updates and authenticated REST APIs).
* A **pluggable local tunnel provider** (**Cloudflare Tunnel**, **Microsoft Dev Tunnels**, or **ngrok**) chosen after inspecting the developer environment to expose the HTTP, Socket.IO, and MCP Streamable HTTP endpoints for team and remote-agent testing.

The server must not require .NET, ASP.NET Core, or SignalR. Integrate the MCP server and Socket.IO into the same Node.js backend where practical, sharing authentication, authorization, and application services.

**Database selection (local `.db` file by default, external DB server optional):** A separate database server is **not required** for a single-host setup because all human teammates and remote MCP agents connect through the Node.js server rather than directly to the database.

* **Default for single-node / local setups:** Use a local **SQLite (`.db`)** file (e.g., `./data/shared-sessions.db` via `better-sqlite3`, Node's built-in `node:sqlite`, Drizzle, or Prisma) unless the existing repository already uses another database or the user requests an external database server.
* **Ask the user when ambiguous:** If the repository already has a database configured, reuse it. Otherwise, confirm with the user whether they prefer the zero-setup local SQLite `.db` file (default) or an external database server (such as PostgreSQL or MySQL) before writing migrations.
* **Required SQLite configuration:** When using a `.db` file, enable WAL mode (`PRAGMA journal_mode = WAL;`), set a busy timeout (`PRAGMA busy_timeout = 5000;`), enforce foreign keys (`PRAGMA foreign_keys = ON;`), keep database ownership inside the single Node.js backend process (local `stdio` MCP proxies must call the HTTP/MCP server rather than opening the `.db` file directly), and exclude `*.db`, `*.db-wal`, and `*.db-shm` files from version control.
* **Multi-instance scale-out:** A single server instance with a `.db` file works for local development and small-to-medium teams on one host. Multi-instance production deployments across multiple servers require an external networked database (e.g., PostgreSQL), `@socket.io/redis-adapter`, a shared MCP session/notification bus (or stateless Streamable HTTP backed by the database), and batched/paginated fan-out.

Treat the tunnel strictly as an exposure layer for development and testing—never couple application logic to a specific tunnel provider. Keep `PUBLIC_BASE_URL` configurable so the same Node.js application can switch tunnel providers or move to a production host without code changes.

| Component | Responsibility |
| --- | --- |
| MCP Server Gateway | Expose MCP tools and resources to any AI agent over Streamable HTTP (`/mcp`) and optional local `stdio` proxy |
| Authenticated HTTP API | Validate human-facing commands, authorization, and request idempotency (Fastify/Express) |
| Session service | Session lifecycle, ownership, team access, subscriptions, and cross-agent participation |
| Question service | Question lifecycle, proposals, final answer acceptance, and delivery acknowledgment |
| Real-time gateway | Authorized delivery of persisted events to connected human clients (Socket.IO) |
| Database | Durable session state, agent participants, questions, proposals, notifications, event history, and delivery records (local `.db` file by default, or external DB server) |
| Outbox dispatcher | Retry event publication (Socket.IO and MCP notifications) after committed state changes |

Use authenticated HTTP commands (from the UI) and MCP tool calls (from agents) for durable writes. Keep business rules in shared application services rather than in MCP tool handlers or Socket.IO event handlers. Publish notifications through the Socket.IO `io` instance (or `@socket.io/redis-emitter`) and MCP server notification channels **after** durable commits. The database is authoritative; live delivery is an optimization for responsiveness.

## MCP Server Contract

### Transports

1. **Streamable HTTP (primary, mounted at `/mcp`):** Recommended for remote agents, multi-agent sharing across machines, and IDE clients connecting over the tunnel or production host. Supports standard request/response as well as SSE streaming for server-to-client notifications (`notifications/resources/updated`).
2. **stdio (optional local entry point):** Provided for local CLI agents that only support stdio MCP servers. A `stdio` process **must not** keep isolated in-memory state or open a separate competing lock on a local `.db` file—it must act as a thin authenticated proxy to the running Streamable HTTP `/mcp` server so sessions remain shared across all agents and the web UI.

### MCP Tools

All tool calls require an authenticated agent/user context. Never accept `userId` or `teamId` from tool input arguments. Mutating tools should accept an optional `idempotencyKey` (required for `ask_question` and `ack_answer_delivery`).

| Tool name | Inputs (validated with `zod`) | Behavior & output |
| --- | --- | --- |
| `create_session` | `title?`, `taskDescription?`, `agentName`, `metadata?`, `idempotencyKey?` | Creates a new session owned by the authenticated user and registers the calling agent as a participant. Returns `sessionId`, `runId`, `status`, and `sessionUrl`. |
| `join_session` | `sessionId`, `agentName`, `role?` (`contributor` \| `observer`) | Authorizes team access and registers the calling agent on an existing shared session for cross-agent collaboration. Returns current session snapshot and latest `sequence`. |
| `post_session_event` | `sessionId`, `runId?`, `type` (`task.output_appended` \| `agent.note` \| `agent.handoff`), `payload`, `idempotencyKey?` | Persists an attributed event from the agent and fans it out to UI subscribers and other subscribed agents. Returns `eventId` and `sequence`. |
| `ask_question` | `sessionId`, `runId`, `agentRequestId`, `prompt`, `inputSchema`, `waitTimeoutMs?`, `idempotencyKey` | Persists a structured question (deduplicated by `sessionId`, `runId`, `agentRequestId`), transitions run to `waiting_for_input`, and notifies owner/subscribers. Returns `questionId`, `status`, and `finalAnswer?` (if answered within bounded wait). |
| `get_question_status` | `sessionId`, `questionId` | Returns current question state (`owner_only`, `team_open`, `answered`, `cancelled`, `invalidated`), `version`, `finalAnswer?`, `deliveryId?`, and `deliveryStatus`. |
| `ack_answer_delivery` | `sessionId`, `questionId`, `deliveryId`, `idempotencyKey` | Marks the answer delivery as `delivered` once the agent receives and accepts it, preventing duplicate delivery or uncertain states. |
| `get_session_events` | `sessionId`, `afterSequence?`, `limit?` | Replays ordered, paginated events so newly joined or reconnected agents can catch up on shared context without gaps. |
| `update_session_status` | `sessionId`, `runId?`, `status` (`running` \| `completed` \| `failed` \| `interrupted`), `summary?` | Updates session/run lifecycle state and broadcasts the change. |

### MCP Resources

Expose read-only resources (with optional MCP resource subscriptions so agents receive `notifications/resources/updated` when state changes):

| Resource URI | Description |
| --- | --- |
| `session://{sessionId}` | Current authorized session snapshot: status, owner, participating agents, subscribers count, latest sequence, and pending questions. |
| `session://{sessionId}/events` | Ordered event log (transcript of agent outputs, notes, handoffs, and question resolutions). |
| `session://{sessionId}/questions/{questionId}` | Full question details, `inputSchema`, team proposals (labeled as suggestions), accepted final answer (if resolved), and delivery status. |

### Handling asynchronous human answers in MCP

Because human team collaboration can take minutes or hours—far longer than a typical MCP tool-call timeout—the server must support **durable asynchronous answers**:

* **Async-first (default):** `ask_question` returns immediately with `{ questionId, status: "waiting_for_input" }` and the resource URI `session://{sessionId}/questions/{questionId}`. The agent can subscribe to that resource for `notifications/resources/updated` over Streamable HTTP or poll `get_question_status`.
* **Optional bounded wait:** If the caller passes `waitTimeoutMs` (capped server-side, e.g., at 25–30 seconds to stay safely below HTTP/proxy/tunnel timeouts), the server may wait for an immediate owner reply and return it inline. If the timeout expires first, it returns `{ questionId, status: "waiting_for_input", timedOut: true }` cleanly—never as an error—and the question remains pending.
* **MCP Elicitation note:** Even if a client supports MCP's built-in elicitation, team collaboration is multi-user and asynchronous, so the durable database question + web UI workflow remains the source of truth.
* **Delivery confirmation:** If an agent disconnects between receiving the answer and calling `ack_answer_delivery`, the delivery remains in `delivering` / `uncertain` until reconciled or re-fetched by the agent via `get_question_status`.

### Example MCP client configuration

Remote/shared agent via **Streamable HTTP** (e.g., over a tunnel or production URL):

```json
{
  "mcpServers": {
    "shared-ai-sessions": {
      "type": "streamable-http",
      "url": "https://<PUBLIC_BASE_URL>/mcp",
      "headers": {
        "Authorization": "Bearer <USER_OR_AGENT_ACCESS_TOKEN>"
      }
    }
  }
}
```

Local agent via **stdio proxy** (if the client does not support Streamable HTTP):

```json
{
  "mcpServers": {
    "shared-ai-sessions": {
      "command": "node",
      "args": ["dist/mcp-stdio.js"],
      "env": {
        "SERVER_URL": "http://localhost:3000",
        "MCP_ACCESS_TOKEN": "<USER_OR_AGENT_ACCESS_TOKEN>"
      }
    }
  }
}
```

## Socket.IO initialization and development tunnel exposure

### Deployment topology

```mermaid
flowchart TD
    A["Team clients (Web UI)"] -->|HTTPS + Socket.IO| B["Tunnel public endpoint"]
    M1["Remote AI Agents (MCP)"] -->|HTTPS Streamable HTTP /mcp| B
    B --> C["Local tunnel process (cloudflared / devtunnel / ngrok)"]
    C --> D["Node.js Server (HTTP API + Socket.IO + MCP /mcp)"]
    M2["Local AI Agents (stdio)"] -->|Optional stdio proxy| D
    D --> E["Shared application services"]
    E --> F["Local .db file (SQLite) or external DB & outbox"]
```

Start with one server instance on the developer host. Bind the Node.js HTTP server to `http://localhost:3000` (configurable via `PORT`); the selected tunnel process exposes that port over an outbound-only connection through its HTTPS endpoint, serving the REST API, Socket.IO (`/socket.io`), and the MCP Streamable HTTP endpoint (`/mcp`). No router port forwarding or inbound firewall rules are required.

### Required project deliverables

* Reuse the existing Node.js/TypeScript backend or create a new Node.js LTS TypeScript project using repository conventions.
* Mount the MCP server (`@modelcontextprotocol/sdk`) at `/mcp` using Streamable HTTP transport, plus an optional `stdio` entry point that delegates to the shared server over HTTP.
* Attach `socket.io` to the shared Node.js `http.Server` and expose it at `/socket.io` (or a configured `REALTIME_PATH`).
* Configure authentication/authorization middleware for HTTP routes, MCP `/mcp` requests (e.g., Bearer token / OAuth 2.1 per MCP auth spec), and Socket.IO (`io.use(...)`). Enforce token expiration (disconnecting expired sockets via `socket.disconnect(true)` and rejecting expired MCP requests with `401`) and separately handle access revocation.
* Provide development configuration examples (`.env.example`), sample MCP client config snippets, startup scripts, a tunnel setup guide (documenting the provider selected for the environment), health endpoints (`/health`), and tests for authorization, MCP tools/resources, and collaboration rules.
* Expose minimal liveness information. Do not expose secrets, stack traces, debug consoles, or internal management endpoints over the tunnel.
* Use environment variables validated at startup (e.g., via `zod` or `envalid`); keep local credentials in an uncommitted `.env` file and production credentials in a deployment secret store. Ensure local database files (`*.db`, `*.db-wal`, `*.db-shm`) are listed in `.gitignore`.
* Example settings: `PORT=3000`, `PUBLIC_BASE_URL=<actual tunnel HTTPS URL>`, `MCP_PATH=/mcp`, `REALTIME_PATH=/socket.io`, `DATABASE_URL=file:./data/shared-sessions.db` (or an external database connection URL when configured), `CORS_ALLOWED_ORIGINS=<comma-separated frontend origins>`, plus existing identity provider configuration.
* Handle the external HTTPS scheme and client IP headers correctly if the local origin uses HTTP. Configure trusted proxy handling carefully (e.g., `trust proxy` in Express or `trustProxy` in Fastify) to trust only the loopback/local tunnel proxy (e.g., `X-Forwarded-Proto`, `X-Forwarded-For`, and `CF-Connecting-IP` when using Cloudflare); avoid HTTPS redirect loops and do not trust arbitrary `X-Forwarded-*` headers from direct callers.

### Socket contract and connection lifecycle (Human Web UI)

| Direction | Event name | Purpose |
| --- | --- | --- |
| Client to server | `subscribe_session` (`{ sessionId, afterSequence }`, ack) | Authorize access, join routing room, and initiate consistent replay |
| Client to server | `unsubscribe_session` (`{ sessionId }`, ack) | Leave live routing room for this connection |
| Server to client | `session_event` (`envelope`) | Deliver the persisted event envelope defined below |
| Server to client | `notification_created` (`notification`) | Notify a user of a team question |

Use `` io.to(`user:${userId}`) `` for personal notifications (joining each authenticated socket to its own `user:${userId}` room during connection setup) and authorized `session:${sessionId}` rooms for session events. Derive `userId` strictly from the verified authentication token or session. Multiple devices for one user may join the same `user:${userId}` room and receive the same notification.

Persist subscription preferences through the HTTP subscription API. Room membership is ephemeral routing state, not database authorization. On reconnect, reauthorize and restore subscriptions using last processed sequence cursors. Removing the durable subscription must remove the user's affected sockets from the room (`` io.in(`user:${userId}`).socketsLeave(`session:${sessionId}`) ``).

Use the existing bearer or cookie authentication system. For a browser bearer client, pass the token in Socket.IO's `auth` handshake object (`socket.handshake.auth.token`) rather than in URL query parameters to avoid accidental logging in proxy/access logs. Validate the token inside `io.use(...)` before accepting the connection. Configure explicit CORS `origin` and `credentials` options on both the HTTP server and Socket.IO; validate origins for WebSocket upgrades via `allowRequest` or CORS settings. Origin checks do not replace authentication.

Example browser client integration with `socket.io-client`:

```typescript
import { io, Socket } from 'socket.io-client';

const socket: Socket = io(publicRealtimeBaseUrl, {
  path: '/socket.io',
  autoConnect: false,
  reconnection: true,
  reconnectionAttempts: 10,
  reconnectionDelay: 1000,
  reconnectionDelayMax: 10000,
  auth: (cb) => {
    cb({ token: authStore.getValidAccessToken() });
  },
});

socket.on('session_event', handlePersistedSessionEvent);
socket.on('notification_created', handleNotification);

async function subscribe() {
  const response = await socket.emitWithAck('subscribe_session', {
    sessionId: currentSessionId,
    afterSequence: lastProcessedSequence,
  });
  if (!response.ok) {
    handleSubscribeError(response.error);
  }
}

socket.on('connect', () => {
  void subscribe();
});

socket.on('connect_error', (err) => {
  handleConnectionError(err);
});

socket.connect();
```

Configure bounded `reconnectionAttempts` and display an explicit manual reconnect UI after retries are exhausted (`reconnect_failed`). Register event handlers before calling `connect()`, and avoid attaching duplicate listeners during retries. Do not assume reconnection restores rooms or recovers all missed events—always re-subscribe on `connect`.

Keep `maxHttpBufferSize`, payload schema validation (e.g., `zod`), `pingInterval`/`pingTimeout`, per-user rate limits, and bounded output buffers configurable. Durable state and application idempotency remain necessary even with transport reconnect features.

### Development tunnel selection and setup

Before installing or configuring a tunnel, inspect the developer environment to select the best-fit provider. These are setup instructions for the implementing agent/operator, not evidence that a tunnel has already been created.

#### 1. Pre-flight environment check

Run the following check to detect installed CLIs, active authentication, and existing repo-level tokens:

```sh
# 1. Check installed CLIs
command -v devtunnel >/dev/null && echo "devtunnel: installed" || echo "devtunnel: missing"
command -v cloudflared >/dev/null && echo "cloudflared: installed" || echo "cloudflared: missing"
command -v ngrok >/dev/null && echo "ngrok: installed" || echo "ngrok: missing"

# 2. Check existing authentication / config
devtunnel user show 2>/dev/null || true
test -f ~/.cloudflared/cert.pem && echo "cloudflared: cert.pem found"
test -n "$TUNNEL_TOKEN" && echo "cloudflared: TUNNEL_TOKEN set"
test -n "$NGROK_AUTHTOKEN" && echo "ngrok: NGROK_AUTHTOKEN set"
ngrok config check 2>/dev/null || true

# 3. Check if running inside a container / WSL / restricted network
uname -a
```

Also verify four team-level constraints:

* **Identity and access:** Does the team share a Microsoft Entra tenant or Cloudflare Zero Trust organization?
* **Domain ownership:** Is there a Cloudflare-managed domain available for a persistent named tunnel?
* **Client types:** Are only browsers connecting, or are remote MCP clients (IDEs/CLIs) and native/mobile clients also connecting (where browser login redirects and anti-phishing interstitials break non-interactive Streamable HTTP and Socket.IO handshakes)?
* **Firewall and policy:** Does the corporate network or VPN block any relay domains (`*.devtunnels.ms`, `*.trycloudflare.com` / Cloudflare QUIC, or `*.ngrok-free.app`)?

#### 2. Decision matrix

| Environment signal | Microsoft Dev Tunnels | Cloudflare Tunnel | ngrok |
| --- | --- | --- | --- |
| **Team shares Microsoft Entra ID / VS Code** | **Best fit** (`--tenant` access) | Possible (via Access) | Possible (paid/policy) |
| **Team owns a Cloudflare-managed domain** | No custom domain | **Best fit** (free persistent URL) | Paid for custom domain |
| **Needs private-by-default sharing** | **Yes** (creator-only default) | No (public; add Access) | No (public; add Traffic Policy) |
| **Needs built-in traffic/request inspector** | No | No | **Best fit** |
| **Needs Node.js programmatic startup** | CLI only | CLI (or `untun` wrapper) | **Official Node.js SDK** |
| **No account / fastest ad-hoc test** | Requires MS/GitHub login | **Best fit** (Quick Tunnel) | Requires account + token |
| **Remote MCP / native client caveat** | Anti-phishing interstitial on first visit; test non-interactive headers or `devtunnel connect` | Access login redirects break MCP/WS; use service tokens or `cloudflared access tcp` | Free tier shows browser interstitial; test `ngrok-skip-browser-warning` header |
| **Main blocker** | Public preview (no SLA); requires MS/GitHub auth | Named tunnel needs a domain on Cloudflare | Free tier data/request limits |

#### 3. Selection order

Evaluate options in this priority order and stop at the first viable match:

1. **Existing repo or environment config:** If `.env` already defines `TUNNEL_TOKEN`, `NGROK_AUTHTOKEN`, or a saved Dev Tunnel ID, reuse that provider.
2. **Pre-authenticated local CLI:** If only one of the three CLIs is already installed and logged in, use it to avoid blocking on account creation.
3. **Cloudflare Named Tunnel:** If the team has a Cloudflare-managed domain and wants a free, stable URL for multi-day testing (add Cloudflare Access if the endpoint should not be public).
4. **Microsoft Dev Tunnels:** If the team uses Microsoft Entra ID (or GitHub/VS Code) and wants private-by-default access without managing a domain.
5. **ngrok:** If the developer wants the lowest-friction static free dev domain, an HTTP/MCP/Socket.IO request inspector, or programmatic startup via the official Node.js SDK.
6. **Cloudflare Quick Tunnel (last resort):** If no accounts or domains are available and only a temporary URL is needed to verify the server. Note that the URL changes on restart.

Record the selected provider, start the tunnel pointing to `http://localhost:3000`, and set `PUBLIC_BASE_URL` to the resulting HTTPS URL.

#### 4. Provider setup guides

First, start the Node.js server in terminal 1:

```sh
PORT=3000 npm run dev
```

Then run the setup for the chosen provider in terminal 2:

**Option A: Cloudflare Tunnel (`cloudflared`)**

* *Named tunnel (recommended, requires Cloudflare account + domain):*

  ```sh
  cloudflared tunnel login
  cloudflared tunnel create shared-ai-dev
  cloudflared tunnel route dns shared-ai-dev ai-dev.example.com
  cloudflared tunnel run --url http://localhost:3000 shared-ai-dev
  ```

  (Alternatively, run a remotely managed tunnel created in the Cloudflare Zero Trust dashboard using `cloudflared tunnel run --token <TUNNEL_TOKEN>`.)
* *Quick tunnel (ad-hoc, no account required; URL changes on restart):*

  ```sh
  cloudflared tunnel --url http://localhost:3000
  ```

**Option B: Microsoft Dev Tunnels (`devtunnel`)**

* *Persistent tunnel (requires Microsoft or GitHub account):*

  ```sh
  devtunnel user login
  devtunnel create
  devtunnel port create -p 3000 --protocol http
  # Replace TUNNELID with the ID returned above:
  devtunnel access create TUNNELID --tenant
  devtunnel host TUNNELID
  ```

  Use `--tenant` when all teammates share a Microsoft Entra tenant; otherwise configure explicit access controls or scoped tunnel access tokens. For developer machines running remote MCP clients where direct web auth is unsuitable, `devtunnel connect TUNNELID` provides local forwarding.

**Option C: ngrok (`ngrok`)**

* *CLI with static dev domain (requires ngrok account and authtoken):*

  ```sh
  ngrok config add-authtoken <NGROK_AUTHTOKEN>
  ngrok http --url=<your-static-domain>.ngrok-free.app 3000
  ```

  (Omit `--url` for an ephemeral domain. For programmatic startup inside Node.js, you may alternatively use `@ngrok/ngrok`.)

#### 5. Access control, transport, and credentials hygiene

* **Public vs. private defaults:** Dev Tunnels are private to their creator by default until an access rule is added. Cloudflare Tunnels and ngrok endpoints are **public by default** once started—gate them with **Cloudflare Access** or **ngrok Traffic Policy** if team-only edge reachability is required. Regardless of tunnel visibility, always require valid application authentication and resource authorization on all APIs, `/mcp`, and `/socket.io` endpoints.
* **Separate auth layers:** Tunnel authorization and application authentication are separate. Test both HTTP long-polling/WebSocket upgrades (for Socket.IO) and Streamable HTTP POST/GET/SSE requests (for MCP). Remote MCP clients can typically send custom headers (such as `Authorization` or `CF-Access-Client-Id`), whereas browser WebSockets cannot freely attach custom headers.
* **Interstitials and login redirects:** Dev Tunnels and ngrok free tiers may show an anti-phishing interstitial, and Cloudflare Access returns a redirect/HTML login page when unauthenticated. Verify that neither MCP clients nor Socket.IO clients mistake an HTML response for a successful connection.
* **Credentials hygiene:** Never commit tunnel credentials to version control, including `cloudflared` credential JSON files (`~/.cloudflared/<TUNNEL-ID>.json`), `cert.pem`, `TUNNEL_TOKEN`, `NGROK_AUTHTOKEN`, or Dev Tunnel access tokens.

### Validation and hosting boundary

* Validate multiple independent authenticated clients through the tunnel: human users (owner + concurrent subscribers) via Socket.IO **and** at least two MCP clients/agents via `/mcp` (or one `/mcp` and one local `stdio`).
* Confirm Socket.IO handshake/WebSocket upgrade and MCP Streamable HTTP (`initialize`, tool call, resource read, and SSE notification) work through the tunnel.
* Restart the tunnel process (using a persistent hostname—such as a Cloudflare Named Tunnel, persistent Dev Tunnel, or ngrok static dev domain—so the URL stays stable) and recover subscriptions and missing events without losing the session or pending questions.
* Verify the host going offline produces a clear disconnected state and never implies the task succeeded.
* When moving to production, deploy the same Node.js application behind a supported production HTTPS endpoint (with persistent disk storage if using a `.db` file, or an external database server) and update `PUBLIC_BASE_URL`.
* Before introducing multiple application instances, switch from a local `.db` file to a shared networked database, attach `@socket.io/redis-adapter`, ensure MCP `/mcp` routes either run statelessly against the database or use sticky sessions/shared pub-sub for SSE streams, and preserve database replay regardless of the scale-out choice.

## Roles and authorization

| Action | Session owner | Authorized teammate | Authorized AI agent (acting for user) | Outside team |
| --- | --- | --- | --- | --- |
| View session and replay updates / read MCP resources | Yes | Yes | Yes | No |
| Subscribe to live updates | Yes | Yes | Yes (MCP resource sub) | No |
| Create session | Yes | Yes (becomes owner) | Yes (user becomes owner) | No |
| Join existing session as participant | N/A | N/A | Yes | No |
| Post agent events / ask question | N/A (via agent) | N/A (via agent) | Yes (contributor role) | No |
| Open a question to the team | Yes | No | No | No |
| Submit proposal to a team-open question | Yes | Yes | No (MVP) | No |
| Submit proposal to an owner-only question | No; use direct final answer | No | No | No |
| Accept final answer | Yes | No | No | No |
| Acknowledge answer delivery | N/A | N/A | Yes | No |
| Cancel task | Yes | No | Yes (if acting for owner) | No |

Derive identity from authentication, never a client-supplied user ID or MCP tool argument. Check team membership, session access, ownership where required, and question state on every HTTP command, MCP tool call, MCP resource read, subscription, and reconnect. Socket.IO room names such as `session:${sessionId}` are routing identifiers, not authorization controls.

When access is revoked, stop future delivery to that user and their agent tokens, and deny later reads, MCP calls, and commands. Remove affected sockets from routing rooms across active server instances (via `socketsLeave` or `disconnectSockets` over the Redis adapter). Do not expose raw credentials, environment secrets, or private agent reasoning through shared output.

## Suggested data model

Reuse current entities where possible. All timestamps use UTC; IDs are opaque identifiers consistent with the project. Implement the entities and constraints below in the local SQLite `.db` schema (or the idiomatic equivalents of the chosen database).

| Entity | Minimum fields |
| --- | --- |
| Session | `id`, `teamId`, `ownerUserId`, `title?`, `status`, `createdAt`, `updatedAt`, `version` |
| AgentParticipant | `id`, `sessionId`, `runId`, `userId`, `agentName`, `role` (`contributor` \| `observer`), `joinedAt`, `lastSeenAt` |
| SessionSubscription | `sessionId`, `userId`, `createdAt` |
| Question | `id`, `sessionId`, `runId`, `agentRequestId`, `createdByAgentId`, `prompt`, `inputSchema`, `status`, `version`, `createdAt`, `openedToTeamAt` |
| AnswerProposal | `id`, `questionId`, `authorUserId`, `answer`, `createdAt` |
| FinalAnswer | `id`, `questionId`, `acceptedByUserId`, `sourceProposalId?`, `answer`, `acceptedAt` |
| AnswerDelivery | `id`, `finalAnswerId`, `status`, `attemptCount`, `lastError?`, `deliveredAt?`, `ackedByAgentId?` |
| SessionEvent | `eventId`, `sessionId`, `sequence`, `actorType` (`user` \| `agent` \| `system`), `actorId`, `type`, `payload`, `occurredAt` |
| Notification | `id`, `recipientUserId`, `sessionId`, `questionId`, `type`, `createdAt`, `readAt?` |
| OutboxRecord | `id`, `kind`, `payload`, `status`, `attemptCount`, `nextAttemptAt` |
| IdempotencyRecord | `key`, `actorId`, `operation`, `resourceId`, `payloadHash`, `response`, `createdAt` |

Persist structured answers matching the agent's `inputSchema`, not only free text. The MVP UI must support the question types declared in the schema (or gracefully render structured JSON fallback for unsupported custom types). Do not allow a collaborative proposal to bypass existing tool-execution approval rules.

Required constraints:

* Unique session subscription per `(sessionId, userId)`.
* Unique question per `(sessionId, runId, agentRequestId)` to deduplicate repeated agent `ask_question` calls.
* At most one final answer per question.
* Unique event sequence per session, allocated with concurrency-safe ordering.
* Unique idempotency key per `(actorId, operation, resourceId, key)`.
* Proposal, question, session, participant, and team relationships must be validated on writes.
* A selected proposal must belong to the question being answered.

## State and concurrency

Question states: `owner_only`, `team_open`, `answered`, `cancelled`, `invalidated`.

Allowed transitions:

* `owner_only -> team_open`: owner chooses Ask team.
* `owner_only -> answered`: owner submits a direct final answer.
* `team_open -> answered`: owner accepts a final answer.
* Any pending state -> `cancelled`: task is cancelled.
* Any pending state -> `invalidated`: the agent request is no longer valid.
* Terminal question states do not reopen. A later agent request creates a new question.

Track answer delivery separately: `pending`, `delivering`, `delivered`, `failed`, and `uncertain` if an agent retrieves an answer without confirming `ack_answer_delivery`. An answered question does not imply that the agent has resumed. Show delivery failure or uncertainty to the owner.

Use an atomic database transaction and the engine's concurrency-control primitive—such as `BEGIN IMMEDIATE` + conditional `UPDATE ... WHERE status IN ('owner_only', 'team_open') AND version = ?` in SQLite (or row/document locks in external databases)—to accept an answer only while the question is pending and the session is still eligible for input. In that transaction, persist the final answer, question transition, `AnswerDelivery` (`pending`), session event, and delivery outbox job. Coordinate session cancellation with this same invariant so cancellation and acceptance cannot both proceed inconsistently.

Require an idempotency key for mutation commands (both HTTP and critical MCP tools). Scope it to the authenticated actor and operation/resource. A retry of the same key and payload returns the recorded outcome; reuse with a different payload returns a conflict. Competing final answers return `409 Conflict` after the first successful acceptance. Never deliver a second different answer to an agent because of a double-click, reconnect, or duplicate outbox delivery.

## Suggested HTTP API surface (Human Web UI)

Paths are illustrative; adapt to existing route conventions.

| Method and path | Behavior |
| --- | --- |
| `POST /sessions` | Create session (optional UI-initiated start) |
| `GET /sessions/{sessionId}` | Return authorized session snapshot, participating agents, and pending questions |
| `POST /sessions/{sessionId}/subscriptions` | Persist current user's subscription |
| `DELETE /sessions/{sessionId}/subscriptions/me` | Remove current user's subscription |
| `GET /sessions/{sessionId}/events?after={sequence}` | Replay ordered, paginated events |
| `GET /sessions/{sessionId}/questions/{questionId}` | Return question, proposals, final answer, and delivery state |
| `POST /sessions/{sessionId}/questions/{questionId}/open-to-team` | Owner opens pending question to team |
| `POST /sessions/{sessionId}/questions/{questionId}/proposals` | Add proposal to pending team-open question |
| `POST /sessions/{sessionId}/questions/{questionId}/answer` | Owner accepts direct or proposal-based final answer |
| `POST /sessions/{sessionId}/cancel` | Owner cancels session and pending questions |
| `GET /notifications` | Retrieve current user's durable notifications |

An answer command includes `answer`, optional `sourceProposalId`, and the expected question version. Validate answer content against the question's `inputSchema`. If the owner edits a proposal, store the final content separately and retain its proposal reference for attribution.

Return the latest resource version on success. Use validation errors for invalid inputs, forbidden/not-found responses consistent with current authorization conventions, and conflicts for stale versions or resolved questions.

## Real-time event contract

Persist events before publishing them. An illustrative envelope:

```json
{
  "schemaVersion": 1,
  "eventId": "evt_example",
  "sessionId": "session_example",
  "sequence": 42,
  "actorType": "user",
  "actorId": "usr_alice",
  "type": "question.opened_to_team",
  "occurredAt": "2026-12-16T06:00:00Z",
  "payload": {
    "questionId": "question_example",
    "status": "team_open",
    "version": 2
  }
}
```

Suggested events: `session.created`, `session.status_changed`, `agent.joined`, `task.output_appended`, `agent.note`, `agent.handoff`, `question.created`, `question.opened_to_team`, `answer.proposed`, `question.answered`, `answer.delivery_changed`, `question.cancelled`, and `question.invalidated`.

Use an authenticated per-user room (`user:${userId}`) for team notifications and an authorized per-session room (`session:${sessionId}`) for session events. Batch high-volume output where appropriate. Apply bounded buffers and client backpressure so a slow subscriber cannot block the agent or MCP server.

On reconnect, reauthorize and rejoin live routing. Establish a live buffer before replaying persisted events, obtain a consistent replay boundary, replay through that boundary, then merge buffered/live events by sequence and deduplicate by event ID. Detect gaps and request replay. If history was pruned, return an explicit resync response and a current snapshot with a consistent sequence cursor. Avoid a snapshot-then-subscribe gap that loses events.

## UI requirements

* Show session status, owner, **participating AI agents** (name, acting user, last seen), subscribers, and live output with clear actor attribution (`agent` vs. `user`).
* Show a copyable `sessionId` so the owner can easily invite another AI agent to join the shared session.
* Show the pending question (including which agent asked it) and whether it is owner-only or open to team responses.
* For the owner, show **Answer now** and **Ask team** while owner-only.
* For team-open questions, show proposals with author and timestamp; allow the owner to select or edit a final answer.
* Teammates see a proposal action only when authorized and the question is team-open.
* Label proposals as suggestions until accepted. Show the final answer and accepting owner after resolution.
* Disable duplicate submissions while requests are pending and handle stale-state conflicts by refreshing.
* Show disconnected/reconnecting status, answer delivery status (`pending`, `delivered`, `uncertain`), and recovery-required states explicitly.
* Persist notifications so offline members see unanswered team requests when they return.

## Implementation sequence for the coding agent

 1. Inspect repository instructions and existing task lifecycle, authentication, persistence, frontend, and live transport. Identify concrete files and reuse points. Default to a local **SQLite (`.db`)** file for single-host persistence unless the repository already uses another database; confirm with the user if they prefer an external database server before proceeding with persistence changes.
 2. Initialize or extend the Node.js HTTP server, `@modelcontextprotocol/sdk` MCP server (Streamable HTTP at `/mcp` + optional `stdio` proxy), Socket.IO server, local environment configuration (including `*.db*` in `.gitignore`), and health endpoints. Run the tunnel pre-flight environment check, select the appropriate provider (**Cloudflare Tunnel**, **Microsoft Dev Tunnels**, or **ngrok**) using the decision matrix, and document the chosen provider, access rules, hosting, and actual public base URL. If account access is unavailable, complete local implementation and setup templates, then identify the exact external setup remaining.
 3. Add database schemas/migrations (with required SQLite `PRAGMA` settings when using `.db`), domain rules, idempotency storage, and transactional answer acceptance.
 4. Implement shared application services (session, agent participation, question, outbox, notifications).
 5. Implement the MCP server tools and resources (`create_session`, `join_session`, `post_session_event`, `ask_question`, `get_question_status`, `ack_answer_delivery`, `get_session_events`, `update_session_status`, and `session://` resources) with authentication and `zod` validation.
 6. Add authenticated HTTP APIs and resource authorization for the human-facing web UI.
 7. Add outbox publication, durable notifications, Socket.IO event replay, MCP resource-update notifications, and reconnect handling.
 8. Implement the owner and teammate UI flows (including participating agents display and copyable `sessionId`).
 9. Run relevant automated tests (e.g., Vitest/Jest) and repository-required checks. Demonstrate end-to-end with **multiple authenticated human users** and **at least two separate MCP clients/agents** sharing one session (e.g., via MCP Inspector, a test MCP client, or two IDE/CLI agents).
10. Summarize files changed, database/migrations, sample MCP client config, tunnel configuration, checks run, and any limitations. Do not silently omit a required capability.

## Acceptance criteria and meaningful tests

* \[ \] Node.js server builds and starts reproducibly with validated configuration and no .NET server dependency.
* \[ \] Local SQLite (`.db`) persistence (with WAL mode, busy timeout, foreign keys, and `.gitignore` rules) or the user-chosen database is configured, and all uniqueness constraints and atomic transitions are enforced.
* \[ \] The MCP server starts over Streamable HTTP (`/mcp`) using `@modelcontextprotocol/sdk` (and any optional `stdio` proxy delegates over HTTP rather than opening a competing DB handle or keeping in-memory state).
* \[ \] Two independent MCP clients/agents can connect, share one session (`create_session` + `join_session`), read each other's events via `session://{sessionId}/events`, and post attributed updates.
* \[ \] MCP tools reject unauthenticated requests, reject cross-team access, and ignore any client-supplied `userId` or `teamId`.
* \[ \] `ask_question` works asynchronously (returning `waiting_for_input` without timing out) and deduplicates retries by `(sessionId, runId, agentRequestId)`.
* \[ \] When the owner accepts a final answer, the agent can retrieve it via MCP notification or `get_question_status` and confirm receipt via `ack_answer_delivery`.
* \[ \] The tunnel provider (Cloudflare Tunnel, Microsoft Dev Tunnels, or ngrok) is selected based on the environment pre-flight check and documented with its setup and access rules.
* \[ \] Real Socket.IO and MCP clients connect through the selected tunnel with valid credentials; unauthorized access is rejected.
* \[ \] Restarting the tunnel process (using a persistent hostname) triggers reconnect and replay without losing the session or pending questions.
* \[ \] Origin ports remain private and credentials (including `TUNNEL_TOKEN`, tunnel JSON/`cert.pem` files, `NGROK_AUTHTOKEN`, and Dev Tunnel tokens) are absent from committed artifacts.
* \[ \] One owner can have a session; any number of authorized teammates can subscribe and see live updates.
* \[ \] An unrelated user or agent cannot read, subscribe, join, propose, accept, or cancel across team boundaries.
* \[ \] Before Ask team, teammates cannot submit proposals or resume the agent.
* \[ \] Ask team creates one durable notification per eligible recipient and delivers live notifications to connected recipients.
* \[ \] Multiple teammates can propose answers without resuming the agent; an AI agent cannot accept a final answer on its own.
* \[ \] The owner can choose or edit one proposal; attribution and final content remain accurate.
* \[ \] Simultaneous final submissions, duplicate commands, and retried jobs cannot create multiple final answers or deliver conflicting replies.
* \[ \] A proposal from another question is rejected.
* \[ \] Cancellation races, late proposals, and stale answer submissions produce consistent terminal state.
* \[ \] Owner disconnection or MCP client restart does not lose the session or pending question.
* \[ \] Reconnect during active output recovers events in order without gaps or duplicate UI entries.
* \[ \] A crash between committing an answer and publishing/delivering it is recovered through durable outbox jobs.
* \[ \] Unacknowledged answer delivery is exposed as `delivering`/`uncertain` until confirmed by `ack_answer_delivery`.
* \[ \] Membership revocation blocks subsequent reads, HTTP commands, MCP calls, and live delivery.

## References

* Model Context Protocol (MCP) specification: https://modelcontextprotocol.io/specification
* MCP TypeScript SDK (`@modelcontextprotocol/sdk`): https://github.com/modelcontextprotocol/typescript-sdk
* MCP Transports (Streamable HTTP & stdio): https://modelcontextprotocol.io/specification/draft/basic/transports
* MCP Authorization: https://modelcontextprotocol.io/specification/draft/basic/authorization
* SQLite Write-Ahead Logging (WAL): https://www.sqlite.org/wal.html
* Socket.IO server initialization: https://socket.io/docs/v4/server-initialization/
* Socket.IO client API: https://socket.io/docs/v4/client-api/
* Socket.IO middlewares and authentication: https://socket.io/docs/v4/middlewares/
* Socket.IO rooms: https://socket.io/docs/v4/rooms/
* Socket.IO Redis adapter: https://socket.io/docs/v4/redis-adapter/
* Cloudflare Tunnel overview: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/
* Cloudflare Access overview: https://developers.cloudflare.com/cloudflare-one/policies/access/
* Microsoft Dev Tunnels overview: https://learn.microsoft.com/azure/developer/dev-tunnels/overview
* ngrok getting started: https://ngrok.com/docs/getting-started/

This brief defines proposed product behavior. It does not assert that the current repository already supports these capabilities.