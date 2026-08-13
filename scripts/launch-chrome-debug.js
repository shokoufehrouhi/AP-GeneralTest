// Launches a SEPARATE, dedicated Chrome instance — its own profile, not your
// personal one — with remote debugging enabled, so Playwright can *connect
// to and drive a real, normally-launched Chrome process* instead of
// launching its own. This matters because a browser Playwright launches
// itself always gets Chrome's `--enable-automation` switch (unless
// explicitly suppressed) plus other automation tells, which is what lets
// m.asanpardakht.com's WAF fingerprint it as a bot even with real Chrome
// (`channel: 'chrome'`) and stealth patches — a plain `--remote-debugging-
// port` process has none of that, so it looks like the real Chrome browsing
// the user confirmed the WAF doesn't block.
//
// Uses its own profile directory (not your default Chrome profile), so:
//   - you don't need to close your normal browsing Chrome
//   - test automation never touches your personal cookies/history
//   - `npm run login` still handles authenticating *this* dedicated profile
//
// Usage: run this in its own terminal and leave it open, then in another
// terminal: `npm run login` (first time) or `npm test`.
const { spawn } = require('child_process');
const path = require('path');

const PROFILE_DIR = path.join(__dirname, '..', 'auth', 'chrome-debug-profile');
const DEBUG_PORT = 9222;
const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

console.log(`Launching a dedicated debug Chrome on port ${DEBUG_PORT}...`);
console.log(`Profile dir: ${PROFILE_DIR} (separate from your personal Chrome)`);
console.log('Leave this running. In another terminal: npm run login  (or npm test)\n');

const child = spawn(
  CHROME_PATH,
  [
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${PROFILE_DIR}`,
    '--no-first-run',
    '--no-default-browser-check',
  ],
  { stdio: 'inherit' }
);

child.on('error', (err) => {
  console.error(`Couldn't launch Chrome at ${CHROME_PATH}:`, err.message);
  process.exit(1);
});
child.on('exit', (code) => process.exit(code ?? 0));
