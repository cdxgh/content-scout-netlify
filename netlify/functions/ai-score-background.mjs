import { AppError, aiScore, enforceRateLimit, persistAiJob } from './core.mjs';

export default async function handler(request, context) {
  let payload;
  try {
    payload = await request.json();
  } catch {
    return new Response('Request body must be valid JSON.', { status: 400 });
  }

  const jobId = String(payload?.jobId || '');
  if (!/^[0-9a-f-]{36}$/i.test(jobId)) {
    return new Response('Invalid AI job ID.', { status: 400 });
  }

  try {
    await persistAiJob(jobId, 'running');
    await enforceRateLimit('ai', context.ip);
    const result = await aiScore(payload?.item || {});
    await persistAiJob(jobId, 'done', result);
  } catch (error) {
    const message = error instanceof AppError
      ? error.message
      : 'Unexpected server error while scoring this video.';
    console.error('Background AI scoring failed:', error instanceof AppError ? error.message : error.name);
    try {
      await persistAiJob(jobId, 'error', message);
    } catch (storageError) {
      console.error('Could not save AI scoring error:', storageError.name);
    }
  }

  return new Response(null, { status: 202 });
}

export const config = { background: true };
