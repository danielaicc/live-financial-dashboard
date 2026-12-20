// Express 5-compatible Request -> Response adapter for Cloudflare Workers.
// Supports the middleware, routing, cookie, redirect, JSON/urlencoded parsing,
// and 4-arg error handler surface used by `src/app.js` and its route groups.

const MIME_MAP = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  text: 'text/plain; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  json: 'application/json; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'application/javascript; charset=utf-8',
  mjs: 'application/javascript; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  svg: 'image/svg+xml',
  xml: 'application/xml; charset=utf-8',
  png: 'image/png',
  woff2: 'font/woff2',
};

const SIZE_UNITS = {
  b: 1,
  kb: 1024,
  mb: 1024 * 1024,
  gb: 1024 * 1024 * 1024,
};

function parseLimit(limit) {
  if (typeof limit === 'number' && Number.isFinite(limit)) return limit;
  if (typeof limit !== 'string') return 100 * 1024;
  const m = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$/i.exec(limit.trim());
  if (!m) return 100 * 1024;
  return Math.floor(Number(m[1]) * (SIZE_UNITS[(m[2] || 'b').toLowerCase()] ?? 1));
}

function compilePattern(pattern, { prefix = false } = {}) {
  if (pattern instanceof RegExp) {
    return { regex: pattern, names: [] };
  }
  const clean = String(pattern || '/');
  if (clean === '/' && prefix) {
    return { regex: /^\/(.*)?$/, names: [], prefixLen: 0 };
  }
  const trimmed = clean.length > 1 ? clean.replace(/\/+$/, '') : clean;
  const names = [];
  const source = trimmed
    .split('/')
    .map((part) => {
      if (part === '*') return '(.*)';
      if (part.startsWith(':')) {
        names.push(part.slice(1));
        return '([^/]+)';
      }
      return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  const suffix = prefix ? '(?:/|$)' : '/?$';
  return { regex: new RegExp(`^${source}${suffix}`), names, mountPath: trimmed };
}

function parseQuery(searchParams) {
  const query = {};
  for (const [k, v] of searchParams.entries()) {
    if (Object.prototype.hasOwnProperty.call(query, k)) {
      if (Array.isArray(query[k])) query[k].push(v);
      else query[k] = [query[k], v];
    } else {
      query[k] = v;
    }
  }
  return query;
}

function formatCookie(name, value, options = {}) {
  let out = `${name}=${encodeURIComponent(String(value ?? ''))}`;
  if (options.maxAge !== undefined) {
    out += `; Max-Age=${Math.floor(Number(options.maxAge) / 1000)}`;
  }
  if (options.expires instanceof Date) {
    out += `; Expires=${options.expires.toUTCString()}`;
  }
  out += `; Path=${options.path || '/'}`;
  if (options.domain) out += `; Domain=${options.domain}`;
  if (options.httpOnly) out += '; HttpOnly';
  if (options.secure) out += '; Secure';
  if (options.sameSite) {
    const s = options.sameSite === true ? 'Strict' : String(options.sameSite);
    out += `; SameSite=${s.charAt(0).toUpperCase()}${s.slice(1).toLowerCase()}`;
  }
  return out;
}

function contentTypeMatches(headerValue, check) {
  if (!headerValue) return false;
  const media = String(headerValue).split(';', 1)[0].trim().toLowerCase();
  const target = String(check || '').trim().toLowerCase();
  if (!target) return false;
  if (target === media) return true;
  if (target === 'json' && (media === 'application/json' || media.endsWith('+json'))) return true;
  if (target === 'urlencoded' && media === 'application/x-www-form-urlencoded') return true;
  if (target === 'text' && media.startsWith('text/')) return true;
  if (target === 'html' && media === 'text/html') return true;
  if (target.endsWith('/*')) return media.startsWith(target.slice(0, -1));
  if (media.endsWith(`+${target}`)) return true;
  return false;
}

async function readBodyWithLimit(rawRequest, maxBytes) {
  if (!rawRequest || !rawRequest.body) return new Uint8Array(0);
  const contentLength = rawRequest.headers.get('content-length');
  if (contentLength && Number.isFinite(Number(contentLength)) && Number(contentLength) > maxBytes) {
    const err = new Error('Request entity too large');
    err.type = 'entity.too.large';
    err.status = 413;
    throw err;
  }
  const reader = rawRequest.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // Ignore cancel errors.
        }
        const err = new Error('Request entity too large');
        err.type = 'entity.too.large';
        err.status = 413;
        throw err;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock?.();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function createRouter() {
  const stack = [];
  const settings = new Map();

  function addEntry(entry) {
    stack.push(entry);
  }

  function addRoute(method, pattern, handlers) {
    const compiled = compilePattern(pattern, { prefix: false });
    const fns = handlers.flat(Infinity).filter((h) => typeof h === 'function');
    addEntry({ kind: 'route', method, ...compiled, handlers: fns });
  }

  function dispatch(req, res, done) {
    let idx = 0;

    const next = (err) => {
      if (res.headersSent) return;
      if (idx >= stack.length) {
        return done(err);
      }
      const entry = stack[idx++];

      // Error handlers (4 args)
      if (err !== undefined && err !== null) {
        if (entry.kind !== 'mw' || !entry.isErrorHandler) {
          return next(err);
        }
        try {
          const out = entry.handler(err, req, res, next);
          if (out && typeof out.catch === 'function') out.catch(next);
        } catch (caught) {
          next(caught);
        }
        return;
      }

      // Skip error handlers when there is no error
      if (entry.kind === 'mw' && entry.isErrorHandler) {
        return next();
      }

      if (entry.kind === 'mw') {
        if (entry.mountPath !== null) {
          if (!entry.regex.test(req.path)) return next();
          const prevPath = req.path;
          const prevBase = req.baseUrl || '';
          const strip = entry.mountPath === '/' ? '' : entry.mountPath;
          const nextPath = prevPath.slice(strip.length) || '/';
          req.baseUrl = prevBase + strip;
          req.path = nextPath.startsWith('/') ? nextPath : `/${nextPath}`;
          const restore = (e) => {
            req.path = prevPath;
            req.baseUrl = prevBase;
            next(e);
          };
          try {
            const out = entry.handler(req, res, restore);
            if (out && typeof out.catch === 'function') out.catch(restore);
          } catch (caught) {
            restore(caught);
          }
          return;
        }
        try {
          const out = entry.handler(req, res, next);
          if (out && typeof out.catch === 'function') out.catch(next);
        } catch (caught) {
          next(caught);
        }
        return;
      }

      // Route entry
      if (entry.method !== 'ALL' && entry.method !== req.method && !(entry.method === 'GET' && req.method === 'HEAD')) {
        return next();
      }
      const match = entry.regex.exec(req.path);
      if (!match) return next();

      const prevParams = req.params;
      const nextParams = { ...prevParams };
      entry.names.forEach((name, i) => {
        try {
          nextParams[name] = decodeURIComponent(match[i + 1]);
        } catch {
          nextParams[name] = match[i + 1];
        }
      });
      req.params = nextParams;

      let hIdx = 0;
      const runHandler = (routeErr) => {
        if (res.headersSent) return;
        if (routeErr !== undefined && routeErr !== null) {
          req.params = prevParams;
          return next(routeErr);
        }
        if (hIdx >= entry.handlers.length) {
          req.params = prevParams;
          return next();
        }
        const h = entry.handlers[hIdx++];
        try {
          const out = h(req, res, runHandler);
          if (out && typeof out.catch === 'function') out.catch(runHandler);
        } catch (caught) {
          runHandler(caught);
        }
      };
      runHandler();
    };

    next();
  }

  function router(req, res, next) {
    dispatch(req, res, next);
  }

  router.locals = {};

  router.set = (key, val) => {
    settings.set(key, val);
    return router;
  };
  router.disable = (key) => {
    settings.set(key, false);
    return router;
  };
  router.enable = (key) => {
    settings.set(key, true);
    return router;
  };
  router.enabled = (key) => Boolean(settings.get(key));

  router.use = (...args) => {
    let mountPath = null;
    let handlers = args;
    if (typeof args[0] === 'string' || args[0] instanceof RegExp) {
      mountPath = args[0];
      handlers = args.slice(1);
    }
    const compiled = mountPath !== null ? compilePattern(mountPath, { prefix: true }) : null;
    for (const h of handlers.flat(Infinity)) {
      if (typeof h !== 'function') continue;
      const isErrorHandler = h.length === 4;
      addEntry({
        kind: 'mw',
        handler: h,
        isErrorHandler,
        mountPath: compiled ? compiled.mountPath ?? null : null,
        regex: compiled ? compiled.regex : null,
      });
    }
    return router;
  };

  for (const method of ['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'all']) {
    router[method] = (pattern, ...handlers) => {
      if (method === 'get' && handlers.length === 0 && typeof pattern === 'string') {
        return settings.get(pattern);
      }
      addRoute(method.toUpperCase(), pattern, handlers);
      return router;
    };
  }

  /**
   * Executes a Web Fetch `Request` through this Express app and resolves to a `Response`.
   */
  router.handle = (request) =>
    new Promise((resolve) => {
      const url = new URL(request.url);
      const headersObj = {};
      for (const [k, v] of request.headers.entries()) {
        headersObj[k.toLowerCase()] = v;
      }
      if (!headersObj.host && url.host) {
        headersObj.host = url.host;
      }
      if (headersObj['cf-connecting-ip']) {
        headersObj['x-forwarded-for'] = headersObj['cf-connecting-ip'];
      }
      const clientIp =
        headersObj['cf-connecting-ip'] ||
        (headersObj['x-forwarded-for'] ? headersObj['x-forwarded-for'].split(',')[0].trim() : '') ||
        '';
      const protoHeader = headersObj['x-forwarded-proto'];
      const protocol = protoHeader ? protoHeader.split(',')[0].trim().toLowerCase() : url.protocol.replace(/:$/, '');
      const isHttps = protocol === 'https';

      const req = {
        method: request.method.toUpperCase(),
        url: `${url.pathname}${url.search}`,
        originalUrl: `${url.pathname}${url.search}`,
        baseUrl: '',
        path: url.pathname,
        query: parseQuery(url.searchParams),
        params: {},
        body: undefined,
        headers: headersObj,
        ip: clientIp,
        ips: clientIp ? [clientIp] : [],
        protocol,
        secure: isHttps,
        hostname: url.hostname,
        socket: {
          localPort: isHttps ? 443 : 80,
          encrypted: isHttps,
          remoteAddress: clientIp,
        },
        rawRequest: request,
        _bodyParsed: false,
        get(name) {
          return headersObj[String(name || '').toLowerCase()];
        },
        header(name) {
          return headersObj[String(name || '').toLowerCase()];
        },
        is(...types) {
          const list = types.flat();
          for (const t of list) {
            if (contentTypeMatches(headersObj['content-type'], t)) return t;
          }
          return false;
        },
      };

      const resHeaders = new Headers();
      const listeners = new Map();
      let settled = false;
      let statusCode = 200;

      const emit = (event) => {
        const list = listeners.get(event);
        if (!list) return;
        for (const fn of [...list]) {
          try {
            fn();
          } catch {
            // Ignore listener errors.
          }
        }
      };

      const finalize = (body) => {
        if (settled) return;
        settled = true;
        res.headersSent = true;
        const noBodyStatus = statusCode === 204 || statusCode === 304 || req.method === 'HEAD';
        emit('finish');
        emit('close');
        resolve(new Response(noBodyStatus ? null : body, { status: statusCode, headers: resHeaders }));
      };

      const res = {
        headersSent: false,
        get statusCode() {
          return statusCode;
        },
        set statusCode(code) {
          statusCode = Number(code);
        },
        status(code) {
          statusCode = Number(code);
          return res;
        },
        setHeader(name, value) {
          if (Array.isArray(value)) {
            resHeaders.delete(name);
            for (const v of value) resHeaders.append(name, String(v));
          } else if (value !== undefined) {
            resHeaders.set(name, String(value));
          }
          return res;
        },
        set(nameOrObj, value) {
          if (nameOrObj && typeof nameOrObj === 'object') {
            for (const [k, v] of Object.entries(nameOrObj)) res.setHeader(k, v);
          } else {
            res.setHeader(nameOrObj, value);
          }
          return res;
        },
        header(nameOrObj, value) {
          return res.set(nameOrObj, value);
        },
        append(name, value) {
          if (Array.isArray(value)) {
            for (const v of value) resHeaders.append(name, String(v));
          } else if (value !== undefined) {
            resHeaders.append(name, String(value));
          }
          return res;
        },
        getHeader(name) {
          return resHeaders.get(name) ?? undefined;
        },
        get(name) {
          return resHeaders.get(name) ?? undefined;
        },
        removeHeader(name) {
          resHeaders.delete(name);
          return res;
        },
        cookie(name, value, options = {}) {
          resHeaders.append('Set-Cookie', formatCookie(name, value, options));
          return res;
        },
        clearCookie(name, options = {}) {
          resHeaders.append(
            'Set-Cookie',
            formatCookie(name, '', { ...options, maxAge: 0, expires: new Date(0) })
          );
          return res;
        },
        type(val) {
          const key = String(val || '').toLowerCase();
          return res.setHeader('Content-Type', MIME_MAP[key] || val);
        },
        redirect(statusOrUrl, maybeUrl) {
          if (typeof maybeUrl === 'string') {
            statusCode = Number(statusOrUrl);
            resHeaders.set('Location', maybeUrl);
          } else {
            statusCode = 302;
            resHeaders.set('Location', String(statusOrUrl));
          }
          finalize('');
          return res;
        },
        json(value) {
          if (!resHeaders.has('Content-Type')) {
            resHeaders.set('Content-Type', 'application/json; charset=utf-8');
          }
          finalize(JSON.stringify(value));
          return res;
        },
        send(value) {
          if (value === undefined || value === null) {
            return finalize('');
          }
          if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
            return finalize(value);
          }
          if (typeof value === 'object') {
            return res.json(value);
          }
          if (!resHeaders.has('Content-Type')) {
            resHeaders.set('Content-Type', 'text/html; charset=utf-8');
          }
          finalize(String(value));
          return res;
        },
        end(chunk) {
          finalize(chunk === undefined || chunk === null ? null : chunk);
          return res;
        },
        on(event, fn) {
          if (typeof fn !== 'function') return res;
          const list = listeners.get(event) ?? [];
          list.push(fn);
          listeners.set(event, list);
          return res;
        },
        once(event, fn) {
          if (typeof fn !== 'function') return res;
          const wrapper = () => {
            res.off(event, wrapper);
            fn();
          };
          return res.on(event, wrapper);
        },
        off(event, fn) {
          const list = listeners.get(event);
          if (!list) return res;
          listeners.set(event, list.filter((x) => x !== fn));
          return res;
        },
      };

      dispatch(req, res, (err) => {
        if (settled) return;
        if (err) {
          res.status(err.status || 500).json({ error: err.message || 'Internal Server Error' });
        } else {
          res.status(404).json({ error: 'Not found.' });
        }
      });
    });

  return router;
}

export default function express() {
  return createRouter();
}

express.Router = () => createRouter();

express.json = ({ limit = '100kb' } = {}) => {
  const maxBytes = parseLimit(limit);
  return async (req, res, next) => {
    if (req._bodyParsed || req.method === 'GET' || req.method === 'HEAD') return next();
    if (!req.is('application/json')) return next();
    try {
      const bytes = await readBodyWithLimit(req.rawRequest, maxBytes);
      req._bodyParsed = true;
      if (bytes.byteLength === 0) {
        req.body = {};
        return next();
      }
      const text = new TextDecoder().decode(bytes);
      if (!text.trim()) {
        req.body = {};
        return next();
      }
      try {
        req.body = JSON.parse(text);
      } catch {
        const err = new SyntaxError('Invalid JSON');
        err.type = 'entity.parse.failed';
        err.status = 400;
        err.body = true;
        return next(err);
      }
      return next();
    } catch (err) {
      return next(err);
    }
  };
};

express.urlencoded = ({ limit = '100kb' } = {}) => {
  const maxBytes = parseLimit(limit);
  return async (req, res, next) => {
    if (req._bodyParsed || req.method === 'GET' || req.method === 'HEAD') return next();
    if (!req.is('application/x-www-form-urlencoded')) return next();
    try {
      const bytes = await readBodyWithLimit(req.rawRequest, maxBytes);
      req._bodyParsed = true;
      const text = new TextDecoder().decode(bytes);
      const out = {};
      for (const [k, v] of new URLSearchParams(text).entries()) {
        out[k] = v;
      }
      req.body = out;
      return next();
    } catch (err) {
      return next(err);
    }
  };
};

// Static assets on Cloudflare Workers are served via `env.ASSETS` after auth
// checks in `cloudflare/worker.js`, so `express.static()` simply passes through.
express.static = () => (req, res, next) => next();
