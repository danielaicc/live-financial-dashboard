/**
 * Sample data for the Node app. Each visit fills a fresh in-memory database;
 * the real database file is never opened here, and nothing is written to disk
 * or to settings.json. See `sampleData` in src/app.js for how requests arrive.
 */
import { openDatabase } from '../db/index.js';
import { createSampleApp } from './app.js';

export function createLocalSampleData() {
  let app = null;
  let db = null;

  function start() {
    const nextDb = openDatabase(':memory:');
    let nextApp;
    try {
      // The real app has already checked the host name and the sign-in.
      nextApp = createSampleApp({ db: nextDb, allowedHosts: ['*'] });
    } catch (err) {
      nextDb.close();
      throw err;
    }
    // An older visit may still be answering a request, so its database is
    // left for the garbage collector instead of being closed under it.
    db = nextDb;
    app = nextApp;
  }

  return {
    start,
    handle(req, res) {
      // After a restart, a tab still looking at sample data gets a fresh set.
      if (!app) start();
      app(req, res);
    },
    close() {
      db?.close();
      db = null;
      app = null;
    },
  };
}
