# Shared AI Sessions and Team Question Collaboration

## Purpose

Extend the existing agentic workflow so one team member can start an AI task, other authorized teammates can subscribe to its session, and the session owner can either answer an agent question directly or ask the team for proposed answers.

This document is an implementation brief for an agent working in an existing codebase. Inspect the current architecture before changing code. Adapt the names and interfaces below to existing conventions, preserve existing single-user behavior, and reuse existing infrastructure where practical.

## Product scenario

A team of any size can collaborate on a session. Alice starts a task and becomes its session owner. Other authorized team members may subscribe to follow progress. When the agent requests input, Alice can answer immediately or choose **Ask team**. Teammates can then propose answers. Alice selects a proposal or writes an edited final answer. Only the accepted final answer is sent to the waiting agent.

## MVP decisions and assumptions

- A session belongs to one team and has one owner.
- Subscription enables live updates; it does not grant permission to control the agent.
- Agent questions initially require an owner response. Opening a question to the team explicitly enables proposals.
- The owner chooses the final answer. Do not implement first-response-wins or automatic voting in the MVP.
- Multiple proposals are allowed; each proposal records its author and creation time.
- Teammates can view session updates and question text according to session access. **Ask team** changes response permissions and sends a team notification; it is not a confidentiality boundary for question text in this MVP.
- Notify all currently authorized team members when the owner chooses **Ask team**, including members who are not currently subscribed. Persist notifications for later retrieval; deliver live notifications to connected members.
- A closed browser or disconnected owner must not terminate a running agent task or discard a pending question.
- No automatic answer, expiry, or reassignment is required. A question remains pending until answered, cancelled with the task, or invalidated by the agent.
- Ownership transfer, voting, external channels, and background mobile push are future features.

## User workflow

1. The owner starts a task. Persist the session before launching the worker.
2. An authorized teammate opens the session and subscribes to updates.
3. The worker receives a structured input request from the agent adapter.
4. Persist the question with its agent request correlation and put the relevant task/run into `waiting_for_input`. Notify session subscribers and the owner.
5. The owner chooses one action:
   - **Answer now:** submit a final answer directly.
   - **Ask team:** change the question from `owner_only` to `team_open`, persist team notifications, and broadcast the change.
6. For a team-open question, authorized teammates submit proposals. Proposals appear in real time and do not resume the agent.
7. The owner selects a proposal or enters an edited final answer, then confirms **Send answer to agent**.
8. The server atomically accepts one final answer and queues its delivery to the corresponding agent request.
9. The worker delivers the answer, records the delivery outcome, and resumes the task when the adapter confirms acceptance.
10. All subscribers see question resolution and subsequent task updates.

```mermaid
flowchart TD
    A["Agent requests input"] --> B["Owner reviews question"]
    B --> C["Answer directly"]
    B --> D["Ask team"]
    D --> E["Teammates propose answers"]
    E --> F["Owner selects or edits answer"]
    C --> G["Accept final answer"]
    F --> G
    G --> H["Deliver answer to agent"]
    H --> I["Agent resumes"]
```

## Architecture

Required real-time stack: **.NET 10 + ASP.NET Core SignalR**, exposed for team development through **Microsoft Dev Tunnels**. The server must not require Node.js, Socket.IO, or Cloudflare. Integrate the hub into the existing ASP.NET Core backend where practical, reusing authentication and application services. Preserve existing storage; PostgreSQL remains the default for new durable application storage. A single server instance works for initial development, while multi-instance production deployments for large teams should use a supported SignalR backplane (such as Redis) and batched/paginated fan-out for notifications and proposals.

Dev Tunnels is for development and testing, not production workloads; Microsoft documents it as public preview without an SLA. Keep the public base URL configurable so the same SignalR application can later move to a production host.

| Component | Responsibility |
| --- | --- |
| Authenticated API | Validate commands, authorization, and request idempotency |
| Session service | Session lifecycle, ownership, team access, and subscriptions |
| Question service | Question lifecycle, proposals, and final answer acceptance |
| Agent worker and adapter | Agent execution, structured input requests, correlated replies |
| Real-time gateway | Authorized delivery of persisted events to connected clients |
| Database | Durable session state, questions, proposals, notifications, event history, and delivery jobs |
| Outbox dispatcher | Retry event publication and answer delivery after committed state changes |

Use authenticated HTTP commands for durable writes and SignalR for live notifications. Keep business rules in application services rather than hub methods. Publish from background workers through `IHubContext<SessionHub>` after durable commits. The database is authoritative; live delivery is an optimization for responsiveness.

## SignalR initialization and Dev Tunnels exposure

### Deployment topology

```mermaid
flowchart TD
    A["Team clients"] -->|HTTPS and SignalR| B["Dev Tunnels public endpoint"]
    B --> C["devtunnel host process"]
    C --> D["ASP.NET Core API and SignalR hub"]
    D --> E["Application services and agent worker"]
    E --> F["Database and durable outbox"]
```

Start with one server instance on the developer host. Bind Kestrel to `http://localhost:5000`; the tunnel exposes that port through its generated HTTPS endpoint. Keep the server, tunnel host, and agent worker running. No router port forwarding or custom domain is required. A browser frontend may use JavaScript build tooling, but the real-time server itself has no Node.js runtime dependency.

### Required project deliverables

- Reuse the existing ASP.NET Core host or create a .NET 10 web project using repository conventions.
- Register SignalR with `AddSignalR()` and map an authorized `SessionHub` at `/hubs/sessions`.
- Configure authentication/authorization middleware and resource policies. Use `CloseOnAuthenticationExpiration` where appropriate, and separately handle access revocation.
- Provide development configuration examples, startup commands, a tunnel setup guide, health endpoints, and tests for the authorization and collaboration rules.
- Expose minimal liveness information. Do not expose secrets, debug consoles, raw exception pages, or internal management endpoints over the tunnel.
- Use `appsettings` conventions and environment overrides; keep credentials in user secrets or a deployment secret store.
- Example settings: `ASPNETCORE_URLS=http://localhost:5000`, `Realtime:PublicBaseUrl=<actual tunnel HTTPS URL>`, `Realtime:HubPath=/hubs/sessions`, plus explicit frontend allowed origins and existing identity provider configuration.
- Handle the external HTTPS scheme correctly if the local origin uses HTTP. Configure trusted proxy handling as appropriate; avoid HTTPS redirect loops and do not trust arbitrary forwarded headers from direct callers.

### Hub contract and connection lifecycle

| Direction | Method or event | Purpose |
| --- | --- | --- |
| Client to hub | `SubscribeSession(sessionId, afterSequence)` | Authorize access, join routing, and initiate consistent replay |
| Client to hub | `UnsubscribeSession(sessionId)` | Leave live routing for this connection |
| Server to client | `SessionEvent(envelope)` | Deliver the persisted event envelope defined below |
| Server to client | `NotificationCreated(notification)` | Notify a user of a team question |

Use `Clients.User(userId)` for personal notifications and authorized `session:{sessionId}` groups for session events. Configure a unique, trusted user identifier if the default claim mapping does not fit the identity system. Multiple devices for one user may receive the same notification.

Persist subscription preferences through the HTTP subscription API. Group membership is ephemeral routing state, not database authorization. On reconnect, reauthorize and restore subscriptions using last processed sequence cursors. Removing the durable subscription must stop session delivery across the user's affected connections.

Use the existing bearer or cookie authentication system. For a browser bearer client, supply `accessTokenFactory`. Configure JWT bearer handling for SignalR's `access_token` query parameter only on the hub path where required for browser WebSocket/SSE transports. Do not log bearer query tokens. Keep explicit CORS origins and credentials behavior appropriate to the chosen authentication; validate WebSocket origins separately. Origin checks do not replace authentication.

Example browser client integration with the compatible `@microsoft/signalr` package:

```typescript
import { HubConnectionBuilder } from '@microsoft/signalr';

const connection = new HubConnectionBuilder()
  .withUrl(`${publicRealtimeBaseUrl}/hubs/sessions`, {
    accessTokenFactory: () => authStore.getValidAccessToken(),
  })
  .withAutomaticReconnect()
  .build();

connection.on('SessionEvent', handlePersistedSessionEvent);
connection.on('NotificationCreated', handleNotification);

async function subscribe() {
  await connection.invoke('SubscribeSession', currentSessionId, lastProcessedSequence);
}

connection.onreconnected(subscribe);
// Called by the application's initial-start retry controller:
await connection.start();
await subscribe();
```

Variables and handlers above are application integration points. Automatic reconnect does not retry the initial `start()` failure; implement bounded initial retry and an explicit reconnect UI after retries are exhausted. Register event handlers before starting, and avoid duplicate handlers during retries. Do not assume automatic reconnect restores groups or recovers all missed events.

Use SignalR clients, not Socket.IO or raw WebSocket clients. .NET and browser clients are suitable starting points. If Flutter is required, evaluate a maintained compatible third-party SignalR client and verify authentication, reconnection, and serialization on each target platform before choosing its version.

Keep message size limits, schema validation, heartbeat settings, per-user rate limits, and bounded output buffers configurable. Durable state and application idempotency remain necessary even with transport reconnect features.

### Dev Tunnels setup

Install the official `devtunnel` CLI for the host OS. These are setup instructions for the implementing agent/operator, not evidence that a tunnel has already been created.

For repeatable team development, create and reuse a persistent tunnel. Record its actual ID rather than depending on the last-used tunnel after initial setup:

```sh
# In terminal 1, from the ASP.NET Core project directory:
dotnet run --no-launch-profile --urls http://localhost:5000

# In terminal 2:
devtunnel user login
devtunnel create
devtunnel port create -p 5000 --protocol http
# Replace TUNNELID with the ID returned above:
devtunnel access create TUNNELID --tenant
devtunnel host TUNNELID
```

The tenant rule is appropriate when all teammates belong to the same Microsoft Entra tenant. For another identity arrangement, configure supported explicit access controls or scoped tunnel access tokens. Default tunnels are accessible only to their creator, so teammates need an access rule. Persistent resources still have lifecycle/expiration settings; document renewal and inspect the actual returned hostname rather than inventing one.

Configure the application's public base URL using the HTTPS URL printed by the host command. Clients connect at that URL plus `/hubs/sessions`; keep negotiation, transport endpoints, and query parameters intact. Verify with an actual SignalR client, not only an HTTP health check.

Tunnel authorization and application authentication are separate. Test relay login/credentials on negotiation and WebSocket/SSE/polling requests with each intended client. Browser WebSockets cannot freely attach custom headers, so do not assume a tunnel access-token header works identically on every transport. An authorized CLI `devtunnel connect TUNNELID` local-forwarding workflow is another option for developer machines when direct web authentication is unsuitable.

Dev Tunnels may show an anti-phishing interstitial on a first browser visit. Verify this flow during setup; an HTML interstitial must not be mistaken for a successful SignalR connection. Consult the documented noninteractive request behavior for native clients.

If the team deliberately chooses anonymous tunnel access for a development test, treat that as public reachability only: require valid application authentication and resource authorization on APIs and the hub. Do not enable anonymous application access or commit tunnel credentials. Keep the default private tunnel policy until a usable access arrangement has been configured.

### Validation and hosting boundary

- Validate multiple independent authenticated clients, including the owner and concurrent subscribers, through the tunnel.
- Confirm SignalR negotiation and WebSocket transport work; test configured fallback transports where supported.
- Restart the tunnel host and recover subscriptions and missing events without stopping the agent run.
- Verify the host going offline produces a clear disconnected state and never implies the task succeeded.
- Keep application APIs and event history reachable under the selected authentication/access arrangement.
- When moving to production, deploy the same ASP.NET Core application behind a supported HTTPS endpoint and update the public base URL. Dev Tunnels is not the production hosting plan.
- Before introducing multiple application instances, choose a supported SignalR scale-out approach and configure connection affinity where required. A tunnel does not synchronize groups or events across servers. Preserve database replay regardless of the scale-out choice.

## Roles and authorization

| Action | Session owner | Authorized teammate | Outside team |
| --- | --- | --- | --- |
| View session and replay updates | Yes | Yes | No |
| Subscribe to live updates | Yes | Yes | No |
| Open a question to the team | Yes | No | No |
| Submit proposal to a team-open question | Yes | Yes | No |
| Submit proposal to an owner-only question | No; use direct final answer | No | No |
| Accept final answer | Yes | No | No |
| Cancel task | Yes | No | No |

Derive identity from authentication, never a client-supplied user ID. Check team membership, session access, ownership where required, and question state on every command, history read, subscription, and reconnect. SignalR group names such as `session:{sessionId}` are routing identifiers, not authorization controls.

When access is revoked, stop future delivery to that user and deny later reads and commands. Remove affected connections from routing groups across active server instances. Do not expose raw credentials, environment secrets, or private agent reasoning through shared output.

## Suggested data model

Reuse current entities where possible. All timestamps use UTC; IDs are opaque identifiers consistent with the project.

| Entity | Minimum fields |
| --- | --- |
| Session | `id`, `teamId`, `ownerUserId`, `taskId`, `status`, `createdAt`, `updatedAt`, `version` |
| SessionSubscription | `sessionId`, `userId`, `createdAt` |
| Question | `id`, `sessionId`, `runId`, `agentRequestId`, `prompt`, `inputSchema`, `status`, `version`, `createdAt`, `openedToTeamAt` |
| AnswerProposal | `id`, `questionId`, `authorUserId`, `answer`, `createdAt` |
| FinalAnswer | `id`, `questionId`, `acceptedByUserId`, `sourceProposalId?`, `answer`, `acceptedAt` |
| AnswerDelivery | `id`, `finalAnswerId`, `status`, `attemptCount`, `lastError?`, `deliveredAt?` |
| SessionEvent | `eventId`, `sessionId`, `sequence`, `type`, `payload`, `occurredAt` |
| Notification | `id`, `recipientUserId`, `sessionId`, `questionId`, `type`, `createdAt`, `readAt?` |
| OutboxRecord | `id`, `kind`, `payload`, `status`, `attemptCount`, `nextAttemptAt` |

Persist structured answers matching the agent's input schema, not only free text. The MVP UI must support the question types the current adapter actually exposes. Do not allow a collaborative proposal to bypass existing tool-execution approval rules.

Required constraints:

- Unique session subscription per `(sessionId, userId)`.
- Unique question per `(sessionId, runId, agentRequestId)` to deduplicate repeated agent events.
- At most one final answer per question.
- Unique event sequence per session, allocated with concurrency-safe ordering.
- Proposal, question, session, and team relationships must be validated on writes.
- A selected proposal must belong to the question being answered.

## State and concurrency

Question states: `owner_only`, `team_open`, `answered`, `cancelled`, `invalidated`.

Allowed transitions:

- `owner_only -> team_open`: owner chooses Ask team.
- `owner_only -> answered`: owner submits a direct final answer.
- `team_open -> answered`: owner accepts a final answer.
- Any pending state -> `cancelled`: task is cancelled.
- Any pending state -> `invalidated`: the agent request is no longer valid.
- Terminal question states do not reopen. A later agent request creates a new question.

Track answer delivery separately: `pending`, `delivering`, `delivered`, `failed`, and `uncertain` if an adapter cannot confirm whether delivery succeeded. An answered question does not imply that the agent has resumed. Show delivery failure or uncertainty to the owner.

Use a database transaction and conditional update or row lock to accept an answer only while the question is pending and the run is still eligible for input. In that transaction, persist the final answer, question transition, session event, and delivery outbox job. Coordinate task cancellation with this same invariant so cancellation and acceptance cannot both proceed inconsistently.

Require an idempotency key for mutation commands. Scope it to the authenticated user and operation/resource. A retry of the same key and payload returns the recorded outcome; reuse with a different payload returns a conflict. Competing final answers return `409 Conflict` after the first successful acceptance. Never send a second answer to the agent because of a double-click, reconnect, or duplicate outbox delivery.

## Agent adapter contract

Map these conceptual operations to the current integration:

```text
StartTask(task, sessionId) -> run reference
ObserveEvents(run reference) -> output, input request, status events
SubmitInput(run reference, agentRequestId, answer, deliveryId) -> outcome
CancelTask(run reference)
RecoverRun(run reference) -> current state and pending requests, if supported
```

Persist the mapping between product session, agent run, and pending input request. Do not assume a product session ID equals a CLI session ID. Use supported structured events or an interactive agent interface; do not infer questions by searching terminal output for question marks.

Before implementing resumability, inspect the actual agent interface. A one-way command that prints output may not accept interactive replies. If the current interface lacks a required operation, document the precise gap and implement a supported adapter path where available.

Only the worker owning the run may submit input. Support delivery deduplication through the adapter when possible. If delivery times out after the agent might have accepted it, reconcile the agent's current state before retrying. Do not claim exactly-once delivery when the underlying interface cannot support it. On worker restart, recover supported runs and pending requests; otherwise expose an explicit interrupted or recovery-required state instead of silently starting a new task.

## Suggested API surface

Paths are illustrative; adapt to existing route conventions.

| Method and path | Behavior |
| --- | --- |
| `POST /sessions` | Create session and start task |
| `GET /sessions/{sessionId}` | Return authorized session snapshot and pending questions |
| `POST /sessions/{sessionId}/subscriptions` | Persist current user's subscription |
| `DELETE /sessions/{sessionId}/subscriptions/me` | Remove current user's subscription |
| `GET /sessions/{sessionId}/events?after={sequence}` | Replay ordered, paginated events |
| `GET /sessions/{sessionId}/questions/{questionId}` | Return question, proposals, final answer, and delivery state |
| `POST /sessions/{sessionId}/questions/{questionId}/open-to-team` | Owner opens pending question to team |
| `POST /sessions/{sessionId}/questions/{questionId}/proposals` | Add proposal to pending team-open question |
| `POST /sessions/{sessionId}/questions/{questionId}/answer` | Owner accepts direct or proposal-based final answer |
| `POST /sessions/{sessionId}/cancel` | Owner cancels task and pending questions |
| `GET /notifications` | Retrieve current user's durable notifications |

An answer command includes `answer`, optional `sourceProposalId`, and the expected question version. Validate answer content against the agent input schema. If the owner edits a proposal, store the final content separately and retain its proposal reference for attribution.

Return the latest resource version on success. Use validation errors for invalid inputs, forbidden/not-found responses consistent with current authorization conventions, and conflicts for stale versions or resolved questions.

## Real-time event contract

Persist events before publishing them. An illustrative envelope:

```json
{
  "schemaVersion": 1,
  "eventId": "evt_example",
  "sessionId": "session_example",
  "sequence": 42,
  "type": "question.opened_to_team",
  "occurredAt": "2026-12-16T06:00:00Z",
  "payload": {
    "questionId": "question_example",
    "status": "team_open",
    "version": 2
  }
}
```

Suggested events: `session.created`, `session.status_changed`, `task.output_appended`, `question.created`, `question.opened_to_team`, `answer.proposed`, `question.answered`, `answer.delivery_changed`, `question.cancelled`, and `question.invalidated`.

Use an authenticated per-user channel for team notifications and an authorized per-session channel for session events. Batch high-volume output where appropriate. Apply bounded buffers and client backpressure so a slow subscriber cannot block the agent.

On reconnect, reauthorize and rejoin live routing. Establish a live buffer before replaying persisted events, obtain a consistent replay boundary, replay through that boundary, then merge buffered/live events by sequence and deduplicate by event ID. Detect gaps and request replay. If history was pruned, return an explicit resync response and a current snapshot with a consistent sequence cursor. Avoid a snapshot-then-subscribe gap that loses events.

## UI requirements

- Show task status, owner, subscribers, and live output.
- Show the pending question and whether it is owner-only or open to team responses.
- For the owner, show **Answer now** and **Ask team** while owner-only.
- For team-open questions, show proposals with author and timestamp; allow the owner to select or edit a final answer.
- Teammates see a proposal action only when authorized and the question is team-open.
- Label proposals as suggestions until accepted. Show the final answer and accepting owner after resolution.
- Disable duplicate submissions while requests are pending and handle stale-state conflicts by refreshing.
- Show disconnected/reconnecting status, answer delivery failures, and recovery-required states explicitly.
- Persist notifications so offline members see unanswered team requests when they return.

## Implementation sequence for the coding agent

1. Inspect repository instructions and existing task lifecycle, agent adapters, authentication, persistence, frontend, and live transport. Identify concrete files and reuse points.
2. Initialize or extend the ASP.NET Core SignalR host, local configuration, and health endpoints. Document Dev Tunnels creation, access rules, hosting, and the actual public base URL. If account access is unavailable, complete local implementation and setup templates, then identify the exact external setup remaining.
3. Report any unsupported agent interaction or recovery capability. Resolve routine implementation choices using existing conventions.
4. Add migrations, domain rules, and transactional answer acceptance.
5. Add authenticated APIs and resource authorization.
6. Integrate structured input requests and correlated answer delivery with the agent worker.
7. Add outbox publication, durable notifications, event replay, and reconnect handling.
8. Implement the owner and teammate UI flows.
9. Run relevant automated tests and repository-required checks. Demonstrate with multiple users across separate authenticated clients.
10. Summarize files changed, migrations/configuration, checks run, and any actual adapter limitations. Do not silently omit a required capability.


## Acceptance criteria and meaningful tests

- [ ] ASP.NET Core server builds and starts reproducibly with validated configuration and no Node.js server dependency.
- [ ] A real SignalR client connects through Dev Tunnels with the required tunnel access and valid application credentials; unauthorized access is rejected.
- [ ] SignalR negotiation, WebSocket transport, and any configured fallback transports work through the tunnel.
- [ ] Restarting the tunnel host triggers reconnect and replay without terminating the agent run.
- [ ] Origin ports remain private and credentials are absent from committed artifacts.
- [ ] One owner can start a session; any number of authorized teammates can subscribe and see live updates.
- [ ] An unrelated user cannot read, subscribe, propose, accept, or cancel across team boundaries.
- [ ] A structured agent question persists with the correct run/request correlation.
- [ ] The owner can answer directly, and the corresponding agent request receives that answer.
- [ ] Before Ask team, teammates cannot submit proposals or resume the agent.
- [ ] Ask team creates one durable notification per eligible recipient and delivers live notifications to connected recipients.
- [ ] Multiple teammates can propose answers without resuming the agent.
- [ ] The owner can choose or edit one proposal; attribution and final content remain accurate.
- [ ] Simultaneous final submissions, duplicate commands, and retried jobs cannot create multiple final answers or knowingly deliver multiple replies.
- [ ] A proposal from another question is rejected.
- [ ] Cancellation races, late proposals, and stale answer submissions produce consistent terminal state.
- [ ] Owner disconnection does not terminate the task or lose the pending question.
- [ ] Reconnect during active output recovers events in order without gaps or duplicate UI entries.
- [ ] A crash between committing an answer and publishing/delivering it is recovered through durable jobs.
- [ ] Ambiguous agent delivery is reconciled or exposed as uncertain; it is not blindly retried.
- [ ] Membership revocation blocks subsequent reads/commands and live delivery.
- [ ] Existing single-user task execution continues to work.

## References

- SignalR platform support: https://learn.microsoft.com/aspnet/core/signalr/supported-platforms?view=aspnetcore-10.0
- SignalR authentication: https://learn.microsoft.com/aspnet/core/signalr/authn-and-authz?view=aspnetcore-10.0
- SignalR JavaScript client and reconnection: https://learn.microsoft.com/aspnet/core/signalr/javascript-client?view=aspnetcore-10.0
- SignalR groups: https://learn.microsoft.com/aspnet/core/signalr/groups?view=aspnetcore-10.0
- Dev Tunnels intended usage: https://learn.microsoft.com/azure/developer/dev-tunnels/overview
- Dev Tunnels setup and access commands: https://learn.microsoft.com/azure/developer/dev-tunnels/cli-commands
- Dev Tunnels security and web forwarding: https://learn.microsoft.com/azure/developer/dev-tunnels/security

This brief defines proposed product behavior. It does not assert that the current repository or agent integration already supports these capabilities.
