// Local stand-in for Netlify: serves web/public and runs the function on /api/*.
import express from 'express';
import handler from './functions/demo.js';

process.env.API_URL ??= 'http://localhost:3000';
process.env.API_KEY ??= 'local-dev-api-key-change-me';
const port = Number(process.env.WEB_PORT ?? 8888);

const app = express();
app.use('/api', express.text({ type: '*/*' }), async (req, res) => {
  const response = await handler(
    new Request(`http://localhost:${port}${req.originalUrl}`, {
      method: req.method,
      body: req.method === 'POST' ? String(req.body || '') : undefined,
    }),
  );
  res.status(response.status).type('json').send(await response.text());
});
app.use(express.static(new URL('./public', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')));
app.listen(port, '127.0.0.1', () => console.log(`Demo page on http://localhost:${port}`));
