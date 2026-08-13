const { defineConfig, devices } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const { MENU_OPEN_TIMEOUT_MS, IFRAME_WAF_MAX_ATTEMPTS } = require('./tests/fixtures');

// Relevant to the "Mobile Safari (iOS)" (WebKit) project only, captured by
// `npm run login:safari` (scripts/save-auth-safari.js) — NOT by
// `npm run login`. WebKit is launched fresh per test, so it needs a
// captured session the way login gates normally require; "Mobile Chrome
// (Android)" is different — it shares one persistent context in an
// already-running Chrome (see tests/fixtures.js's `context` fixture), so a
// login done once via `npm run login` just lives on as real cookies in
// that Chrome's own profile and never touches this file. The two logins
// are NOT interchangeable — confirmed 2026-08-14 that this account's
// session is device/browser-bound server-side (an "os" claim baked into
// the access_token JWT at login time), so copying Chrome's session cookies
// here gets WebKit its real login/register screen instead of the app, not
// a working session; see save-auth-safari.js's header for the full story.
// Falls back to a logged-out session if it hasn't been captured yet, so a
// missing file doesn't hard-fail every WebKit run.
const AUTH_FILE = path.join(__dirname, 'auth', 'storageState.json');
const storageState = fs.existsSync(AUTH_FILE) ? AUTH_FILE : undefined;

// Confirmed 2026-08-12: the target site's network/WAF can be slow enough
// that a single action (a click, a goto, an expect) needs up to a minute on
// its own — this isn't the whole-test budget, it's per action, so every
// action gets its own full 60s rather than fighting the others for a shared
// pool. See below for why the whole-test `timeout` has to be much bigger
// than any single action's to still fit multiple slow actions in one test.
const ACTION_TIMEOUT_MS = 60000;

module.exports = defineConfig({
  testDir: './tests',
  // A test can chain several actions that each independently use up to
  // ACTION_TIMEOUT_MS, plus menu-opening clicks (see MENU_OPEN_TIMEOUT_MS
  // in tests/fixtures.js, tuned independently of ACTION_TIMEOUT_MS even
  // when they currently match) — e.g. TC-001: goto -> click "نیکوکاری"
  // (menu, up to IFRAME_WAF_MAX_ATTEMPTS times if the iframe hits its own
  // WAF block — see openCharityList() in charity.spec.js) -> click
  // "خیریه‌ها" (menu) -> two expects. The whole-test ceiling has to
  // comfortably exceed the sum of the longest test's steps, not just one
  // action's worth.
  timeout: (IFRAME_WAF_MAX_ATTEMPTS + 1) * MENU_OPEN_TIMEOUT_MS + 3 * ACTION_TIMEOUT_MS,
  // Confirmed 2026-08-13: fullyParallel + multiple workers meant several
  // tests could hit the WAF-protected site at the same instant, spiking
  // requests/sec from this one IP — a very plausible extra trigger for the
  // rate-limiting on top of (now-fixed) mechanical retry timing. Force
  // fully serial execution: one test at a time, in file order, no overlap.
  fullyParallel: false,
  workers: 1,
  // Bumped from the Playwright default of 0: the WAF block is intermittent,
  // so a whole-test retry is a second line of defense behind gotoWithWafRetry.
  retries: 3,
  reporter: [
    ['html', { open: 'never' }],
    ['list'],
    // Feeds the standalone reporting dashboard (npm run dashboard) —
    // separate from Playwright's own UI Mode (npm run test:ui, for
    // running/debugging tests) and from the built-in html reporter above
    // (per-run only, no pass/fail statistics view). Writes
    // reports/results.json on every run — see tests/reporters/dashboard-reporter.js.
    ['./tests/reporters/dashboard-reporter.js'],
  ],
  expect: {
    // Default timeout for `expect(locator).toBeVisible()` etc. — same
    // reasoning as actionTimeout/navigationTimeout below, expect() isn't
    // covered by those.
    timeout: ACTION_TIMEOUT_MS,
  },
  use: {
    baseURL: 'https://m.asanpardakht.com/v2/new',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
    storageState,
    // Default timeout for actions (click, fill, ...) and navigations
    // (goto, waitForNavigation, ...) respectively — otherwise they share
    // whatever's left of the whole-test `timeout`, so one slow action can
    // starve every action after it in the same test.
    actionTimeout: ACTION_TIMEOUT_MS,
    navigationTimeout: ACTION_TIMEOUT_MS,
  },
  // Mobile-only: no desktop projects on purpose — the app is mobile web (PWA) only.
  projects: [
    {
      name: 'Mobile Chrome (Android)',
      // No channel/launchOptions here (deliberately) — confirmed
      // 2026-08-13 that even real Chrome (channel: 'chrome') launched BY
      // Playwright still gets WAF-fingerprinted as automation. This
      // project's browser is provided by tests/fixtures.js's `context`
      // fixture instead, which connects over CDP to a real Chrome the user
      // started normally (`npm run chrome:debug`) rather than launching
      // one — see that fixture and [[ap-generaltest-waf-flakiness]] in
      // project memory. Device emulation (viewport/UA/etc.) still applies
      // normally: it flows through the `contextOptions` fixture, same as
      // any other project.
      use: {
        ...devices['Pixel 7'],
      },
    },
    {
      name: 'Mobile Safari (iOS)',
      use: { ...devices['iPhone 14'] },
    },
  ],
});
