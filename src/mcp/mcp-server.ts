import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AuthUser } from '../config.js';
import type { AgentHistoryService } from '../services/agent-history-service.js';
import type { SessionService } from '../services/session-service.js';

function jsonContent(data: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
  };
}

export function createSessionMcpServer(
  sessionService: SessionService,
  getUser: () => AuthUser,
  agentHistoryService?: AgentHistoryService
): McpServer {
  const server = new McpServer({
    name: 'co-worker-session',
    version: '0.1.0',
  });

  server.tool(
    'create_session',
    'Create a new shared AI session owned by the authenticated user and register the calling agent.',
    {
      title: z.string().optional(),
      taskDescription: z.string().optional(),
      agentName: z.string().min(1),
      metadata: z.record(z.unknown()).optional(),
      idempotencyKey: z.string().optional(),
    },
    async (args) => jsonContent(sessionService.createSession(getUser(), args))
  );

  server.tool(
    'get_available_sessions',
    'List available shared sessions in the authenticated user team that agents can join.',
    {
      status: z.enum(['running', 'completed', 'failed', 'interrupted', 'cancelled', 'all']).optional(),
      limit: z.number().int().positive().max(200).optional(),
    },
    async (args) => jsonContent(sessionService.getAvailableSessions(getUser(), args))
  );

  if (agentHistoryService) {
    server.tool(
      'get_agent_session_history',
      'Read an agy, codex, or claude session by sessionId and return the session owner history: what they asked the agent, what the agent did, and the agent responses.',
      {
        sessionId: z.string().min(1),
        provider: z.enum(['auto', 'agy', 'codex', 'claude']).optional(),
        limit: z.number().int().positive().max(500).optional(),
      },
      async (args) => jsonContent(agentHistoryService.getSessionHistory(getUser(), args))
    );
  }

  server.tool(
    'join_session',
    'Attach the calling AI agent to an existing shared session for cross-agent collaboration.',
    {
      sessionId: z.string().min(1),
      agentName: z.string().min(1),
      role: z.enum(['contributor', 'observer']).optional(),
    },
    async (args) => jsonContent(sessionService.joinSession(getUser(), args))
  );

  server.tool(
    'post_session_event',
    'Persist an attributed event from the agent and fan it out to UI subscribers and other agents.',
    {
      sessionId: z.string().min(1),
      runId: z.string().optional(),
      type: z.enum(['task.output_appended', 'agent.note', 'agent.handoff']),
      payload: z.record(z.unknown()),
      agentId: z.string().optional(),
      idempotencyKey: z.string().optional(),
    },
    async (args) => jsonContent(sessionService.postSessionEvent(getUser(), args))
  );

  server.tool(
    'ask_question',
    'Ask a structured question to the human session owner (and optionally the team).',
    {
      sessionId: z.string().min(1),
      runId: z.string().min(1),
      agentRequestId: z.string().min(1),
      prompt: z.string().min(1),
      inputSchema: z.record(z.unknown()),
      waitTimeoutMs: z.number().int().nonnegative().optional(),
      agentId: z.string().optional(),
      idempotencyKey: z.string().min(1),
    },
    async (args) => jsonContent(await sessionService.askQuestion(getUser(), args))
  );

  server.tool(
    'get_question_status',
    'Retrieve the current status, accepted final answer, and delivery state of a question.',
    {
      sessionId: z.string().min(1),
      questionId: z.string().min(1),
    },
    async ({ sessionId, questionId }) =>
      jsonContent(sessionService.getQuestion(getUser(), sessionId, questionId))
  );

  server.tool(
    'ack_answer_delivery',
    'Confirm that the waiting agent received and accepted the final answer.',
    {
      sessionId: z.string().min(1),
      questionId: z.string().min(1),
      deliveryId: z.string().min(1),
      agentId: z.string().optional(),
      idempotencyKey: z.string().min(1),
    },
    async (args) => jsonContent(sessionService.ackAnswerDelivery(getUser(), args))
  );

  server.tool(
    'get_session_events',
    'Replay ordered, paginated session events after a sequence cursor.',
    {
      sessionId: z.string().min(1),
      afterSequence: z.number().int().nonnegative().optional(),
      limit: z.number().int().positive().max(500).optional(),
    },
    async ({ sessionId, afterSequence, limit }) =>
      jsonContent(sessionService.getSessionEvents(getUser(), sessionId, afterSequence ?? 0, limit ?? 100))
  );

  server.tool(
    'update_session_status',
    'Update the lifecycle status of a shared session.',
    {
      sessionId: z.string().min(1),
      runId: z.string().optional(),
      status: z.enum(['running', 'completed', 'failed', 'interrupted']),
      summary: z.string().optional(),
    },
    async (args) => jsonContent(sessionService.updateSessionStatus(getUser(), args))
  );

  server.resource(
    'session-snapshot',
    new ResourceTemplate('session://{sessionId}', { list: undefined }),
    async (uri, { sessionId }) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify(sessionService.getSessionSnapshot(getUser(), String(sessionId)), null, 2),
        },
      ],
    })
  );

  server.resource(
    'session-events',
    new ResourceTemplate('session://{sessionId}/events', { list: undefined }),
    async (uri, { sessionId }) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify(sessionService.getSessionEvents(getUser(), String(sessionId)), null, 2),
        },
      ],
    })
  );

  server.resource(
    'session-question',
    new ResourceTemplate('session://{sessionId}/questions/{questionId}', { list: undefined }),
    async (uri, { sessionId, questionId }) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify(
            sessionService.getQuestion(getUser(), String(sessionId), String(questionId)),
            null,
            2
          ),
        },
      ],
    })
  );

  return server;
}
