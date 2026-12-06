import express from 'express';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { config } from './config.js';
import { errorHandler } from './errors.js';
import { recipesRouter } from './routes/recipes.js';
import { tagsRouter } from './routes/tags.js';
import { importsRouter } from './routes/imports.js';
import { settingsRouter } from './routes/settings.js';
import { backupsRouter } from './routes/backups.js';
import { shareRouter } from './routes/share.js';
import { isProtectedApiRequest, requireBasicAuth } from './middleware/basicAuth.js';
import { getPublicPreferences } from './services/settingsStore.js';

const appVersion = JSON.parse(
  readFileSync(path.join(config.rootDir, 'shared', 'app-version.json'), 'utf8')
);

// Recipe images may be remote (imported pages) or data URLs (uploads, AI step
// images); everything else is same-origin. React sets inline style attributes.
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https: http:",
  "connect-src 'self'",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join('; ');

export function createApp() {
  const app = express();
  // Recipes can carry data-URL cover images and AI step images, so allow larger bodies.
  const defaultJsonParser = express.json({ limit: '30mb' });

  app.disable('x-powered-by');
  if (config.trustProxy) {
    // Only when deployed behind a reverse proxy: makes req.ip the real client
    // address (used by the login throttle). Accepts a hop count or subnet list.
    const hops = Number(config.trustProxy);
    app.set('trust proxy', Number.isInteger(hops) ? hops : config.trustProxy);
  }

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);
    next();
  });

  app.use(requireBasicAuth);

  app.use((req, res, next) => {
    // Bodies are only read for authenticated management requests; every public
    // route is a GET, so anonymous clients cannot make the server buffer 30 MB.
    if (!isProtectedApiRequest(req) || req.path === '/api/imports/photos') {
      next();
      return;
    }
    defaultJsonParser(req, res, next);
  });

  app.get('/api/health', (req, res) => {
    res.json({ status: 'ok' });
  });

  app.get('/api/version', (req, res) => {
    res.json(appVersion);
  });

  app.get('/api/preferences', async (req, res, next) => {
    try {
      res.json({ preferences: await getPublicPreferences() });
    } catch (error) {
      next(error);
    }
  });

  app.use('/api/recipes', recipesRouter);
  app.use('/api/tags', tagsRouter);
  app.use('/api/imports', importsRouter);
  app.use('/api/settings', settingsRouter);
  app.use('/api/backups', backupsRouter);
  app.use('/api/share', shareRouter);

  if (existsSync(config.frontendDist)) {
    app.use(express.static(config.frontendDist));
    app.use((req, res, next) => {
      if (req.path.startsWith('/api/')) {
        next();
        return;
      }
      res.sendFile(path.join(config.frontendDist, 'index.html'));
    });
  }

  app.use(errorHandler);
  return app;
}
