import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { io as ioClient } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp, type AppInstance } from '../src/app.js';
import { loadConfig } from '../src/config.js';

describe('Shared AI Sessions MCP Server & Collaboration Hub', () => {
  let instance: AppInstance;
  let baseUrl: string;
  let tempDir: string;

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'co-worker-session-test-'));
    const agyDir = path.join(tempDir, 'agy');
    const codexDir = path.join(tempDir, 'codex');
    const claudeDir = path.join(tempDir, 'claude');

    // Seed agy session
    const agyLogs = path.join(agyDir, 'agy-ses-1', '.system_generated', 'logs');
    fs.mkdirSync(agyLogs, { recursive: true });
    fs.writeFileSync(
      path.join(agyLogs, 'transcript.jsonl'),
      [
        JSON.stringify({
          type: 'USER_INPUT',
          created_at: '2026-12-18T03:00:00Z',
          content: '<USER_REQUEST>\nFix the login bug\n</USER_REQUEST>',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-18T03:00:01Z',
          tool_calls: [{ name: 'read_file', args: { Path: 'src/auth.ts' } }],
        }),
        JSON.stringify({
          type: 'GENERIC',
          created_at: '2026-12-18T03:00:02Z',
          content: 'export function auth() {}',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-18T03:00:03Z',
          response: 'Fixed the token check in src/auth.ts.',
        }),
      ].join('\n'),
      'utf8'
    );

    // Seed codex session
    const codexDayDir = path.join(codexDir, '2026', '12', '18');
    fs.mkdirSync(codexDayDir, { recursive: true });
    fs.writeFileSync(
      path.join(codexDayDir, 'rollout-2026-12-18-codex-ses-1.jsonl'),
      [
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-18T04:00:00Z',
          payload: { type: 'user_message', message: 'Add health check endpoint' },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-18T04:00:01Z',
          payload: { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"npm test"}' },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-18T04:00:02Z',
          payload: { type: 'function_call_output', output: 'All tests passed' },
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-18T04:00:03Z',
          payload: { type: 'agent_message', message: 'Added /health and verified tests.' },
        }),
      ].join('\n'),
      'utf8'
    );

    // Seed claude session
    const claudeProjDir = path.join(claudeDir, 'my-project');
    fs.mkdirSync(claudeProjDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeProjDir, 'claude-ses-1.jsonl'),
      [
        JSON.stringify({
          type: 'user',
          timestamp: '2026-12-18T05:00:00Z',
          message: { role: 'user', content: 'Refactor db.ts' },
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-18T05:00:01Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'tool_use', name: 'Edit', input: { file_path: 'src/db.ts' } },
              { type: 'text', text: 'Refactored src/db.ts cleanly.' },
            ],
          },
        }),
      ].join('\n'),
      'utf8'
    );

    const config = loadConfig({
      AUTH_TOKENS_JSON: JSON.stringify({
        tok_alice: { userId: 'usr_alice', teamId: 'team_alpha', name: 'Alice' },
        tok_bob: { userId: 'usr_bob', teamId: 'team_alpha', name: 'Bob' },
        tok_carol: { userId: 'usr_carol', teamId: 'team_beta', name: 'Carol' },
      }),
      PORT: '3000',
      DATABASE_URL: ':memory:',
      PUBLIC_BASE_URL: 'http://localhost:3000',
      AGY_SESSIONS_DIR: agyDir,
      CODEX_SESSIONS_DIR: codexDir,
      CLAUDE_SESSIONS_DIR: claudeDir,
    });
    instance = createApp(config);
    await new Promise<void>((resolve) => {
      instance.httpServer.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = instance.httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 3000;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await instance.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('has no demo credentials by default and returns only authenticated account metadata', async () => {
    expect(loadConfig({}).AUTH_TOKENS_JSON).toEqual({});
    const denied = await fetch(baseUrl + '/me');
    expect(denied.status).toBe(401);
    const response = await fetch(baseUrl + '/me', { headers: { Authorization: 'Bearer tok_alice' } });
    expect(response.status).toBe(200);
    const account = await response.json();
    expect(account.user.userId).toBe('usr_alice');
    expect(account.members.map((member: { userId: string }) => member.userId).sort()).toEqual(['usr_alice', 'usr_bob']);
    expect(account.realtimePath).toBe('/socket.io');
    expect(JSON.stringify(account)).not.toContain('tok_');
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  async function connectMcp(token: string) {
    const client = new Client({ name: 'test-agent', version: '0.1.0' });
    const transport = new StreamableHTTPClientTransport(new URL('/mcp', baseUrl), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    await client.connect(transport);
    return { client, transport };
  }

  function parseToolText(res: Awaited<ReturnType<Client['callTool']>>) {
    const content = res.content as Array<{ type: string; text: string }>;
    return JSON.parse(content[0].text);
  }

  it('supports multi-agent MCP sharing, Ask team proposals, Socket.IO, and ack_answer_delivery', async () => {
    const agentA = await connectMcp('tok_alice');
    const agentB = await connectMcp('tok_bob');

    // 1. Agent A creates session
    const created = parseToolText(
      await agentA.client.callTool({
        name: 'create_session',
        arguments: { title: 'Deploy API', agentName: 'Claude-Alice', idempotencyKey: 'k1' },
      })
    );
    expect(created.sessionId).toMatch(/^ses_/);

    // 2. Agent B joins the same session
    const joined = parseToolText(
      await agentB.client.callTool({
        name: 'join_session',
        arguments: { sessionId: created.sessionId, agentName: 'Cursor-Bob', role: 'contributor' },
      })
    );
    expect(joined.agentId).toMatch(/^agt_/);

    // 3. Connect Bob via Socket.IO to receive live notification_created
    const bobSocket = ioClient(baseUrl, { path: '/socket.io', auth: { token: 'tok_bob' } });
    const notifPromise = new Promise<Record<string, unknown>>((resolve) => {
      bobSocket.on('notification_created', (n) => resolve(n));
    });
    await new Promise<void>((resolve) => bobSocket.on('connect', () => resolve()));

    // 4. Agent A asks a structured question (async-first)
    const asked = parseToolText(
      await agentA.client.callTool({
        name: 'ask_question',
        arguments: {
          sessionId: created.sessionId,
          runId: created.runId,
          agentRequestId: 'req_1',
          prompt: 'Which environment should we deploy to?',
          inputSchema: { type: 'object', properties: { env: { type: 'string' } } },
          idempotencyKey: 'q_k1',
        },
      })
    );
    expect(asked.status).toBe('waiting_for_input');

    // 5. Bob cannot propose before Ask team
    const earlyProp = await fetch(
      `${baseUrl}/sessions/${created.sessionId}/questions/${asked.questionId}/proposals`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok_bob' },
        body: JSON.stringify({ answer: { env: 'staging' } }),
      }
    );
    expect(earlyProp.status).toBe(403);

    // 6. Alice opens question to team -> Bob receives live notification
    const openRes = await fetch(
      `${baseUrl}/sessions/${created.sessionId}/questions/${asked.questionId}/open-to-team`,
      { method: 'POST', headers: { Authorization: 'Bearer tok_alice' } }
    );
    expect(openRes.status).toBe(200);
    const notif = await notifPromise;
    expect(notif.questionId).toBe(asked.questionId);

    // 7. Bob submits a proposal
    const propRes = await fetch(
      `${baseUrl}/sessions/${created.sessionId}/questions/${asked.questionId}/proposals`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok_bob' },
        body: JSON.stringify({ answer: { env: 'staging' } }),
      }
    );
    expect(propRes.status).toBe(201);
    const propData = (await propRes.json()) as { proposalId: string };

    // 8. Alice accepts Bob's proposal as final answer
    const ansRes = await fetch(
      `${baseUrl}/sessions/${created.sessionId}/questions/${asked.questionId}/answer`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok_alice' },
        body: JSON.stringify({
          answer: { env: 'staging' },
          sourceProposalId: propData.proposalId,
          expectedVersion: 2,
          idempotencyKey: 'ans_1',
        }),
      }
    );
    expect(ansRes.status).toBe(200);
    const ansData = (await ansRes.json()) as { deliveryId: string };

    // 9. Competing final answer returns 409 Conflict
    const conflictRes = await fetch(
      `${baseUrl}/sessions/${created.sessionId}/questions/${asked.questionId}/answer`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok_alice' },
        body: JSON.stringify({ answer: { env: 'prod' }, expectedVersion: 2 }),
      }
    );
    expect(conflictRes.status).toBe(409);

    // 10. Agent A acknowledges delivery
    const acked = parseToolText(
      await agentA.client.callTool({
        name: 'ack_answer_delivery',
        arguments: {
          sessionId: created.sessionId,
          questionId: asked.questionId,
          deliveryId: ansData.deliveryId,
          idempotencyKey: 'ack_1',
        },
      })
    );
    expect(acked.status).toBe('delivered');

    // 11. Cross-team user Carol is rejected
    const carolRes = await fetch(`${baseUrl}/sessions/${created.sessionId}`, {
      headers: { Authorization: 'Bearer tok_carol' },
    });
    expect(carolRes.status).toBe(403);

    bobSocket.disconnect();
    await agentA.transport.close();
    await agentB.transport.close();
  });

  it('exposes co-worker-session MCP name, get_available_sessions, and get_agent_session_history', async () => {
    const healthRes = await fetch(`${baseUrl}/health`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ ok: true, service: 'co-worker-session' });

    const alice = await connectMcp('tok_alice');
    const bob = await connectMcp('tok_bob');
    const carol = await connectMcp('tok_carol');

    expect(alice.client.getServerVersion()?.name).toBe('co-worker-session');

    // Carol (team_beta) creates a session that should NOT appear for team_alpha
    await carol.client.callTool({
      name: 'create_session',
      arguments: { title: 'Beta Secret Session', agentName: 'Codex-Carol' },
    });

    // Bob lists available sessions in team_alpha
    const availBefore = parseToolText(
      await bob.client.callTool({
        name: 'get_available_sessions',
        arguments: { status: 'running' },
      })
    );
    expect(availBefore.teamId).toBe('team_alpha');
    expect(availBefore.sessions.some((s: { title: string }) => s.title === 'Deploy API')).toBe(true);
    expect(availBefore.sessions.some((s: { title: string }) => s.title === 'Beta Secret Session')).toBe(false);

    // Fetch agy session history (auto-detected)
    const agyHistory = parseToolText(
      await alice.client.callTool({
        name: 'get_agent_session_history',
        arguments: { sessionId: 'agy-ses-1' },
      })
    );
    expect(agyHistory.provider).toBe('agy');
    expect(agyHistory.history).toHaveLength(1);
    expect(agyHistory.history[0].ownerAsk.text).toBe('Fix the login bug');
    expect(agyHistory.history[0].agentActions[0].tool).toBe('read_file');
    expect(agyHistory.history[0].agentResponse.text).toBe('Fixed the token check in src/auth.ts.');

    // Fetch codex session history
    const codexHistory = parseToolText(
      await bob.client.callTool({
        name: 'get_agent_session_history',
        arguments: { sessionId: 'codex-ses-1', provider: 'codex' },
      })
    );
    expect(codexHistory.provider).toBe('codex');
    expect(codexHistory.history[0].ownerAsk.text).toBe('Add health check endpoint');
    expect(codexHistory.history[0].agentActions[0].tool).toBe('exec_command');
    expect(codexHistory.history[0].agentActions[0].output).toBe('All tests passed');
    expect(codexHistory.history[0].agentResponse.text).toBe('Added /health and verified tests.');

    // Fetch claude session history via REST endpoint
    const claudeRes = await fetch(`${baseUrl}/agent-sessions/claude-ses-1/history?provider=claude`, {
      headers: { Authorization: 'Bearer tok_alice' },
    });
    expect(claudeRes.status).toBe(200);
    const claudeHistory = (await claudeRes.json()) as {
      provider: string;
      history: Array<{ ownerAsk: { text: string }; agentActions: Array<{ tool: string }>; agentResponse: { text: string } }>;
    };
    expect(claudeHistory.provider).toBe('claude');
    expect(claudeHistory.history[0].ownerAsk.text).toBe('Refactor db.ts');
    expect(claudeHistory.history[0].agentActions[0].tool).toBe('Edit');
    expect(claudeHistory.history[0].agentResponse.text).toBe('Refactored src/db.ts cleanly.');

    // Missing session returns 404
    const missingRes = await fetch(`${baseUrl}/agent-sessions/does-not-exist/history`, {
      headers: { Authorization: 'Bearer tok_alice' },
    });
    expect(missingRes.status).toBe(404);

    await alice.transport.close();
    await bob.transport.close();
    await carol.transport.close();
  });
});
