import 'dotenv/config';
import { z } from 'zod';

const AuthUserSchema = z.object({
  userId: z.string().min(1),
  teamId: z.string().min(1),
  name: z.string().min(1),
});

const EnvSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  PUBLIC_BASE_URL: z.string().url().default('http://localhost:3000'),
  MCP_PATH: z.string().startsWith('/').default('/mcp'),
  REALTIME_PATH: z.string().startsWith('/').default('/socket.io'),
  DATABASE_URL: z.string().min(1).default('file:./data/shared-sessions.db'),
  CORS_ALLOWED_ORIGINS: z
    .string()
    .default('http://localhost:3000,http://localhost:5173')
    .transform((s) =>
      s
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean)
    ),
  AUTH_TOKENS_JSON: z
    .string()
    .default(
      JSON.stringify({
        tok_alice: { userId: 'usr_alice', teamId: 'team_alpha', name: 'Alice' },
        tok_bob: { userId: 'usr_bob', teamId: 'team_alpha', name: 'Bob' },
        tok_carol: { userId: 'usr_carol', teamId: 'team_beta', name: 'Carol' },
      })
    )
    .transform((raw) => z.record(z.string(), AuthUserSchema).parse(JSON.parse(raw))),
});

export type AuthUser = z.infer<typeof AuthUserSchema>;
export type AppConfig = z.infer<typeof EnvSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return EnvSchema.parse(env);
}
