import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import { Server as SocketIOServer } from 'socket.io';
import { z } from 'zod';
import { AuthService } from './auth.js';
import type { AppConfig, AuthUser } from './config.js';
import { openDatabase } from './db.js';
import { AppError } from './errors.js';
import { createSessionMcpServer } from './mcp/mcp-server.js';
import { AgentHistoryService } from './services/agent-history-service.js';
import {
  SessionService,
  type NotificationRecord,
  type SessionEventEnvelope,
} from './services/session-service.js';

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

export interface AppInstance {
  app: express.Express;
  httpServer: http.Server;
  io: SocketIOServer;
  auth: AuthService;
  sessionService: SessionService;
  close: () => Promise<void>;
}

export function createApp(config: AppConfig): AppInstance {
  const db = openDatabase(config.DATABASE_URL);
  const auth = new AuthService(config.AUTH_TOKENS_JSON);
  const sessionService = new SessionService(db, auth, config.PUBLIC_BASE_URL);
  const agentHistoryService = new AgentHistoryService({
    agyDir: config.AGY_SESSIONS_DIR,
    codexDir: config.CODEX_SESSIONS_DIR,
    claudeDir: config.CLAUDE_SESSIONS_DIR,
  });

  const app = express();
  app.set('trust proxy', 'loopback');
  app.use(
    cors({
      origin: config.CORS_ALLOWED_ORIGINS,
      credentials: true,
    })
  );
  app.use(express.json({ limit: '1mb' }));

  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  app.use(express.static(path.resolve(__dirname, '../public')));

  const requireAuth = (req: Request, res: Response, next: NextFunction): void => {
    const user = auth.authenticateBearer(req.headers.authorization);
    if (!user) {
      res.status(401).json({ error: 'UNAUTHORIZED', message: 'Valid Bearer token required' });
      return;
    }
    req.user = user;
    next();
  };

  app.get('/health', (_req, res) => {
    res.json({ ok: true, service: 'co-worker-session' });
  });

  // --- Human Web UI REST API ---
  app.get('/me', requireAuth, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ user: req.user!, members: auth.listTeamMembers(req.user!.teamId), realtimePath: config.REALTIME_PATH });
  });

  app.get('/sessions', requireAuth, (req, res, next) => {
    try {
      const statusParam = typeof req.query.status === 'string' ? req.query.status : undefined;
      const status = statusParam
        ? z.enum(['running', 'completed', 'failed', 'interrupted', 'cancelled', 'all']).parse(statusParam)
        : undefined;
      const limitRaw = req.query.limit !== undefined ? Number(req.query.limit) : undefined;
      const limit = limitRaw !== undefined && Number.isFinite(limitRaw) ? limitRaw : undefined;
      res.json(sessionService.getAvailableSessions(req.user!, { status, limit }));
    } catch (err) {
      next(err);
    }
  });

  app.post('/sessions', requireAuth, (req, res, next) => {
    try {
      const body = z
        .object({
          title: z.string().optional(),
          taskDescription: z.string().optional(),
          agentName: z.string().optional(),
          metadata: z.record(z.unknown()).optional(),
          idempotencyKey: z.string().optional(),
        })
        .parse(req.body ?? {});
      res.status(201).json(sessionService.createSession(req.user!, body));
    } catch (err) {
      next(err);
    }
  });

  app.get('/sessions/:sessionId', requireAuth, (req, res, next) => {
    try {
      res.json(sessionService.getSessionSnapshot(req.user!, String(req.params.sessionId)));
    } catch (err) {
      next(err);
    }
  });

  app.post('/sessions/:sessionId/subscriptions', requireAuth, (req, res, next) => {
    try {
      res.json(sessionService.subscribeSession(req.user!, String(req.params.sessionId)));
    } catch (err) {
      next(err);
    }
  });

  app.delete('/sessions/:sessionId/subscriptions/me', requireAuth, (req, res, next) => {
    try {
      const sessionId = String(req.params.sessionId);
      const result = sessionService.unsubscribeSession(req.user!, sessionId);
      io.in(`user:${req.user!.userId}`).socketsLeave(`session:${sessionId}`);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.get('/sessions/:sessionId/events', requireAuth, (req, res, next) => {
    try {
      const after = Number(req.query.after ?? 0);
      const limit = Number(req.query.limit ?? 100);
      res.json(
        sessionService.getSessionEvents(
          req.user!,
          String(req.params.sessionId),
          Number.isFinite(after) ? after : 0,
          Number.isFinite(limit) ? limit : 100
        )
      );
    } catch (err) {
      next(err);
    }
  });

  app.get('/sessions/:sessionId/questions/:questionId', requireAuth, (req, res, next) => {
    try {
      res.json(
        sessionService.getQuestion(
          req.user!,
          String(req.params.sessionId),
          String(req.params.questionId)
        )
      );
    } catch (err) {
      next(err);
    }
  });

  app.post('/sessions/:sessionId/questions/:questionId/open-to-team', requireAuth, (req, res, next) => {
    try {
      const body = z.object({ idempotencyKey: z.string().optional() }).parse(req.body ?? {});
      res.json(
        sessionService.openQuestionToTeam(
          req.user!,
          String(req.params.sessionId),
          String(req.params.questionId),
          body.idempotencyKey
        )
      );
    } catch (err) {
      next(err);
    }
  });

  app.post('/sessions/:sessionId/questions/:questionId/proposals', requireAuth, (req, res, next) => {
    try {
      const body = z
        .object({
          answer: z.unknown(),
          idempotencyKey: z.string().optional(),
        })
        .parse(req.body ?? {});
      res.status(201).json(
        sessionService.submitProposal(
          req.user!,
          String(req.params.sessionId),
          String(req.params.questionId),
          body.answer,
          body.idempotencyKey
        )
      );
    } catch (err) {
      next(err);
    }
  });

  app.post('/sessions/:sessionId/questions/:questionId/answer', requireAuth, (req, res, next) => {
    try {
      const body = z
        .object({
          answer: z.unknown(),
          sourceProposalId: z.string().optional(),
          expectedVersion: z.number().int().positive(),
          idempotencyKey: z.string().optional(),
        })
        .parse(req.body ?? {});
      res.json(
        sessionService.acceptFinalAnswer(
          req.user!,
          String(req.params.sessionId),
          String(req.params.questionId),
          {
            answer: body.answer,
            sourceProposalId: body.sourceProposalId,
            expectedVersion: body.expectedVersion,
          },
          body.idempotencyKey
        )
      );
    } catch (err) {
      next(err);
    }
  });

  app.post('/sessions/:sessionId/cancel', requireAuth, (req, res, next) => {
    try {
      const body = z.object({ idempotencyKey: z.string().optional() }).parse(req.body ?? {});
      res.json(
        sessionService.cancelSession(req.user!, String(req.params.sessionId), body.idempotencyKey)
      );
    } catch (err) {
      next(err);
    }
  });

  app.get('/notifications', requireAuth, (req, res, next) => {
    try {
      res.json(sessionService.getNotifications(req.user!));
    } catch (err) {
      next(err);
    }
  });

  app.get('/agent-sessions/:sessionId/history', requireAuth, (req, res, next) => {
    try {
      const providerParam = typeof req.query.provider === 'string' ? req.query.provider : undefined;
      const provider = providerParam
        ? z.enum(['auto', 'agy', 'codex', 'claude']).parse(providerParam)
        : undefined;
      const limitRaw = req.query.limit !== undefined ? Number(req.query.limit) : undefined;
      const limit = limitRaw !== undefined && Number.isFinite(limitRaw) ? limitRaw : undefined;
      res.json(
        agentHistoryService.getSessionHistory(req.user!, {
          sessionId: String(req.params.sessionId),
          provider,
          limit,
        })
      );
    } catch (err) {
      next(err);
    }
  });

  // --- MCP Streamable HTTP Endpoint (/mcp) ---
  app.all(config.MCP_PATH, requireAuth, async (req, res) => {
    const user = req.user!;
    const mcpServer = createSessionMcpServer(sessionService, () => user, agentHistoryService);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    res.on('close', () => {
      void transport.close();
      void mcpServer.close();
    });

    await mcpServer.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });

  // Error handler
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) {
      res.status(err.statusCode).json({ error: err.code, message: err.message });
      return;
    }
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'VALIDATION_ERROR', message: err.message });
      return;
    }
    res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Internal server error' });
  });

  // --- Socket.IO ---
  const httpServer = http.createServer(app);
  const io = new SocketIOServer(httpServer, {
    path: config.REALTIME_PATH,
    cors: {
      origin: config.CORS_ALLOWED_ORIGINS,
      credentials: true,
    },
    maxHttpBufferSize: 1e6,
  });

  io.use((socket, next) => {
    const token =
      (socket.handshake.auth?.token as string | undefined) ??
      (socket.handshake.headers.authorization as string | undefined);
    const user = auth.authenticateBearer(token);
    if (!user) {
      next(new Error('UNAUTHORIZED'));
      return;
    }
    socket.data.user = user;
    next();
  });

  io.on('connection', (socket) => {
    const user = socket.data.user as AuthUser;
    void socket.join(`user:${user.userId}`);

    socket.on(
      'subscribe_session',
      (
        payload: { sessionId: string; afterSequence?: number },
        ack?: (res: { ok: boolean; replay?: SessionEventEnvelope[]; error?: string }) => void
      ) => {
        try {
          const freshUser = auth.authenticateBearer(
            (socket.handshake.auth?.token as string | undefined) ??
              (socket.handshake.headers.authorization as string | undefined)
          );
          if (!freshUser) {
            socket.disconnect(true);
            ack?.({ ok: false, error: 'UNAUTHORIZED' });
            return;
          }
          const replay = sessionService.getSessionEvents(
            freshUser,
            payload.sessionId,
            payload.afterSequence ?? 0
          );
          void socket.join(`session:${payload.sessionId}`);
          ack?.({ ok: true, replay });
        } catch (err) {
          ack?.({ ok: false, error: err instanceof Error ? err.message : 'Subscribe failed' });
        }
      }
    );

    socket.on(
      'unsubscribe_session',
      (payload: { sessionId: string }, ack?: (res: { ok: boolean }) => void) => {
        void socket.leave(`session:${payload.sessionId}`);
        ack?.({ ok: true });
      }
    );
  });

  sessionService.on('session_event', (envelope: SessionEventEnvelope) => {
    io.to(`session:${envelope.sessionId}`).emit('session_event', envelope);
  });

  sessionService.on('notification_created', (notif: NotificationRecord) => {
    io.to(`user:${notif.recipientUserId}`).emit('notification_created', notif);
  });

  return {
    app,
    httpServer,
    io,
    auth,
    sessionService,
    close: async () => {
      await new Promise<void>((resolve) => io.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      db.close();
    },
  };
}
