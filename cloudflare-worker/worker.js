/**
 * Cloudflare Worker - Micro-proxy OAuth + API per Genesys Cloud Multi-Client Hub
 * Risolve il blocco CORS sia su login.<region>/oauth/token che sulle chiamate api.<region>/api/...
 * effettuate con token client_credentials.
 */

const ALLOWED_ORIGINS = [
  'https://sergiopicchioni.github.io',
  'http://localhost',
  'http://127.0.0.1'
];

const ALLOWED_REGIONS = new Set([
  'mypurecloud.ie',
  'euw2.pure.cloud',
  'mypurecloud.de',
  'euc2.pure.cloud',
  'mypurecloud.com',
  'usw2.pure.cloud',
  'cac1.pure.cloud',
  'sae1.pure.cloud',
  'mypurecloud.com.au',
  'mypurecloud.jp',
  'apne2.pure.cloud',
  'aps1.pure.cloud'
]);

function corsHeaders(origin) {
  const allowed = ALLOWED_ORIGINS.some((o) => origin === o || origin.startsWith(o + ':'))
    ? origin
    : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept',
    'Access-Control-Expose-Headers': 'Retry-After, ININ-Correlation-Id',
    'Vary': 'Origin'
  };
}

function jsonError(status, message, headers) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { ...headers, 'Content-Type': 'application/json' }
  });
}

export default {
  async fetch(request) {
    const origin = request.headers.get('Origin') || '';
    const headers = corsHeaders(origin);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers });
    }

    const url = new URL(request.url);
    const region = (url.searchParams.get('region') || '').trim();
    if (!ALLOWED_REGIONS.has(region)) {
      return jsonError(400, 'Invalid or unsupported region', headers);
    }

    const auth = request.headers.get('Authorization') || '';

    // 1. Token OAuth (client_credentials) -> login.<region>/oauth/token
    if (url.pathname === '/' || url.pathname === '/token' || url.pathname === '/oauth/token') {
      if (request.method !== 'POST') {
        return jsonError(405, 'Method not allowed', headers);
      }
      if (!auth.startsWith('Basic ')) {
        return jsonError(400, 'Missing Basic Authorization header', headers);
      }
      const bodyText = await request.text();
      const upstream = await fetch(`https://login.${region}/oauth/token`, {
        method: 'POST',
        headers: {
          'Authorization': auth,
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: bodyText || 'grant_type=client_credentials'
      });
      const respText = await upstream.text();
      return new Response(respText, {
        status: upstream.status,
        headers: {
          ...headers,
          'Content-Type': upstream.headers.get('Content-Type') || 'application/json'
        }
      });
    }

    // 2. Chiamate REST Genesys -> api.<region>/api/...
    if (url.pathname.startsWith('/api/')) {
      if (!auth.startsWith('Bearer ')) {
        return jsonError(401, 'Missing Bearer Authorization header', headers);
      }

      const forwardParams = new URLSearchParams(url.searchParams);
      forwardParams.delete('region');
      const qs = forwardParams.toString();
      const targetUrl = `https://api.${region}${url.pathname}${qs ? '?' + qs : ''}`;

      const fwdHeaders = {
        'Authorization': auth,
        'Accept': request.headers.get('Accept') || 'application/json'
      };
      const contentType = request.headers.get('Content-Type');
      if (contentType) fwdHeaders['Content-Type'] = contentType;

      const hasBody = !['GET', 'HEAD'].includes(request.method.toUpperCase());
      const upstream = await fetch(targetUrl, {
        method: request.method,
        headers: fwdHeaders,
        body: hasBody ? await request.arrayBuffer() : undefined
      });

      const respBuf = await upstream.arrayBuffer();
      return new Response(respBuf, {
        status: upstream.status,
        headers: {
          ...headers,
          'Content-Type': upstream.headers.get('Content-Type') || 'application/json'
        }
      });
    }

    return jsonError(404, 'Unsupported path. Use /oauth/token or /api/...', headers);
  }
};
