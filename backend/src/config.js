import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_OPENAI_MODEL } from './llmOptions.js';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(currentDir, '..', '..');

export const config = {
  appName: 'TL Recipe Core',
  appSecret: process.env.APP_SECRET || 'dev-only-change-me',
  basicAuth: {
    email: process.env.BASIC_AUTH_EMAIL || 'admin@example.com',
    password: process.env.BASIC_AUTH_PASSWORD || 'change-me',
    realm: process.env.BASIC_AUTH_REALM || 'TL Recipe Core'
  },
  databaseUrl:
    process.env.DATABASE_URL ||
    'postgres://tl_recipe:tl_recipe@localhost:5432/tl_recipe_core',
  databaseStartupRetries: Number(process.env.DATABASE_STARTUP_RETRIES || 30),
  databaseStartupRetryMs: Number(process.env.DATABASE_STARTUP_RETRY_MS || 2000),
  importAllowPrivateHosts: process.env.IMPORT_ALLOW_PRIVATE_HOSTS === 'true',
  allowInsecureDefaults: process.env.ALLOW_INSECURE_DEFAULTS === 'true',
  trustProxy: process.env.TRUST_PROXY || '',
  frontendDist: process.env.FRONTEND_DIST || path.join(rootDir, 'frontend', 'dist'),
  migrationsDir: path.join(rootDir, 'database', 'migrations'),
  nodeEnv: process.env.NODE_ENV || 'development',
  openai: {
    apiKey: process.env.OPENAI_API_KEY || '',
    baseUrl: process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
    imageModel: process.env.OPENAI_IMAGE_MODEL || 'gpt-image-1',
    model: process.env.OPENAI_MODEL || DEFAULT_OPENAI_MODEL
  },
  port: Number(process.env.PORT || 8080),
  rootDir,
  seedSampleData: process.env.SEED_SAMPLE_DATA !== 'false'
};

const PLACEHOLDER_SECRETS = new Set([
  'dev-only-change-me',
  'change-me',
  'change-me-use-a-long-random-secret',
  'replace-with-a-long-random-secret',
  'local-dev-change-me'
]);
const PLACEHOLDER_PASSWORDS = new Set(['change-me', 'changeme', 'password', 'admin']);

// Problems that make a production deployment trivially takeable: the fallback
// values are published in this repository, so they are not secrets.
export function findInsecureConfig(candidate = config) {
  const problems = [];
  const secret = String(candidate.appSecret || '');
  if (PLACEHOLDER_SECRETS.has(secret) || secret.length < 16) {
    problems.push('APP_SECRET must be set to a random value of at least 16 characters');
  }
  const password = String(candidate.basicAuth?.password || '');
  if (PLACEHOLDER_PASSWORDS.has(password.toLowerCase()) || password.length < 8) {
    problems.push('BASIC_AUTH_PASSWORD must be changed from the default (at least 8 characters)');
  }
  return problems;
}

export function assertSecureConfig(candidate = config) {
  const problems = findInsecureConfig(candidate);
  if (!problems.length) return;

  if (candidate.nodeEnv === 'production' && !candidate.allowInsecureDefaults) {
    throw new Error(
      `Refusing to start with insecure configuration:\n- ${problems.join('\n- ')}\n` +
        'Set these in .env (see .env.example). For a throwaway local run only, set ALLOW_INSECURE_DEFAULTS=true.'
    );
  }
  for (const problem of problems) console.warn(`Insecure configuration: ${problem}`);
}
