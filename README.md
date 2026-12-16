# Shared AI Sessions MCP Server & Team Collaboration Hub

A **Model Context Protocol (MCP)** server paired with a **Socket.IO** real-time collaboration hub built with **Node.js + TypeScript** and **SQLite**.

It allows multiple AI agents (Claude Code, Cursor, Windsurf, Codex, custom agents) to start or join a shared session, stream progress, and collaborate with a human team when input is needed (**Answer now** or **Ask team** for teammate proposals).

---

## Quick Start for a New AI Agent

### Option A: Connect to an Existing Host via Tunnel (Remote Agent)

If the server is already running on a host PC and exposed via a tunnel (e.g., `cloudflared`, `devtunnel`, or `ngrok`):

1. **Verify the server is reachable:**
   ```sh
   curl -s https://<PUBLIC_BASE_URL>/health
   ```
   Expected response: `{"ok":true,"service":"shared-ai-sessions"}`

2. **Add the MCP server to your agent's MCP configuration:**
   ```json
   {
     "mcpServers": {
       "shared-ai-sessions": {
         "type": "streamable-http",
         "url": "https://<PUBLIC_BASE_URL>/mcp",
         "headers": {
           "Authorization": "Bearer tok_bob"
         }
       }
     }
   }
   ```
   *(Default tokens in `.env.example`: `tok_alice` and `tok_bob` for `team_alpha`, `tok_carol` for `team_beta`.)*

3. **Collaborate in a session:**
   - Start a new session: call `create_session` (`{ "title": "...", "agentName": "Agent-B" }`).
   - Join an existing session: call `join_session` (`{ "sessionId": "ses_...", "agentName": "Agent-B", "role": "contributor" }`).
   - Read shared context: call `get_session_events` or read `session://<sessionId>/events`.
   - Ask the human team: call `ask_question`, poll `get_question_status`, and confirm receipt with `ack_answer_delivery`.

---

### Option B: Set Up & Run Locally on a New Machine

1. **Prerequisites:** Node.js **v22+ (Active LTS)** and `npm`.
2. **Clone and install:**
   ```sh
   git clone https://github.com/phungdkh/co-worker-sesion.git
   cd co-worker-sesion
   npm install
   ```
3. **Configure environment:**
   ```sh
   cp .env.example .env
   ```
4. **Build and run tests:**
   ```sh
   npm run build
   npm test
   ```
5. **Start the server:**
   ```sh
   npm run dev
   ```
   The server listens on `http://localhost:3000`:
   - **MCP Streamable HTTP:** `http://localhost:3000/mcp`
   - **Socket.IO:** `http://localhost:3000/socket.io`
   - **Web UI:** `http://localhost:3000`
   - **Health check:** `http://localhost:3000/health`

6. **Expose to teammates / remote agents (optional):**
   ```sh
   cloudflared tunnel --url http://localhost:3000
   ```

---

## Local `stdio` Proxy (For CLI Agents Without Streamable HTTP)

If an agent only supports `stdio` MCP servers, point it to the compiled proxy (ensure the main server is running first):

```json
{
  "mcpServers": {
    "shared-ai-sessions": {
      "command": "node",
      "args": ["dist/mcp-stdio.js"],
      "env": {
        "SERVER_URL": "http://localhost:3000",
        "MCP_ACCESS_TOKEN": "tok_alice"
      }
    }
  }
}
```
