// Duck.ai 反向代理（零依赖 Node 20+）
// 把 duck.ai 的页面、脚本和 /duckchat/v1 接口整体反代到自己的域名下。
const http = require('http');
const https = require('https');

const UPSTREAM = 'https://duck.ai';
const PORT = process.env.PORT || 3000;
const PUBLIC_HOST = process.env.PUBLIC_HOST || '';

// 限速：每个 IP 每分钟多少次、全站每分钟多少次（可用环境变量覆盖）
const LIMIT_IP = Number(process.env.RATE_LIMIT_PER_IP || 60);
const LIMIT_GLOBAL = Number(process.env.RATE_LIMIT_GLOBAL || 180);
const WINDOW_MS = 60 * 1000;
const buckets = new Map();
let globalBucket = { count: 0, resetAt: Date.now() + WINDOW_MS };

function hit(map, key, now) {
  let b = map.get(key);
  if (!b || now >= b.resetAt) { b = { count: 0, resetAt: now + WINDOW_MS }; map.set(key, b); }
  b.count++;
  return b;
}

const REWRITE_TYPES = /^(text\/html|text\/css|application\/javascript|text\/javascript|application\/x-javascript|image\/svg\+xml|application\/json|text\/plain)/i;
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te',
  'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length',
  'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-for'
]);

function rewriteText(text, ownHost) {
  return text
    .replace(/https?:\/\/(?:www\.)?duck\.ai/gi, 'https://' + ownHost)
    .replace(/https?:\/\/(?:www\.)?duckduckgo\.com/gi, 'https://' + ownHost)
    .replace(/\/\/(?:www\.)?duck\.ai/gi, '//' + ownHost)
    .replace(/([^a-z0-9.-])duck\.ai(?![a-z0-9-])/gi, '$1' + ownHost)
    .replace(/([^a-z0-9.-])duckduckgo\.com(?![a-z0-9-])/gi, '$1' + ownHost);
}

const server = http.createServer((req, res) => {
  const ownHost = (PUBLIC_HOST || req.headers.host || '').split(':')[0];

  if (req.url === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, upstream: UPSTREAM, host: ownHost }));
    return;
  }

  if (req.url === '/whoami') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ xff: req.headers['x-forwarded-for'] || null, remote: req.socket.remoteAddress, limitIp: LIMIT_IP, limitGlobal: LIMIT_GLOBAL }));
    return;
  }

  // 限速（Railway 会带 x-forwarded-for）
  const now = Date.now();
  const xff = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
  const ip = xff.length ? xff[xff.length - 1] : String(req.socket.remoteAddress || 'unknown');
  if (now >= globalBucket.resetAt) globalBucket = { count: 0, resetAt: now + WINDOW_MS };
  globalBucket.count++;
  const ipBucket = hit(buckets, ip, now);
  if (buckets.size > 5000) {
    for (const [k, b] of buckets) if (now >= b.resetAt) buckets.delete(k);
  }
  if (globalBucket.count > LIMIT_GLOBAL || ipBucket.count > LIMIT_IP) {
    const retry = Math.max(1, Math.ceil(((ipBucket.count > LIMIT_IP ? ipBucket.resetAt : globalBucket.resetAt) - now) / 1000));
    res.writeHead(429, {
      'content-type': 'application/json; charset=utf-8',
      'retry-after': String(retry),
      'cache-control': 'no-store'
    });
    res.end(JSON.stringify({ error: 'rate_limited', message: '请求太频繁，请稍后再试', retry_after_seconds: retry }));
    return;
  }

  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (HOP_BY_HOP.has(k.toLowerCase())) continue;
    headers[k] = v;
  }
  headers.host = 'duck.ai';
  headers['accept-encoding'] = 'identity';
  headers['origin'] = UPSTREAM;
  if (headers.referer) headers.referer = headers.referer.replace(new RegExp('https?://' + ownHost.replace(/[.]/g, '\\.'), 'i'), UPSTREAM);

  const upstreamReq = https.request(UPSTREAM + req.url, { method: req.method, headers, timeout: 60000 }, (up) => {
    const status = up.statusCode || 502;
    const outHeaders = {};
    for (const [k, v] of Object.entries(up.headers)) {
      const lk = k.toLowerCase();
      if (HOP_BY_HOP.has(lk)) continue;
      if (['content-security-policy', 'content-security-policy-report-only', 'x-frame-options', 'clear-site-data', 'public-key-pins', 'strict-transport-security', 'nel', 'report-to', 'alt-svc'].includes(lk)) continue;
      if (lk === 'location') {
        outHeaders[k] = String(v).replace(/^https?:\/\/(?:www\.)?(?:duck\.ai|duckduckgo\.com)/i, 'https://' + ownHost);
        continue;
      }
      if (lk === 'set-cookie') {
        const cookies = Array.isArray(v) ? v : [v];
        outHeaders[k] = cookies.map(c => c.replace(/;\s*domain=[^;]+/i, '').replace(/;\s*secure/gi, '; Secure'));
        continue;
      }
      outHeaders[k] = v;
    }

    const type = String(up.headers['content-type'] || '');
    const enc = String(up.headers['content-encoding'] || '').toLowerCase();
    const isText = REWRITE_TYPES.test(type) || /\b(html|javascript|css)\b/i.test(type);

    if (!isText || enc) {
      res.writeHead(status, outHeaders);
      up.pipe(res);
      return;
    }

    const chunks = [];
    up.on('data', c => chunks.push(c));
    up.on('end', () => {
      let body = Buffer.concat(chunks);
      let text = body.toString('utf8');
      if (/text\/html/i.test(type) || /javascript|css/i.test(type) || /svg/i.test(type)) {
        text = rewriteText(text, ownHost);
      }
      body = Buffer.from(text, 'utf8');
      delete outHeaders['content-length'];
      outHeaders['content-length'] = body.length;
      res.writeHead(status, outHeaders);
      res.end(req.method === 'HEAD' ? undefined : body);
    });
  });

  upstreamReq.on('timeout', () => { upstreamReq.destroy(new Error('upstream timeout')); });
  upstreamReq.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'upstream_error', message: String(err && err.message || err) }));
    } else res.end();
  });

  req.pipe(upstreamReq);
});

server.listen(PORT, () => console.log('duck-ai proxy listening on ' + PORT));
