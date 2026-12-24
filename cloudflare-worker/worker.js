/**
 * Cloudflare Worker - Micro-proxy OAuth Token per Genesys Cloud Multi-Client Hub
 * Risolve il blocco CORS su POST https://login.<region>/oauth/token (client_credentials).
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
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Vary': 'Origin'
  };
}

export default {
  async fetch(request) {
    const origin = request.headers.get('Origin') || '';
    const headers = corsHeaders(origin);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers });
    }

    if (request.method !== 'POST') {
      return new Response(JSON.stringify({ error: 'Method not allowed' }), {
        status: 405,
        headers: { ...headers, 'Content-Type': 'application/json' }
      });
    }

    const url = new URL(request.url);
    const region = (url.searchParams.get('region') || '').trim();
    if (!ALLOWED_REGIONS.has(region)) {
      return new Response(JSON.stringify({ error: 'Invalid or unsupported region' }), {
        status: 400,
        headers: { ...headers, 'Content-Type': 'application/json' }
      });
    }

    const auth = request.headers.get('Authorization') || '';
    if (!auth.startsWith('Basic ')) {
      return new Response(JSON.stringify({ error: 'Missing Basic Authorization header' }), {
        status: 400,
        headers: { ...headers, 'Content-Type': 'application/json' }
      });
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
};
