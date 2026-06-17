const express = require('express');
const cors = require('cors');
const fetch = require('node-fetch');
const FormData = require('form-data');
const multer = require('multer');

const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });
const PORT = process.env.PORT || 3001;

// ── CORS ────────────────────────────────────────────────────
// Allow your Netlify site + localhost for dev
const ALLOWED_ORIGINS = [
  'https://adobe-sign-api-ref.netlify.app',
  'http://localhost:5173',
  'http://localhost:3000',
  'http://127.0.0.1:5500',
];

app.use(cors({
  origin: function (origin, callback) {
    // Allow requests with no origin (curl, Postman) or allowed origins
    if (!origin || ALLOWED_ORIGINS.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error('CORS: origin not allowed — ' + origin));
    }
  },
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'x-api-user', 'x-on-behalf-of-user'],
}));

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// ── Health check ────────────────────────────────────────────
app.get('/', (req, res) => {
  res.json({ status: 'ok', service: 'Adobe Sign API Proxy', version: '1.0.0' });
});

// ── Utility: build Adobe base URL ──────────────────────────
function adobeBase(shard) {
  const validShards = ['na1','na2','na3','na4','na5','eu1','eu2','ap1','jp1','in1'];
  const s = (shard || 'na1').toLowerCase();
  if (!validShards.includes(s)) throw new Error('Invalid shard: ' + s);
  return `https://api.${s}.echosign.com`;
}

// ── Utility: forward headers (auth + optional x-api-user) ──
function buildHeaders(req, extra) {
  const h = { 'Authorization': req.headers['authorization'] || '' };
  if (req.headers['x-api-user'])       h['x-api-user'] = req.headers['x-api-user'];
  if (req.headers['x-on-behalf-of-user']) h['x-on-behalf-of-user'] = req.headers['x-on-behalf-of-user'];
  return Object.assign(h, extra || {});
}

// ── Utility: safe JSON response from Adobe ─────────────────
async function forwardResponse(adobeRes, res) {
  const status = adobeRes.status;
  const ct = adobeRes.headers.get('content-type') || '';

  if (ct.includes('application/json')) {
    const json = await adobeRes.json();
    return res.status(status).json(json);
  }

  if (ct.includes('application/pdf') || ct.includes('octet-stream')) {
    const buf = await adobeRes.buffer();
    res.status(status)
       .set('Content-Type', ct)
       .set('Content-Disposition', adobeRes.headers.get('content-disposition') || 'attachment; filename="document.pdf"')
       .send(buf);
    return;
  }

  if (ct.includes('text/csv')) {
    const text = await adobeRes.text();
    return res.status(status).set('Content-Type', 'text/csv').send(text);
  }

  // Fallback — return text
  const text = await adobeRes.text();
  res.status(status).send(text);
}

// ══════════════════════════════════════════════════════════
//  OAUTH ENDPOINTS  (no /api/rest/v6 prefix)
// ══════════════════════════════════════════════════════════

// POST /proxy/oauth/token  — exchange auth code
app.post('/proxy/oauth/token', async (req, res) => {
  try {
    const shard = req.query.shard || 'na1';
    const base  = adobeBase(shard);
    const params = new URLSearchParams(req.body);
    const adobeRes = await fetch(`${base}/oauth/v2/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });
    await forwardResponse(adobeRes, res);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /proxy/oauth/refresh — refresh token
app.post('/proxy/oauth/refresh', async (req, res) => {
  try {
    const shard = req.query.shard || 'na1';
    const base  = adobeBase(shard);
    const params = new URLSearchParams(req.body);
    const adobeRes = await fetch(`${base}/oauth/v2/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });
    await forwardResponse(adobeRes, res);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /proxy/oauth/revoke — revoke token
app.post('/proxy/oauth/revoke', async (req, res) => {
  try {
    const shard = req.query.shard || 'na1';
    const base  = adobeBase(shard);
    const params = new URLSearchParams(req.body);
    const adobeRes = await fetch(`${base}/oauth/v2/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });
    await forwardResponse(adobeRes, res);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ══════════════════════════════════════════════════════════
//  REST API PROXY  — catches all /proxy/api/rest/v6/* calls
// ══════════════════════════════════════════════════════════

// POST /proxy/api/rest/v6/transientDocuments  — multipart file upload
app.post('/proxy/api/rest/v6/transientDocuments', upload.single('File'), async (req, res) => {
  try {
    const shard = req.query.shard || 'na1';
    const base  = adobeBase(shard);

    if (!req.file) return res.status(400).json({ error: 'No file uploaded. Use field name "File".' });

    const fd = new FormData();
    fd.append('File', req.file.buffer, {
      filename: req.file.originalname || 'upload.pdf',
      contentType: req.file.mimetype || 'application/octet-stream',
    });

    const adobeRes = await fetch(`${base}/api/rest/v6/transientDocuments`, {
      method: 'POST',
      headers: Object.assign(buildHeaders(req), fd.getHeaders()),
      body: fd,
    });
    await forwardResponse(adobeRes, res);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Generic GET proxy
app.get('/proxy/api/rest/v6/*', async (req, res) => {
  try {
    const shard   = req.query.shard || 'na1';
    const base    = adobeBase(shard);
    // Strip shard param before forwarding
    const url     = new URL(base + req.path.replace('/proxy', ''));
    const forward = new URLSearchParams(req.query);
    forward.delete('shard');
    forward.forEach((v, k) => url.searchParams.set(k, v));

    const adobeRes = await fetch(url.toString(), {
      method: 'GET',
      headers: buildHeaders(req),
    });
    await forwardResponse(adobeRes, res);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Generic POST proxy
app.post('/proxy/api/rest/v6/*', express.json(), async (req, res) => {
  try {
    const shard = req.query.shard || 'na1';
    const base  = adobeBase(shard);
    const url   = new URL(base + req.path.replace('/proxy', ''));

    const adobeRes = await fetch(url.toString(), {
      method: 'POST',
      headers: buildHeaders(req, { 'Content-Type': 'application/json' }),
      body: JSON.stringify(req.body),
    });
    await forwardResponse(adobeRes, res);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Generic PUT proxy
app.put('/proxy/api/rest/v6/*', express.json(), async (req, res) => {
  try {
    const shard = req.query.shard || 'na1';
    const base  = adobeBase(shard);
    const url   = new URL(base + req.path.replace('/proxy', ''));

    const adobeRes = await fetch(url.toString(), {
      method: 'PUT',
      headers: buildHeaders(req, { 'Content-Type': 'application/json' }),
      body: JSON.stringify(req.body),
    });
    await forwardResponse(adobeRes, res);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Generic DELETE proxy
app.delete('/proxy/api/rest/v6/*', async (req, res) => {
  try {
    const shard = req.query.shard || 'na1';
    const base  = adobeBase(shard);
    const url   = new URL(base + req.path.replace('/proxy', ''));

    const adobeRes = await fetch(url.toString(), {
      method: 'DELETE',
      headers: buildHeaders(req),
    });
    await forwardResponse(adobeRes, res);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Start ───────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`Adobe Sign proxy running on port ${PORT}`);
});
