import 'dotenv/config';

export const config = {
  port: Number(process.env.PORT ?? 3000),
  host: process.env.HOST ?? '0.0.0.0',
  nodeEnv: process.env.NODE_ENV ?? 'development',
  jwtSecret: process.env.JWT_SECRET ?? 'tomato_dev_jwt_secret_change_in_prod',
  databaseUrl:
    process.env.DATABASE_URL ??
    'postgres://tomato:tomato_dev_password@localhost:5432/tomato_live',
  redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379',
  paymentWebhookSecret:
    process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
  enableEvalHooks: process.env.ENABLE_EVAL_HOOKS === 'true',
  autoMigrate: process.env.AUTO_MIGRATE === 'true',
  runWorkerInApi: process.env.RUN_WORKER_IN_API !== 'false',
  geminiApiKey: process.env.GEMINI_API_KEY ?? '',
  geminiModel: process.env.GEMINI_MODEL ?? 'gemini-2.5-flash',
  openaiApiKey: process.env.OPENAI_API_KEY ?? '',
  openaiBaseUrl: process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
  openaiModel: process.env.OPENAI_MODEL ?? 'gpt-4o-mini',
  riderOfflineThresholdMs: 60_000,
  offerTtlMs: 30_000,
  webhookMaxSkewSeconds: 300,
} as const;
