// `npm run demo`: the web dashboard filled with made-up data (the same data
// as the GitHub Pages demo, from src/sample/seed.js), for trying the design or
// taking screenshots. It never contacts Plaid or touches your real database:
// everything lives in memory and disappears when you stop it.
//
//   npm run demo            -> http://localhost:3300
//   DEMO_PORT=4000 npm run demo

import { openDatabase } from '../db/index.js';
import { createSampleApp } from '../sample/app.js';

const port = Number(process.env.DEMO_PORT || 3300);

createSampleApp({
  db: openDatabase(':memory:'),
  linkMessage: 'Linking a real bank is turned off in demo mode. Run the real app to add banks.',
}).listen(port, '127.0.0.1', () => {
  console.log(`Demo dashboard (made-up data, nothing saved): http://localhost:${port}`);
});
