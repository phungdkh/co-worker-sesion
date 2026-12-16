import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { io as ioClient } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp, type AppInstance } from '../src/app.js';
import { loadConfig } from '../src/config.js';

describe('Shared AI Sessions MCP Server & Collaboration Hub', () => {
  let instance: AppInstance;
  let baseUrl: string;

  beforeAll(async () => {
    const config = loadConfig({
      PORT: '3000',
      DATABASE_URL: ':memory:',
      PUBLIC_BASE_URL: 'http://localhost:3000',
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
});
