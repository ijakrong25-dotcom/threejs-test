import path from 'node:path';
import { defineConfig, loadEnv } from 'vite';
import { generateAudioPackage } from './server/audioPipeline.js';
import { DEFAULT_GEMINI_MODEL, generateStoryboard, sanitizeErrorText } from './server/geminiStoryService.js';
import { DEFAULT_GEMINI_TTS_MODEL } from './server/geminiTtsService.js';

function readJsonBody(req, maxBytes = 32 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;

    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(Object.assign(new Error('Invalid JSON request body'), { statusCode: 400 }));
      }
    });

    req.on('error', (err) => reject(err));
  });
}

function sendJson(res, statusCode, data) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(data));
}

function createStoryAndAudioApiMiddleware(env) {
  const getRuntimeConfig = () => ({
    apiKey: env.GEMINI_API_KEY || process.env.GEMINI_API_KEY || '',
    model: env.GEMINI_MODEL || process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL,
    ttsModel: env.GEMINI_TTS_MODEL || process.env.GEMINI_TTS_MODEL || DEFAULT_GEMINI_TTS_MODEL,
  });

  const audioState = {
    inProgress: false,
    lastStatus: 'idle',
    lastError: null,
    lastManifestSummary: null,
  };

  return async (req, res, next) => {
    const urlPath = (req.url || '').split('?')[0];

    if (urlPath === '/api/story/health' && req.method === 'GET') {
      const { apiKey, model } = getRuntimeConfig();
      const configured = Boolean(apiKey && apiKey.trim() && apiKey.trim() !== 'your_gemini_api_key_here');
      sendJson(res, 200, { ok: true, configured, model });
      return;
    }

    if (urlPath === '/api/story/generate') {
      if (req.method !== 'POST') {
        sendJson(res, 405, {
          ok: false,
          error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST for /api/story/generate.' },
        });
        return;
      }

      const { apiKey, model } = getRuntimeConfig();
      try {
        const body = await readJsonBody(req, 32 * 1024);
        const result = await generateStoryboard({
          storyIdea: body?.storyIdea,
          durationSeconds: body?.durationSeconds,
          apiKey,
          model,
        });

        if (!result.ok) {
          sendJson(res, result.status, { ok: false, error: result.error });
          return;
        }

        sendJson(res, 200, {
          ok: true,
          model: result.model,
          storyboard: result.storyboard,
        });
      } catch (err) {
        const statusCode = err?.statusCode || 500;
        sendJson(res, statusCode, {
          ok: false,
          error: {
            code: statusCode === 400 ? 'INVALID_REQUEST' : 'SERVER_ERROR',
            message: sanitizeErrorText(err?.message || 'Unexpected server error', apiKey),
          },
        });
      }
      return;
    }

    if (urlPath === '/api/audio/health' && req.method === 'GET') {
      const { apiKey, ttsModel } = getRuntimeConfig();
      const configured = Boolean(apiKey && apiKey.trim() && apiKey.trim() !== 'your_gemini_api_key_here');
      sendJson(res, 200, { ok: true, configured, ttsModel });
      return;
    }

    if (urlPath === '/api/audio/status' && req.method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        inProgress: audioState.inProgress,
        status: audioState.lastStatus,
        error: audioState.lastError,
        manifest: audioState.lastManifestSummary,
      });
      return;
    }

    if (urlPath === '/api/audio/generate') {
      if (req.method !== 'POST') {
        sendJson(res, 405, {
          ok: false,
          error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST for /api/audio/generate.' },
        });
        return;
      }

      if (audioState.inProgress) {
        sendJson(res, 409, {
          ok: false,
          error: {
            code: 'GENERATION_IN_PROGRESS',
            message: 'Audio generation is already running. Please wait for it to finish.',
          },
        });
        return;
      }

      const { apiKey, ttsModel } = getRuntimeConfig();
      audioState.inProgress = true;
      audioState.lastStatus = 'generating';
      audioState.lastError = null;

      try {
        const body = await readJsonBody(req, 256 * 1024);
        const result = await generateAudioPackage({
          storyboard: body?.storyboard,
          apiKey,
          ttsModel,
          publicRootDir: path.resolve(process.cwd(), 'public'),
        });

        if (!result.ok) {
          audioState.lastStatus = 'error';
          audioState.lastError = result.error;
          sendJson(res, result.status, { ok: false, error: result.error });
          return;
        }

        audioState.lastStatus = 'ready';
        audioState.lastManifestSummary = {
          story_id: result.manifest.story_id,
          story_title: result.manifest.story_title,
          total_duration_seconds: result.manifest.total_duration_seconds,
          final_mix_url: result.manifest.final_mix.public_url,
          valid: result.manifest.validation.valid,
        };
        sendJson(res, 200, { ok: true, manifest: result.manifest });
      } catch (err) {
        const statusCode = err?.statusCode || 500;
        const safeErr = {
          code: statusCode === 400 ? 'INVALID_REQUEST' : statusCode === 413 ? 'PAYLOAD_TOO_LARGE' : 'SERVER_ERROR',
          message: sanitizeErrorText(err?.message || 'Unexpected audio server error', apiKey),
        };
        audioState.lastStatus = 'error';
        audioState.lastError = safeErr;
        sendJson(res, statusCode, { ok: false, error: safeErr });
      } finally {
        audioState.inProgress = false;
      }
      return;
    }

    next();
  };
}

export default defineConfig(({ mode }) => {
  // Load all server env vars (including GEMINI_API_KEY without VITE_ prefix) strictly inside Node
  const env = loadEnv(mode, process.cwd(), '');

  return {
    plugins: [
      {
        name: 'story-planner-api',
        configureServer(server) {
          server.middlewares.use(createStoryAndAudioApiMiddleware(env));
        },
        configurePreviewServer(server) {
          server.middlewares.use(createStoryAndAudioApiMiddleware(env));
        },
      },
    ],
  };
});
