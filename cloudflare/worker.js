// Cloudflare Worker entrypoint exported for `wrangler.jsonc`.
import { DurableObject } from 'cloudflare:workers';
import { createDashboardController } from './do-core.js';
import { SAMPLE_OBJECT_NAME, createSampleController } from './sample.js';

export class FinanceDashboardDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // One class, two objects: the dashboard, and made-up sample data in storage of its own.
    const isSample = ctx.id.equals(env.DASHBOARD_DO.idFromName(SAMPLE_OBJECT_NAME));
    this.controller = isSample ? createSampleController(ctx) : createDashboardController(ctx, env);
  }

  async fetch(request) {
    return this.controller.fetch(request);
  }

  async alarm() {
    return this.controller.alarm();
  }

  async runScheduledSync() {
    return this.controller.runScheduledSync();
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/__internal/')) {
      return new Response('Not found.', { status: 404 });
    }
    const id = env.DASHBOARD_DO.idFromName('default');
    const stub = env.DASHBOARD_DO.get(id);
    return stub.fetch(request);
  },

  async scheduled(_controller, env, ctx) {
    const id = env.DASHBOARD_DO.idFromName('default');
    const stub = env.DASHBOARD_DO.get(id);
    ctx.waitUntil(stub.runScheduledSync());
  },
};
