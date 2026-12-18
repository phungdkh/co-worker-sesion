import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { DatabaseSync } from 'node:sqlite';
import type { AuthService } from '../auth.js';
import type { AuthUser } from '../config.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../errors.js';

export interface SessionEventEnvelope {
  schemaVersion: 1;
  eventId: string;
  sessionId: string;
  sequence: number;
  actorType: 'user' | 'agent' | 'system';
  actorId: string;
  type: string;
  occurredAt: string;
  payload: Record<string, unknown>;
}

export interface NotificationRecord {
  id: string;
  recipientUserId: string;
  sessionId: string;
  questionId: string;
  type: string;
  createdAt: string;
  readAt: string | null;
}

export class SessionService extends EventEmitter {
  constructor(
    private readonly db: DatabaseSync,
    private readonly auth: AuthService,
    private readonly publicBaseUrl: string
  ) {
    super();
  }

  private now(): string {
    return new Date().toISOString();
  }

  private id(prefix: string): string {
    return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  }

  private hashPayload(payload: unknown): string {
    return crypto.createHash('sha256').update(JSON.stringify(payload ?? null)).digest('hex');
  }

  private withImmediateTx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  private checkIdempotency<T>(
    actorId: string,
    operation: string,
    resourceId: string,
    key: string | undefined,
    payload: unknown
  ): { hit: true; response: T } | { hit: false; payloadHash: string } {
    const payloadHash = this.hashPayload(payload);
    if (!key) return { hit: false, payloadHash };

    const row = this.db
      .prepare(
        `SELECT payload_hash, response FROM idempotency_records
         WHERE actor_id = ? AND operation = ? AND resource_id = ? AND key = ?`
      )
      .get(actorId, operation, resourceId, key) as
      | { payload_hash: string; response: string }
      | undefined;

    if (!row) return { hit: false, payloadHash };
    if (row.payload_hash !== payloadHash) {
      throw new ConflictError('Idempotency key reused with a different payload');
    }
    return { hit: true, response: JSON.parse(row.response) as T };
  }

  private saveIdempotency(
    actorId: string,
    operation: string,
    resourceId: string,
    key: string | undefined,
    payloadHash: string,
    response: unknown
  ): void {
    if (!key) return;
    this.db
      .prepare(
        `INSERT INTO idempotency_records (key, actor_id, operation, resource_id, payload_hash, response, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(key, actorId, operation, resourceId, payloadHash, JSON.stringify(response), this.now());
  }

  private requireSessionAccess(sessionId: string, user: AuthUser) {
    const session = this.db
      .prepare(`SELECT * FROM sessions WHERE id = ?`)
      .get(sessionId) as
      | {
          id: string;
          team_id: string;
          owner_user_id: string;
          title: string | null;
          status: string;
          created_at: string;
          updated_at: string;
          version: number;
        }
      | undefined;

    if (!session) throw new NotFoundError('Session not found');
    if (session.team_id !== user.teamId) {
      throw new ForbiddenError('Cross-team access is not allowed');
    }
    return session;
  }

  private appendEventTx(
    sessionId: string,
    actorType: 'user' | 'agent' | 'system',
    actorId: string,
    type: string,
    payload: Record<string, unknown>
  ): SessionEventEnvelope {
    const seqRow = this.db
      .prepare(`SELECT COALESCE(MAX(sequence), 0) AS max_seq FROM session_events WHERE session_id = ?`)
      .get(sessionId) as { max_seq: number };
    const sequence = seqRow.max_seq + 1;
    const eventId = this.id('evt');
    const occurredAt = this.now();

    this.db
      .prepare(
        `INSERT INTO session_events (event_id, session_id, sequence, actor_type, actor_id, type, payload, occurred_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(eventId, sessionId, sequence, actorType, actorId, type, JSON.stringify(payload), occurredAt);

    const envelope: SessionEventEnvelope = {
      schemaVersion: 1,
      eventId,
      sessionId,
      sequence,
      actorType,
      actorId,
      type,
      occurredAt,
      payload,
    };

    this.db
      .prepare(
        `INSERT INTO outbox_records (id, kind, payload, status, attempt_count, next_attempt_at)
         VALUES (?, 'session_event', ?, 'pending', 0, ?)`
      )
      .run(this.id('out'), JSON.stringify(envelope), occurredAt);

    return envelope;
  }

  private flushOutbox(): void {
    const rows = this.db
      .prepare(`SELECT id, kind, payload FROM outbox_records WHERE status = 'pending' ORDER BY rowid ASC`)
      .all() as Array<{ id: string; kind: string; payload: string }>;

    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.payload);
        this.emit(row.kind, parsed);
        this.db.prepare(`UPDATE outbox_records SET status = 'published' WHERE id = ?`).run(row.id);
      } catch {
        this.db
          .prepare(`UPDATE outbox_records SET attempt_count = attempt_count + 1 WHERE id = ?`)
          .run(row.id);
      }
    }
  }

  createSession(
    user: AuthUser,
    input: { title?: string; taskDescription?: string; agentName?: string; metadata?: Record<string, unknown>; idempotencyKey?: string }
  ) {
    const idem = this.checkIdempotency<{
      sessionId: string;
      runId: string;
      agentId?: string;
      status: string;
      sessionUrl: string;
    }>(user.userId, 'create_session', 'global', input.idempotencyKey, input);
    if (idem.hit) return idem.response;

    const result = this.withImmediateTx(() => {
      const sessionId = this.id('ses');
      const runId = this.id('run');
      const now = this.now();

      this.db
        .prepare(
          `INSERT INTO sessions (id, team_id, owner_user_id, title, status, created_at, updated_at, version)
           VALUES (?, ?, ?, ?, 'running', ?, ?, 1)`
        )
        .run(sessionId, user.teamId, user.userId, input.title ?? null, now, now);

      let agentId: string | undefined;
      if (input.agentName) {
        agentId = this.id('agt');
        this.db
          .prepare(
            `INSERT INTO agent_participants (id, session_id, run_id, user_id, agent_name, role, joined_at, last_seen_at)
             VALUES (?, ?, ?, ?, ?, 'contributor', ?, ?)`
          )
          .run(agentId, sessionId, runId, user.userId, input.agentName, now, now);
      }

      this.appendEventTx(
        sessionId,
        agentId ? 'agent' : 'user',
        agentId ?? user.userId,
        'session.created',
        {
          title: input.title ?? null,
          taskDescription: input.taskDescription ?? null,
          runId,
          agentName: input.agentName ?? null,
          metadata: input.metadata ?? null,
        }
      );

      const response = {
        sessionId,
        runId,
        ...(agentId ? { agentId } : {}),
        status: 'running',
        sessionUrl: `${this.publicBaseUrl}/sessions/${sessionId}`,
      };
      this.saveIdempotency(user.userId, 'create_session', 'global', input.idempotencyKey, idem.payloadHash, response);
      return response;
    });

    this.flushOutbox();
    return result;
  }

  joinSession(
    user: AuthUser,
    input: { sessionId: string; agentName: string; role?: 'contributor' | 'observer' }
  ) {
    const result = this.withImmediateTx(() => {
      this.requireSessionAccess(input.sessionId, user);
      const runId = this.id('run');
      const agentId = this.id('agt');
      const now = this.now();
      const role = input.role ?? 'contributor';

      this.db
        .prepare(
          `INSERT INTO agent_participants (id, session_id, run_id, user_id, agent_name, role, joined_at, last_seen_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(agentId, input.sessionId, runId, user.userId, input.agentName, role, now, now);

      const evt = this.appendEventTx(input.sessionId, 'agent', agentId, 'agent.joined', {
        agentId,
        agentName: input.agentName,
        userId: user.userId,
        role,
      });

      return { agentId, runId, latestSequence: evt.sequence };
    });

    this.flushOutbox();
    return {
      ...result,
      snapshot: this.getSessionSnapshot(user, input.sessionId),
    };
  }

  getAvailableSessions(
    user: AuthUser,
    options: {
      status?: 'running' | 'completed' | 'failed' | 'interrupted' | 'cancelled' | 'all';
      limit?: number;
    } = {}
  ) {
    const statusFilter = options.status ?? 'running';
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);

    const rows = (
      statusFilter === 'all'
        ? this.db
            .prepare(
              `SELECT * FROM sessions
               WHERE team_id = ?
               ORDER BY updated_at DESC, created_at DESC
               LIMIT ?`
            )
            .all(user.teamId, limit)
        : this.db
            .prepare(
              `SELECT * FROM sessions
               WHERE team_id = ? AND status = ?
               ORDER BY updated_at DESC, created_at DESC
               LIMIT ?`
            )
            .all(user.teamId, statusFilter, limit)
    ) as Array<{
      id: string;
      team_id: string;
      owner_user_id: string;
      title: string | null;
      status: string;
      created_at: string;
      updated_at: string;
      version: number;
    }>;

    const participantsStmt = this.db.prepare(
      `SELECT id AS agentId, agent_name AS agentName, user_id AS userId, role, joined_at AS joinedAt, last_seen_at AS lastSeenAt
       FROM agent_participants
       WHERE session_id = ?
       ORDER BY joined_at ASC`
    );
    const seqStmt = this.db.prepare(
      `SELECT COALESCE(MAX(sequence), 0) AS latest_sequence FROM session_events WHERE session_id = ?`
    );

    const sessions = rows.map((row) => {
      const participants = participantsStmt.all(row.id) as Array<{
        agentId: string;
        agentName: string;
        userId: string;
        role: string;
        joinedAt: string;
        lastSeenAt: string;
      }>;
      const seqRow = seqStmt.get(row.id) as { latest_sequence: number };

      return {
        sessionId: row.id,
        teamId: row.team_id,
        ownerUserId: row.owner_user_id,
        title: row.title,
        status: row.status,
        version: row.version,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        latestSequence: seqRow.latest_sequence,
        participantCount: participants.length,
        participants,
        sessionUrl: `${this.publicBaseUrl}/sessions/${row.id}`,
      };
    });

    return {
      teamId: user.teamId,
      statusFilter,
      count: sessions.length,
      sessions,
    };
  }

  getSessionSnapshot(user: AuthUser, sessionId: string) {
    const session = this.requireSessionAccess(sessionId, user);
    const participants = this.db
      .prepare(`SELECT * FROM agent_participants WHERE session_id = ? ORDER BY joined_at ASC`)
      .all(sessionId);
    const subscriptions = this.db
      .prepare(`SELECT user_id, created_at FROM session_subscriptions WHERE session_id = ?`)
      .all(sessionId);
    const pendingQuestions = this.db
      .prepare(
        `SELECT * FROM questions WHERE session_id = ? AND status IN ('owner_only', 'team_open') ORDER BY created_at ASC`
      )
      .all(sessionId)
      .map((q: Record<string, unknown>) => ({
        ...q,
        inputSchema: JSON.parse(String(q.input_schema)),
      }));
    const seqRow = this.db
      .prepare(`SELECT COALESCE(MAX(sequence), 0) AS latest_sequence FROM session_events WHERE session_id = ?`)
      .get(sessionId) as { latest_sequence: number };

    return {
      id: session.id,
      teamId: session.team_id,
      ownerUserId: session.owner_user_id,
      title: session.title,
      status: session.status,
      version: session.version,
      createdAt: session.created_at,
      updatedAt: session.updated_at,
      latestSequence: seqRow.latest_sequence,
      participants,
      subscriptions,
      pendingQuestions,
    };
  }

  subscribeSession(user: AuthUser, sessionId: string) {
    this.requireSessionAccess(sessionId, user);
    this.db
      .prepare(
        `INSERT OR IGNORE INTO session_subscriptions (session_id, user_id, created_at)
         VALUES (?, ?, ?)`
      )
      .run(sessionId, user.userId, this.now());
    return { sessionId, userId: user.userId, subscribed: true };
  }

  unsubscribeSession(user: AuthUser, sessionId: string) {
    this.requireSessionAccess(sessionId, user);
    this.db
      .prepare(`DELETE FROM session_subscriptions WHERE session_id = ? AND user_id = ?`)
      .run(sessionId, user.userId);
    return { sessionId, userId: user.userId, subscribed: false };
  }

  isUserSubscribed(userId: string, sessionId: string): boolean {
    const row = this.db
      .prepare(`SELECT 1 FROM session_subscriptions WHERE session_id = ? AND user_id = ?`)
      .get(sessionId, userId);
    return Boolean(row);
  }

  postSessionEvent(
    user: AuthUser,
    input: {
      sessionId: string;
      runId?: string;
      type: 'task.output_appended' | 'agent.note' | 'agent.handoff';
      payload: Record<string, unknown>;
      agentId?: string;
      idempotencyKey?: string;
    }
  ) {
    const idem = this.checkIdempotency<{ eventId: string; sequence: number }>(
      user.userId,
      'post_session_event',
      input.sessionId,
      input.idempotencyKey,
      input
    );
    if (idem.hit) return idem.response;

    const result = this.withImmediateTx(() => {
      this.requireSessionAccess(input.sessionId, user);
      const actorId = input.agentId ?? user.userId;
      const evt = this.appendEventTx(input.sessionId, 'agent', actorId, input.type, {
        ...input.payload,
        ...(input.runId ? { runId: input.runId } : {}),
      });
      const response = { eventId: evt.eventId, sequence: evt.sequence };
      this.saveIdempotency(
        user.userId,
        'post_session_event',
        input.sessionId,
        input.idempotencyKey,
        idem.payloadHash,
        response
      );
      return response;
    });

    this.flushOutbox();
    return result;
  }

  getSessionEvents(user: AuthUser, sessionId: string, afterSequence = 0, limit = 100): SessionEventEnvelope[] {
    this.requireSessionAccess(sessionId, user);
    const rows = this.db
      .prepare(
        `SELECT event_id, session_id, sequence, actor_type, actor_id, type, payload, occurred_at
         FROM session_events
         WHERE session_id = ? AND sequence > ?
         ORDER BY sequence ASC
         LIMIT ?`
      )
      .all(sessionId, afterSequence, Math.min(Math.max(limit, 1), 500)) as Array<{
      event_id: string;
      session_id: string;
      sequence: number;
      actor_type: 'user' | 'agent' | 'system';
      actor_id: string;
      type: string;
      payload: string;
      occurred_at: string;
    }>;

    return rows.map((r) => ({
      schemaVersion: 1,
      eventId: r.event_id,
      sessionId: r.session_id,
      sequence: r.sequence,
      actorType: r.actor_type,
      actorId: r.actor_id,
      type: r.type,
      occurredAt: r.occurred_at,
      payload: JSON.parse(r.payload) as Record<string, unknown>,
    }));
  }

  updateSessionStatus(
    user: AuthUser,
    input: {
      sessionId: string;
      runId?: string;
      status: 'running' | 'completed' | 'failed' | 'interrupted';
      summary?: string;
    }
  ) {
    const result = this.withImmediateTx(() => {
      const session = this.requireSessionAccess(input.sessionId, user);
      const now = this.now();
      this.db
        .prepare(`UPDATE sessions SET status = ?, updated_at = ?, version = version + 1 WHERE id = ?`)
        .run(input.status, now, input.sessionId);

      const evt = this.appendEventTx(input.sessionId, 'agent', user.userId, 'session.status_changed', {
        status: input.status,
        summary: input.summary ?? null,
        runId: input.runId ?? null,
        version: session.version + 1,
      });

      return { sessionId: input.sessionId, status: input.status, version: session.version + 1, sequence: evt.sequence };
    });

    this.flushOutbox();
    return result;
  }

  async askQuestion(
    user: AuthUser,
    input: {
      sessionId: string;
      runId: string;
      agentRequestId: string;
      prompt: string;
      inputSchema: Record<string, unknown>;
      waitTimeoutMs?: number;
      agentId?: string;
      idempotencyKey: string;
    }
  ) {
    const idem = this.checkIdempotency<{
      questionId: string;
      status: string;
      resourceUri: string;
      finalAnswer?: unknown;
      timedOut?: boolean;
    }>(user.userId, 'ask_question', input.sessionId, input.idempotencyKey, input);
    if (idem.hit) return idem.response;

    const { questionId, created } = this.withImmediateTx(() => {
      this.requireSessionAccess(input.sessionId, user);

      const existing = this.db
        .prepare(
          `SELECT id, status FROM questions WHERE session_id = ? AND run_id = ? AND agent_request_id = ?`
        )
        .get(input.sessionId, input.runId, input.agentRequestId) as
        | { id: string; status: string }
        | undefined;

      if (existing) {
        return { questionId: existing.id, created: false };
      }

      const qId = this.id('qst');
      const now = this.now();
      const agentId = input.agentId ?? user.userId;

      this.db
        .prepare(
          `INSERT INTO questions (id, session_id, run_id, agent_request_id, created_by_agent_id, prompt, input_schema, status, version, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'owner_only', 1, ?)`
        )
        .run(
          qId,
          input.sessionId,
          input.runId,
          input.agentRequestId,
          agentId,
          input.prompt,
          JSON.stringify(input.inputSchema),
          now
        );

      this.db
        .prepare(`UPDATE sessions SET status = 'waiting_for_input', updated_at = ?, version = version + 1 WHERE id = ?`)
        .run(now, input.sessionId);

      this.appendEventTx(input.sessionId, 'agent', agentId, 'question.created', {
        questionId: qId,
        runId: input.runId,
        agentRequestId: input.agentRequestId,
        prompt: input.prompt,
        inputSchema: input.inputSchema,
        status: 'owner_only',
        version: 1,
      });

      return { questionId: qId, created: true };
    });

    if (created) {
      this.flushOutbox();
    }

    const resourceUri = `session://${input.sessionId}/questions/${questionId}`;
    const boundedWait = Math.min(Math.max(input.waitTimeoutMs ?? 0, 0), 25000);

    if (boundedWait > 0) {
      const answered = await this.waitForQuestionAnswer(questionId, boundedWait);
      if (answered) {
        const res = {
          questionId,
          status: 'answered',
          resourceUri,
          finalAnswer: answered.answer,
        };
        this.saveIdempotency(user.userId, 'ask_question', input.sessionId, input.idempotencyKey, idem.payloadHash, res);
        return res;
      }
      const res = {
        questionId,
        status: 'waiting_for_input',
        resourceUri,
        timedOut: true,
      };
      this.saveIdempotency(user.userId, 'ask_question', input.sessionId, input.idempotencyKey, idem.payloadHash, res);
      return res;
    }

    const res = {
      questionId,
      status: 'waiting_for_input',
      resourceUri,
    };
    this.saveIdempotency(user.userId, 'ask_question', input.sessionId, input.idempotencyKey, idem.payloadHash, res);
    return res;
  }

  private waitForQuestionAnswer(questionId: string, timeoutMs: number): Promise<{ answer: unknown } | null> {
    const existing = this.db
      .prepare(`SELECT answer FROM final_answers WHERE question_id = ?`)
      .get(questionId) as { answer: string } | undefined;
    if (existing) {
      return Promise.resolve({ answer: JSON.parse(existing.answer) });
    }

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.off('question_answered', onAnswered);
        resolve(null);
      }, timeoutMs);

      const onAnswered = (data: { questionId: string; answer: unknown }) => {
        if (data.questionId === questionId) {
          clearTimeout(timer);
          this.off('question_answered', onAnswered);
          resolve({ answer: data.answer });
        }
      };

      this.on('question_answered', onAnswered);
    });
  }

  getQuestion(user: AuthUser, sessionId: string, questionId: string) {
    this.requireSessionAccess(sessionId, user);
    const q = this.db
      .prepare(`SELECT * FROM questions WHERE id = ? AND session_id = ?`)
      .get(questionId, sessionId) as Record<string, unknown> | undefined;
    if (!q) throw new NotFoundError('Question not found');

    const proposals = this.db
      .prepare(`SELECT * FROM answer_proposals WHERE question_id = ? ORDER BY created_at ASC`)
      .all(questionId)
      .map((p: Record<string, unknown>) => ({
        ...p,
        answer: JSON.parse(String(p.answer)),
      }));

    const finalAnswer = this.db
      .prepare(`SELECT * FROM final_answers WHERE question_id = ?`)
      .get(questionId) as Record<string, unknown> | undefined;

    let delivery: Record<string, unknown> | undefined;
    if (finalAnswer) {
      delivery = this.db
        .prepare(`SELECT * FROM answer_deliveries WHERE final_answer_id = ?`)
        .get(String(finalAnswer.id)) as Record<string, unknown> | undefined;
    }

    return {
      id: q.id,
      sessionId: q.session_id,
      runId: q.run_id,
      agentRequestId: q.agent_request_id,
      createdByAgentId: q.created_by_agent_id,
      prompt: q.prompt,
      inputSchema: JSON.parse(String(q.input_schema)),
      status: q.status,
      version: q.version,
      createdAt: q.created_at,
      openedToTeamAt: q.opened_to_team_at,
      proposals,
      finalAnswer: finalAnswer
        ? {
            ...finalAnswer,
            answer: JSON.parse(String(finalAnswer.answer)),
          }
        : null,
      delivery: delivery ?? null,
    };
  }

  openQuestionToTeam(
    user: AuthUser,
    sessionId: string,
    questionId: string,
    idempotencyKey?: string
  ) {
    const idem = this.checkIdempotency<{ questionId: string; status: string; version: number }>(
      user.userId,
      'open_to_team',
      questionId,
      idempotencyKey,
      { sessionId, questionId }
    );
    if (idem.hit) return idem.response;

    const result = this.withImmediateTx(() => {
      const session = this.requireSessionAccess(sessionId, user);
      if (session.owner_user_id !== user.userId) {
        throw new ForbiddenError('Only the session owner can open a question to the team');
      }

      const q = this.db
        .prepare(`SELECT id, status, version FROM questions WHERE id = ? AND session_id = ?`)
        .get(questionId, sessionId) as { id: string; status: string; version: number } | undefined;
      if (!q) throw new NotFoundError('Question not found');
      if (q.status !== 'owner_only') {
        throw new ConflictError(`Cannot open question in status '${q.status}'`);
      }

      const now = this.now();
      const upd = this.db
        .prepare(
          `UPDATE questions SET status = 'team_open', opened_to_team_at = ?, version = version + 1
           WHERE id = ? AND status = 'owner_only' AND version = ?`
        )
        .run(now, questionId, q.version);

      if (upd.changes === 0) {
        throw new ConflictError('Concurrent modification on question');
      }

      const newVersion = q.version + 1;
      this.appendEventTx(sessionId, 'user', user.userId, 'question.opened_to_team', {
        questionId,
        status: 'team_open',
        version: newVersion,
      });

      const members = this.auth.listTeamMembers(session.team_id);
      for (const member of members) {
        if (member.userId === user.userId) continue;
        const notifId = this.id('ntf');
        const notif: NotificationRecord = {
          id: notifId,
          recipientUserId: member.userId,
          sessionId,
          questionId,
          type: 'question.opened_to_team',
          createdAt: now,
          readAt: null,
        };
        this.db
          .prepare(
            `INSERT INTO notifications (id, recipient_user_id, session_id, question_id, type, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`
          )
          .run(notif.id, notif.recipientUserId, notif.sessionId, notif.questionId, notif.type, notif.createdAt);

        this.db
          .prepare(
            `INSERT INTO outbox_records (id, kind, payload, status, attempt_count, next_attempt_at)
             VALUES (?, 'notification_created', ?, 'pending', 0, ?)`
          )
          .run(this.id('out'), JSON.stringify(notif), now);
      }

      const response = { questionId, status: 'team_open', version: newVersion };
      this.saveIdempotency(user.userId, 'open_to_team', questionId, idempotencyKey, idem.payloadHash, response);
      return response;
    });

    this.flushOutbox();
    return result;
  }

  submitProposal(
    user: AuthUser,
    sessionId: string,
    questionId: string,
    answer: unknown,
    idempotencyKey?: string
  ) {
    const idem = this.checkIdempotency<{ proposalId: string; questionId: string }>(
      user.userId,
      'submit_proposal',
      questionId,
      idempotencyKey,
      { sessionId, questionId, answer }
    );
    if (idem.hit) return idem.response;

    const result = this.withImmediateTx(() => {
      this.requireSessionAccess(sessionId, user);
      const q = this.db
        .prepare(`SELECT id, status FROM questions WHERE id = ? AND session_id = ?`)
        .get(questionId, sessionId) as { id: string; status: string } | undefined;
      if (!q) throw new NotFoundError('Question not found');
      if (q.status !== 'team_open') {
        throw new ForbiddenError('Proposals are only allowed when the question is open to the team');
      }

      const proposalId = this.id('prp');
      const now = this.now();
      this.db
        .prepare(
          `INSERT INTO answer_proposals (id, question_id, author_user_id, answer, created_at)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(proposalId, questionId, user.userId, JSON.stringify(answer), now);

      this.appendEventTx(sessionId, 'user', user.userId, 'answer.proposed', {
        proposalId,
        questionId,
        authorUserId: user.userId,
        answer,
        createdAt: now,
      });

      const response = { proposalId, questionId };
      this.saveIdempotency(user.userId, 'submit_proposal', questionId, idempotencyKey, idem.payloadHash, response);
      return response;
    });

    this.flushOutbox();
    return result;
  }

  acceptFinalAnswer(
    user: AuthUser,
    sessionId: string,
    questionId: string,
    input: { answer: unknown; sourceProposalId?: string; expectedVersion: number },
    idempotencyKey?: string
  ) {
    const idem = this.checkIdempotency<{
      finalAnswerId: string;
      deliveryId: string;
      questionId: string;
      status: string;
      version: number;
    }>(user.userId, 'accept_final_answer', questionId, idempotencyKey, input);
    if (idem.hit) return idem.response;

    const result = this.withImmediateTx(() => {
      const session = this.requireSessionAccess(sessionId, user);
      if (session.owner_user_id !== user.userId) {
        throw new ForbiddenError('Only the session owner can accept a final answer');
      }

      const q = this.db
        .prepare(`SELECT id, status, version FROM questions WHERE id = ? AND session_id = ?`)
        .get(questionId, sessionId) as { id: string; status: string; version: number } | undefined;
      if (!q) throw new NotFoundError('Question not found');

      if (q.status !== 'owner_only' && q.status !== 'team_open') {
        throw new ConflictError(`Question is already in terminal state '${q.status}'`);
      }
      if (q.version !== input.expectedVersion) {
        throw new ConflictError(`Stale question version: expected ${input.expectedVersion}, actual ${q.version}`);
      }

      if (input.sourceProposalId) {
        const prop = this.db
          .prepare(`SELECT id FROM answer_proposals WHERE id = ? AND question_id = ?`)
          .get(input.sourceProposalId, questionId);
        if (!prop) {
          throw new ValidationError('Selected proposal does not belong to this question');
        }
      }

      const now = this.now();
      const upd = this.db
        .prepare(
          `UPDATE questions SET status = 'answered', version = version + 1
           WHERE id = ? AND status IN ('owner_only', 'team_open') AND version = ?`
        )
        .run(questionId, input.expectedVersion);

      if (upd.changes === 0) {
        throw new ConflictError('Concurrent modification on question');
      }

      const finalAnswerId = this.id('ans');
      const deliveryId = this.id('dlv');
      const newVersion = q.version + 1;

      this.db
        .prepare(
          `INSERT INTO final_answers (id, question_id, accepted_by_user_id, source_proposal_id, answer, accepted_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(
          finalAnswerId,
          questionId,
          user.userId,
          input.sourceProposalId ?? null,
          JSON.stringify(input.answer),
          now
        );

      this.db
        .prepare(
          `INSERT INTO answer_deliveries (id, final_answer_id, status, attempt_count)
           VALUES (?, ?, 'pending', 0)`
        )
        .run(deliveryId, finalAnswerId);

      this.db
        .prepare(`UPDATE sessions SET status = 'running', updated_at = ?, version = version + 1 WHERE id = ?`)
        .run(now, sessionId);

      this.appendEventTx(sessionId, 'user', user.userId, 'question.answered', {
        questionId,
        finalAnswerId,
        deliveryId,
        acceptedByUserId: user.userId,
        sourceProposalId: input.sourceProposalId ?? null,
        answer: input.answer,
        version: newVersion,
      });

      const response = {
        finalAnswerId,
        deliveryId,
        questionId,
        status: 'answered',
        version: newVersion,
      };
      this.saveIdempotency(
        user.userId,
        'accept_final_answer',
        questionId,
        idempotencyKey,
        idem.payloadHash,
        response
      );
      return response;
    });

    this.flushOutbox();
    this.emit('question_answered', { questionId, answer: input.answer });
    return result;
  }

  ackAnswerDelivery(
    user: AuthUser,
    input: { sessionId: string; questionId: string; deliveryId: string; agentId?: string; idempotencyKey: string }
  ) {
    const idem = this.checkIdempotency<{ deliveryId: string; status: string }>(
      user.userId,
      'ack_answer_delivery',
      input.deliveryId,
      input.idempotencyKey,
      input
    );
    if (idem.hit) return idem.response;

    const result = this.withImmediateTx(() => {
      this.requireSessionAccess(input.sessionId, user);
      const now = this.now();
      const upd = this.db
        .prepare(
          `UPDATE answer_deliveries
           SET status = 'delivered', delivered_at = ?, acked_by_agent_id = ?
           WHERE id = ? AND status IN ('pending', 'delivering', 'uncertain')`
        )
        .run(now, input.agentId ?? user.userId, input.deliveryId);

      if (upd.changes === 0) {
        const existing = this.db
          .prepare(`SELECT status FROM answer_deliveries WHERE id = ?`)
          .get(input.deliveryId) as { status: string } | undefined;
        if (!existing) throw new NotFoundError('Answer delivery not found');
      }

      this.appendEventTx(input.sessionId, 'agent', input.agentId ?? user.userId, 'answer.delivery_changed', {
        questionId: input.questionId,
        deliveryId: input.deliveryId,
        status: 'delivered',
      });

      const response = { deliveryId: input.deliveryId, status: 'delivered' };
      this.saveIdempotency(
        user.userId,
        'ack_answer_delivery',
        input.deliveryId,
        input.idempotencyKey,
        idem.payloadHash,
        response
      );
      return response;
    });

    this.flushOutbox();
    return result;
  }

  cancelSession(user: AuthUser, sessionId: string, idempotencyKey?: string) {
    const idem = this.checkIdempotency<{ sessionId: string; status: string }>(
      user.userId,
      'cancel_session',
      sessionId,
      idempotencyKey,
      { sessionId }
    );
    if (idem.hit) return idem.response;

    const result = this.withImmediateTx(() => {
      const session = this.requireSessionAccess(sessionId, user);
      if (session.owner_user_id !== user.userId) {
        throw new ForbiddenError('Only the session owner can cancel the session');
      }

      const now = this.now();
      this.db
        .prepare(`UPDATE sessions SET status = 'cancelled', updated_at = ?, version = version + 1 WHERE id = ?`)
        .run(now, sessionId);

      const pending = this.db
        .prepare(`SELECT id FROM questions WHERE session_id = ? AND status IN ('owner_only', 'team_open')`)
        .all(sessionId) as Array<{ id: string }>;

      this.db
        .prepare(
          `UPDATE questions SET status = 'cancelled', version = version + 1
           WHERE session_id = ? AND status IN ('owner_only', 'team_open')`
        )
        .run(sessionId);

      for (const q of pending) {
        this.appendEventTx(sessionId, 'user', user.userId, 'question.cancelled', { questionId: q.id });
      }
      this.appendEventTx(sessionId, 'user', user.userId, 'session.status_changed', { status: 'cancelled' });

      const response = { sessionId, status: 'cancelled' };
      this.saveIdempotency(user.userId, 'cancel_session', sessionId, idempotencyKey, idem.payloadHash, response);
      return response;
    });

    this.flushOutbox();
    return result;
  }

  getNotifications(user: AuthUser) {
    return this.db
      .prepare(`SELECT * FROM notifications WHERE recipient_user_id = ? ORDER BY created_at DESC LIMIT 100`)
      .all(user.userId);
  }
}
