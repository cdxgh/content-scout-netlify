import { AppError, dispatch } from './core.mjs';

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store'
    }
  });
}

export default async function handler(request, context) {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'Use POST for API requests.' }, 405);
  }
  const contentLength = Number(request.headers.get('content-length') || 0);
  if (contentLength > 1024 * 1024) {
    return jsonResponse({ error: 'Request is too large.' }, 413);
  }
  let payload;
  try {
    payload = await request.json();
  } catch {
    return jsonResponse({ error: 'Request body must be valid JSON.' }, 400);
  }
  try {
    const result = await dispatch(payload?.fn, payload?.args, { ip: context.ip });
    return jsonResponse({ result });
  } catch (error) {
    const status = error instanceof AppError ? error.status : 500;
    if (status >= 500) {
      console.error('Content Scout API error:', error instanceof AppError ? error.message : error.name);
    }
    return jsonResponse({
      error: error instanceof AppError ? error.message : 'Unexpected server error.'
    }, status);
  }
}
