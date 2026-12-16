import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function resolveSqlitePath(databaseUrl: string): string {
  if (databaseUrl === ':memory:') return ':memory:';
  const stripped = databaseUrl.startsWith('file:') ? databaseUrl.slice(5) : databaseUrl;
  return path.resolve(stripped);
}

export function openDatabase(databaseUrl: string): DatabaseSync {
  const dbPath = resolveSqlitePath(databaseUrl);
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA foreign_keys = ON;');

  migrateSchema(db);
  return db;
}

function migrateSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      team_id TEXT NOT NULL,
      owner_user_id TEXT NOT NULL,
      title TEXT,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS agent_participants (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      run_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      agent_name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('contributor', 'observer')),
      joined_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS session_subscriptions (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (session_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS questions (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      run_id TEXT NOT NULL,
      agent_request_id TEXT NOT NULL,
      created_by_agent_id TEXT NOT NULL,
      prompt TEXT NOT NULL,
      input_schema TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('owner_only', 'team_open', 'answered', 'cancelled', 'invalidated')),
      version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      opened_to_team_at TEXT,
      UNIQUE (session_id, run_id, agent_request_id)
    );

    CREATE TABLE IF NOT EXISTS answer_proposals (
      id TEXT PRIMARY KEY,
      question_id TEXT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
      author_user_id TEXT NOT NULL,
      answer TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS final_answers (
      id TEXT PRIMARY KEY,
      question_id TEXT NOT NULL UNIQUE REFERENCES questions(id) ON DELETE CASCADE,
      accepted_by_user_id TEXT NOT NULL,
      source_proposal_id TEXT REFERENCES answer_proposals(id),
      answer TEXT NOT NULL,
      accepted_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS answer_deliveries (
      id TEXT PRIMARY KEY,
      final_answer_id TEXT NOT NULL UNIQUE REFERENCES final_answers(id) ON DELETE CASCADE,
      status TEXT NOT NULL CHECK (status IN ('pending', 'delivering', 'delivered', 'failed', 'uncertain')),
      attempt_count INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      delivered_at TEXT,
      acked_by_agent_id TEXT
    );

    CREATE TABLE IF NOT EXISTS session_events (
      event_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      sequence INTEGER NOT NULL,
      actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'agent', 'system')),
      actor_id TEXT NOT NULL,
      type TEXT NOT NULL,
      payload TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      UNIQUE (session_id, sequence)
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      recipient_user_id TEXT NOT NULL,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      question_id TEXT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      created_at TEXT NOT NULL,
      read_at TEXT
    );

    CREATE TABLE IF NOT EXISTS outbox_records (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      payload TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'published', 'failed')),
      attempt_count INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS idempotency_records (
      key TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      operation TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      response TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (actor_id, operation, resource_id, key)
    );
  `);
}
