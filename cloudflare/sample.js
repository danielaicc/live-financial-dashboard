// Sample data on Cloudflare: a second Durable Object with its own storage, so
// made-up data and real data never share a database. Only the main object can
// reach it, after its own sign-in check; worker.js refuses /__internal/ paths
// from outside.
import { createSampleApp } from '../src/sample/app.js';
import { applyDoMigrations, createDoDatabase } from './sqlite-do-adapter.js';
import MIGRATIONS from 'cf:migrations';

export const SAMPLE_OBJECT_NAME = 'sample-data';
const ORIGIN = 'https://localhost';
const START_PATH = '/__internal/sample/start';
const FORWARDED_HEADERS = ['content-type', 'accept'];

/** Runs inside the sample object. Never create this on the main object: starting wipes its storage. */
export function createSampleController(ctx, { migrations = MIGRATIONS } = {}) {
  let app = null;

  async function start() {
    app = null;
    await ctx.storage.deleteAll();
    const db = createDoDatabase(ctx.storage);
    applyDoMigrations(db, migrations);
    app = createSampleApp({ db, allowedHosts: ['*'] });
  }

  return {
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === START_PATH) {
        await ctx.blockConcurrencyWhile(start);
        return Response.json({ ok: true });
      }
      if (!app) {
        await ctx.blockConcurrencyWhile(async () => {
          if (!app) await start();
        });
      }
      return app.handle(request);
    },
  };
}

/** Runs inside the main object: the `sampleData` option of createApp. Null without the binding. */
export function createSampleDataClient(namespace) {
  if (!namespace) return null;
  const stub = () => namespace.get(namespace.idFromName(SAMPLE_OBJECT_NAME));
  return {
    async start() {
      const res = await stub().fetch(new Request(`${ORIGIN}${START_PATH}`, { method: 'POST' }));
      if (!res.ok) throw new Error(`Sample data did not start (${res.status}).`);
    },
    async handle(req, res) {
      // Cookies and other credentials stay behind.
      const headers = new Headers();
      for (const name of FORWARDED_HEADERS) if (req.headers[name]) headers.set(name, req.headers[name]);
      const init = { method: req.method, headers };
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        // Small bodies are already parsed; bank files are still unread.
        if (req.body !== undefined) init.body = JSON.stringify(req.body);
        else if (req.rawRequest.body) Object.assign(init, { body: req.rawRequest.body, duplex: 'half' });
      }
      const answer = await stub().fetch(new Request(`${ORIGIN}${req.url}`, init));
      res.status(answer.status);
      answer.headers.forEach((value, name) => res.setHeader(name, value));
      res.send(await answer.text());
    },
  };
}
