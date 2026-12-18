import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AuthUser } from '../config.js';
import { NotFoundError, ValidationError } from '../errors.js';

export type AgentProvider = 'agy' | 'codex' | 'claude';
export type AgentProviderQuery = AgentProvider | 'auto';

export interface AgentAction {
  timestamp?: string;
  tool: string;
  args?: unknown;
  output?: string;
}

export interface AgentSessionTurn {
  turnIndex: number;
  ownerAsk: {
    timestamp?: string;
    text: string;
  };
  agentActions: AgentAction[];
  agentResponse: {
    timestamp?: string;
    text: string;
  } | null;
}

export interface AgentSessionHistory {
  provider: AgentProvider;
  sessionId: string;
  sourcePath: string;
  owner: {
    userId: string;
    name: string;
  };
  summary: {
    totalTurns: number;
    ownerAsksCount: number;
    agentActionsCount: number;
    agentResponsesCount: number;
  };
  history: AgentSessionTurn[];
}

export interface AgentHistoryDirectories {
  agyDir?: string;
  codexDir?: string;
  claudeDir?: string;
}

function truncateText(text: string, maxLen = 400): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLen) return trimmed;
  return `${trimmed.slice(0, maxLen)}...`;
}

function tryParseJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function cleanAgyUserContent(raw: string): string {
  const match = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (match) return match[1].trim();
  return raw.trim();
}

function findFileRecursive(rootDir: string, predicate: (fileName: string, fullPath: string) => boolean): string | null {
  if (!fs.existsSync(rootDir)) return null;
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      const found = findFileRecursive(fullPath, predicate);
      if (found) return found;
    } else if (entry.isFile() && predicate(entry.name, fullPath)) {
      return fullPath;
    }
  }
  return null;
}

export class AgentHistoryService {
  private readonly agyDir: string;
  private readonly codexDir: string;
  private readonly claudeDir: string;

  constructor(dirs: AgentHistoryDirectories = {}) {
    const home = os.homedir();
    this.agyDir = dirs.agyDir ?? path.join(home, '.gemini', 'antigravity', 'brain');
    this.codexDir = dirs.codexDir ?? path.join(home, '.codex', 'sessions');
    this.claudeDir = dirs.claudeDir ?? path.join(home, '.claude', 'projects');
  }

  getSessionHistory(
    user: AuthUser,
    input: {
      sessionId: string;
      provider?: AgentProviderQuery;
      limit?: number;
    }
  ): AgentSessionHistory {
    const sessionId = input.sessionId.trim();
    if (!sessionId || sessionId.includes('/') || sessionId.includes('\\') || sessionId.includes('..') || sessionId.includes('\0')) {
      throw new ValidationError('Invalid sessionId');
    }

    const providerQuery: AgentProviderQuery = input.provider ?? 'auto';
    const providersToSearch: AgentProvider[] =
      providerQuery === 'auto' ? ['agy', 'codex', 'claude'] : [providerQuery];

    let resolved: { provider: AgentProvider; filePath: string } | null = null;
    for (const provider of providersToSearch) {
      const filePath = this.locateSessionFile(provider, sessionId);
      if (filePath) {
        resolved = { provider, filePath };
        break;
      }
    }

    if (!resolved) {
      throw new NotFoundError(
        `Session '${sessionId}' not found for provider '${providerQuery}'`
      );
    }

    const lines = this.readJsonl(resolved.filePath);
    let turns: AgentSessionTurn[];
    if (resolved.provider === 'agy') {
      turns = this.parseAgyTranscript(lines);
    } else if (resolved.provider === 'claude') {
      turns = this.parseClaudeTranscript(lines);
    } else {
      turns = this.parseCodexTranscript(lines);
    }

    const limit = Math.min(Math.max(input.limit ?? 100, 1), 500);
    const slicedTurns = turns.length > limit ? turns.slice(-limit) : turns;

    return {
      provider: resolved.provider,
      sessionId,
      sourcePath: resolved.filePath,
      owner: {
        userId: user.userId,
        name: user.name,
      },
      summary: {
        totalTurns: slicedTurns.length,
        ownerAsksCount: slicedTurns.filter((t) => Boolean(t.ownerAsk.text)).length,
        agentActionsCount: slicedTurns.reduce((sum, t) => sum + t.agentActions.length, 0),
        agentResponsesCount: slicedTurns.filter((t) => Boolean(t.agentResponse?.text)).length,
      },
      history: slicedTurns,
    };
  }

  private locateSessionFile(provider: AgentProvider, sessionId: string): string | null {
    if (provider === 'agy') {
      const primary = path.join(this.agyDir, sessionId, '.system_generated', 'logs', 'transcript.jsonl');
      if (fs.existsSync(primary)) return primary;
      const full = path.join(this.agyDir, sessionId, '.system_generated', 'logs', 'transcript_full.jsonl');
      if (fs.existsSync(full)) return full;
      return null;
    }

    if (provider === 'claude') {
      return findFileRecursive(
        this.claudeDir,
        (fileName) => fileName === `${sessionId}.jsonl` || (fileName.endsWith('.jsonl') && fileName.includes(sessionId))
      );
    }

    return findFileRecursive(
      this.codexDir,
      (fileName) => fileName.endsWith('.jsonl') && fileName.includes(sessionId)
    );
  }

  private readJsonl(filePath: string): Array<Record<string, unknown>> {
    const raw = fs.readFileSync(filePath, 'utf8');
    const records: Array<Record<string, unknown>> = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object') {
          records.push(parsed as Record<string, unknown>);
        }
      } catch {
        // Ignore malformed lines in partial or streaming logs.
      }
    }
    return records;
  }

  private ensureTurn(turns: AgentSessionTurn[], timestamp?: string): AgentSessionTurn {
    if (turns.length === 0) {
      turns.push({
        turnIndex: 1,
        ownerAsk: { timestamp, text: '' },
        agentActions: [],
        agentResponse: null,
      });
    }
    return turns[turns.length - 1];
  }

  private appendResponse(turn: AgentSessionTurn, text: string, timestamp?: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (!turn.agentResponse) {
      turn.agentResponse = { timestamp, text: trimmed };
    } else if (turn.agentResponse.text !== trimmed) {
      turn.agentResponse = {
        timestamp: timestamp ?? turn.agentResponse.timestamp,
        text: `${turn.agentResponse.text}\n\n${trimmed}`,
      };
    }
  }

  private parseAgyTranscript(lines: Array<Record<string, unknown>>): AgentSessionTurn[] {
    const turns: AgentSessionTurn[] = [];

    for (const line of lines) {
      const type = String(line.type ?? '');
      const timestamp = typeof line.created_at === 'string' ? line.created_at : undefined;

      if (type === 'USER_INPUT' && typeof line.content === 'string') {
        turns.push({
          turnIndex: turns.length + 1,
          ownerAsk: {
            timestamp,
            text: cleanAgyUserContent(line.content),
          },
          agentActions: [],
          agentResponse: null,
        });
        continue;
      }

      if (type === 'PLANNER_RESPONSE') {
        const turn = this.ensureTurn(turns, timestamp);
        if (Array.isArray(line.tool_calls)) {
          for (const tc of line.tool_calls as Array<Record<string, unknown>>) {
            const toolName = String(tc.name ?? 'unknown_tool');
            const parsedArgs = tryParseJson(tc.args);
            if (
              toolName === 'notify_user' &&
              parsedArgs &&
              typeof parsedArgs === 'object' &&
              typeof (parsedArgs as Record<string, unknown>).Message === 'string'
            ) {
              this.appendResponse(turn, String((parsedArgs as Record<string, unknown>).Message), timestamp);
            } else {
              turn.agentActions.push({
                timestamp,
                tool: toolName,
                ...(parsedArgs !== undefined ? { args: parsedArgs } : {}),
              });
            }
          }
        }

        const responseText =
          typeof line.response === 'string'
            ? line.response
            : typeof line.text === 'string'
              ? line.text
              : typeof line.content === 'string'
                ? line.content
                : '';
        if (responseText) {
          this.appendResponse(turn, responseText, timestamp);
        }
        continue;
      }

      if (type === 'GENERIC' && typeof line.content === 'string' && turns.length > 0) {
        const turn = turns[turns.length - 1];
        const pendingAction = [...turn.agentActions].reverse().find((a) => a.output === undefined);
        if (pendingAction) {
          pendingAction.output = truncateText(line.content);
        }
      }
    }

    return turns;
  }

  private parseClaudeTranscript(lines: Array<Record<string, unknown>>): AgentSessionTurn[] {
    const turns: AgentSessionTurn[] = [];

    for (const line of lines) {
      const type = String(line.type ?? '');
      const timestamp = typeof line.timestamp === 'string' ? line.timestamp : undefined;
      const message =
        line.message && typeof line.message === 'object'
          ? (line.message as Record<string, unknown>)
          : undefined;
      if (!message) continue;

      if (type === 'user' && message.role === 'user') {
        const content = message.content;
        const textParts: string[] = [];

        if (typeof content === 'string') {
          textParts.push(content);
        } else if (Array.isArray(content)) {
          for (const item of content as Array<Record<string, unknown>>) {
            if (item.type === 'text' && typeof item.text === 'string') {
              textParts.push(item.text);
            } else if (item.type === 'tool_result' && turns.length > 0) {
              const turn = turns[turns.length - 1];
              const pendingAction = [...turn.agentActions].reverse().find((a) => a.output === undefined);
              if (pendingAction) {
                const rawOut =
                  typeof item.content === 'string' ? item.content : JSON.stringify(item.content ?? '');
                pendingAction.output = truncateText(rawOut);
              }
            }
          }
        }

        const combined = textParts.join('\n').trim();
        if (combined) {
          turns.push({
            turnIndex: turns.length + 1,
            ownerAsk: { timestamp, text: combined },
            agentActions: [],
            agentResponse: null,
          });
        }
        continue;
      }

      if (type === 'assistant' && message.role === 'assistant') {
        const turn = this.ensureTurn(turns, timestamp);
        const content = message.content;
        if (typeof content === 'string') {
          this.appendResponse(turn, content, timestamp);
        } else if (Array.isArray(content)) {
          for (const item of content as Array<Record<string, unknown>>) {
            if (item.type === 'tool_use') {
              turn.agentActions.push({
                timestamp,
                tool: String(item.name ?? 'unknown_tool'),
                ...(item.input !== undefined ? { args: item.input } : {}),
              });
            } else if (item.type === 'text' && typeof item.text === 'string') {
              this.appendResponse(turn, item.text, timestamp);
            }
          }
        }
      }
    }

    return turns;
  }

  private parseCodexTranscript(lines: Array<Record<string, unknown>>): AgentSessionTurn[] {
    const turns: AgentSessionTurn[] = [];

    for (const line of lines) {
      const type = String(line.type ?? '');
      const timestamp = typeof line.timestamp === 'string' ? line.timestamp : undefined;
      const payload =
        line.payload && typeof line.payload === 'object'
          ? (line.payload as Record<string, unknown>)
          : undefined;
      if (!payload) continue;

      if (type === 'event_msg') {
        const payloadType = String(payload.type ?? '');
        if (payloadType === 'user_message' && typeof payload.message === 'string') {
          turns.push({
            turnIndex: turns.length + 1,
            ownerAsk: { timestamp, text: payload.message.trim() },
            agentActions: [],
            agentResponse: null,
          });
        } else if (payloadType === 'agent_message' && typeof payload.message === 'string') {
          const turn = this.ensureTurn(turns, timestamp);
          this.appendResponse(turn, payload.message, timestamp);
        }
        continue;
      }

      if (type === 'response_item') {
        const payloadType = String(payload.type ?? '');
        if (payloadType === 'message') {
          const role = String(payload.role ?? '');
          const contentArr = Array.isArray(payload.content)
            ? (payload.content as Array<Record<string, unknown>>)
            : [];
          const text = contentArr
            .map((c) => (typeof c.text === 'string' ? c.text : ''))
            .filter(Boolean)
            .join('\n')
            .trim();
          if (!text) continue;

          if (role === 'user') {
            const last = turns[turns.length - 1];
            if (!last || last.ownerAsk.text !== text) {
              turns.push({
                turnIndex: turns.length + 1,
                ownerAsk: { timestamp, text },
                agentActions: [],
                agentResponse: null,
              });
            }
          } else if (role === 'assistant') {
            const turn = this.ensureTurn(turns, timestamp);
            this.appendResponse(turn, text, timestamp);
          }
        } else if (payloadType === 'function_call' || payloadType === 'custom_tool_call') {
          const turn = this.ensureTurn(turns, timestamp);
          turn.agentActions.push({
            timestamp,
            tool: String(payload.name ?? 'unknown_tool'),
            args: tryParseJson(payload.arguments ?? payload.input),
          });
        } else if (payloadType === 'function_call_output' && turns.length > 0) {
          const turn = turns[turns.length - 1];
          const pendingAction = [...turn.agentActions].reverse().find((a) => a.output === undefined);
          if (pendingAction && typeof payload.output === 'string') {
            pendingAction.output = truncateText(payload.output);
          }
        }
      }
    }

    return turns;
  }
}
