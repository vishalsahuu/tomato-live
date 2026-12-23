import { Router } from 'express';
import { openApiDocument } from './openapi';

// Pinned version. The assets come from a CDN, so the browser viewing /docs needs internet access.
const ASSETS = 'https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.17.14';

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tomato Live API</title>
<link rel="stylesheet" href="${ASSETS}/swagger-ui.css">
</head>
<body>
<div id="swagger-ui"><p>Loading. If nothing appears, read <a href="/docs/openapi.json">/docs/openapi.json</a>.</p></div>
<script src="${ASSETS}/swagger-ui-bundle.js"></script>
<script src="/docs/init.js"></script>
</body>
</html>`;

const INIT = `window.ui = SwaggerUIBundle({ url: '/docs/openapi.json', dom_id: '#swagger-ui', validatorUrl: null });`;

// Replaces helmet's policy for this page only. Swagger UI needs inline styles and data: images.
const CSP = [
  "default-src 'self'",
  `script-src 'self' ${ASSETS}/`,
  `style-src 'self' 'unsafe-inline' ${ASSETS}/`,
  "img-src 'self' data:",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

export function docsRouter(): Router {
  const router = Router();
  router.get('/', (_req, res) => {
    res.set('Content-Security-Policy', CSP).type('html').send(PAGE);
  });
  router.get('/init.js', (_req, res) => {
    res.type('application/javascript').send(INIT);
  });
  router.get('/openapi.json', (_req, res) => {
    res.json(openApiDocument);
  });
  return router;
}
