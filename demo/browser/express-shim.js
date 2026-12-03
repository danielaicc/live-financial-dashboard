// A tiny stand-in for Express so the real routes in src/app.js can run inside
// the browser for the live demo. It supports only what src/app.js uses.

function compile(pattern) {
  const names = [];
  const source = pattern
    .split('/')
    .map((part) => {
      if (part.startsWith(':')) {
        names.push(part.slice(1));
        return '([^/]+)';
      }
      return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return { regex: new RegExp(`^${source}$`), names };
}

export default function express() {
  const routes = [];
  const errorHandlers = [];
  const add = (method) => (pattern, handler) => routes.push({ method, handler, ...compile(pattern) });

  const app = {
    locals: {},
    disable() {},
    set() {},
    get: add('GET'),
    post: add('POST'),
    // Request checks (host, sign-in, body parsing) are skipped in the demo;
    // only the error handler (four arguments) is kept.
    use(...handlers) {
      for (const h of handlers) if (typeof h === 'function' && h.length === 4) errorHandlers.push(h);
    },

    /** Runs one request and resolves with { status, headers, body }. */
    handle({ method, path, query = {}, body }) {
      return new Promise((resolve) => {
        const out = { status: 200, headers: {} };
        let done = false;
        const finish = (payload) => {
          if (done) return;
          done = true;
          resolve({ ...out, body: payload });
        };
        const res = {
          status(code) {
            out.status = code;
            return res;
          },
          setHeader(name, value) {
            out.headers[name] = String(value);
            return res;
          },
          set(name, value) {
            return res.setHeader(name, value);
          },
          type(value) {
            return res.setHeader('Content-Type', value);
          },
          json(value) {
            out.headers['Content-Type'] = 'application/json; charset=utf-8';
            finish(JSON.stringify(value));
          },
          send(value) {
            finish(value == null ? '' : String(value));
          },
        };
        const req = { method, path, query, body, params: {}, headers: {}, is: () => true };
        const fail = (err) => {
          const handler = errorHandlers[0];
          if (!handler) return res.status(500).json({ error: 'Something went wrong.' });
          handler(err, req, res, () => {});
        };

        const route = routes.find((r) => r.method === method && r.regex.test(path));
        if (!route) return res.status(404).json({ error: 'Not found.' });
        const match = route.regex.exec(path);
        route.names.forEach((name, i) => {
          req.params[name] = decodeURIComponent(match[i + 1]);
        });
        try {
          const result = route.handler(req, res, (err) => err && fail(err));
          if (result && typeof result.catch === 'function') result.catch(fail);
        } catch (err) {
          fail(err);
        }
      });
    },
  };
  return app;
}

express.json = () => (req, res, next) => next();
express.static = () => null;
