// One-time (re-run whenever the session expires) manual login capture —
// for the "Mobile Chrome (Android)" project ONLY. See save-auth-safari.js
// for "Mobile Safari (iOS)" (WebKit) — it needs its own separate login, NOT
// a copy of this one; see that file's header for why.
//
// Connects to a real Chrome YOU start (npm run chrome:debug) instead of
// launching its own — confirmed 2026-08-13 that even a Playwright-launched
// real Chrome (channel: 'chrome') still gets WAF-fingerprinted as
// automation, while Chrome started normally and merely *attached to* via
// its remote-debugging port does not. See tests/fixtures.js's `context`
// fixture — the actual tests use the same approach, including the same
// "use the existing context, don't create one" workaround below.
//
// YOU log in by hand (phone number + national code + the OTP texted to
// your phone — that step can't be scripted and never will be run by an
// agent). Once you're past login, the session lives on as real cookies in
// the debug Chrome's own profile (auth/chrome-debug-profile) — nothing to
// export. That profile is what npm run chrome:debug always points at, so
// this only needs re-running when the session actually expires, not once
// per test run.
//
// Tried (2026-08-14) copying this session's cookies over to
// auth/storageState.json for WebKit to reuse, since it's the exact same
// account — mechanically worked (cookies were valid, unexpired, applied
// correctly) but the *site* still showed Safari its real "ورود / ثبت نام"
// (login/register) screen. Root cause, confirmed by decoding the
// access_token JWT: it carries an "os" claim recorded at login time — this
// account's session is device/browser-bound server-side (a real security
// measure, not a bug here), so a token issued while logged in via
// Chrome/Android is rejected when presented from WebKit/iPhone even with
// byte-identical cookie values. There's no cookie-copying fix for that —
// see save-auth-safari.js for the real one.
//
// Usage:
//   1. In one terminal, leave this running: npm run chrome:debug
//   2. In another terminal:                 npm run login
const { chromium, devices } = require('@playwright/test');
const { installOverlayAutoRemover, gotoWithWafRetry, pace, BASE_URL } = require('../tests/fixtures');

const CDP_ENDPOINT = 'http://localhost:9222';

(async () => {
  // noDefaults: true — without it, connecting to a real (non-automation)
  // Chrome fails outright while it tries to apply default overrides to the
  // browser's existing context. See tests/fixtures.js's `context` fixture
  // for the fuller explanation of this and of reusing contexts()[0] below
  // instead of browser.newContext() — the tests use the same context (and
  // therefore the same cookies) this script logs into.
  const browser = await chromium.connectOverCDP(CDP_ENDPOINT, { noDefaults: true }).catch((err) => {
    console.error(`\nCouldn't reach Chrome's remote-debugging port (${CDP_ENDPOINT}): ${err.message}`);
    console.error('Start it first, in its own terminal: npm run chrome:debug\n');
    process.exit(1);
  });

  const context = browser.contexts()[0];
  if (!context) {
    console.error('\nThe debug Chrome has no open context — is npm run chrome:debug still running?\n');
    process.exit(1);
  }
  // Same reasoning as playwright.config.js's actionTimeout/navigationTimeout
  // — this script isn't run through the test runner, so set it here too.
  context.setDefaultTimeout(60000);
  context.setDefaultNavigationTimeout(60000);
  // Same stealth patch as tests/fixtures.js's `context` fixture — mostly
  // redundant now that navigator.webdriver is already false on a Chrome we
  // didn't launch ourselves, but harmless to keep as defense in depth.
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    Object.defineProperty(navigator, 'languages', { get: () => ['fa-IR', 'fa', 'en-US', 'en'] });
    Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
    window.chrome = window.chrome || { runtime: {} };
  });

  // Must be installed before the first goto — it's a MutationObserver that
  // strips the "Add to Home Screen" splash the instant it renders (it's
  // async, so a one-shot check right after goto can miss it), and re-arms
  // itself on every reload you do to work around the WAF. Otherwise it sits
  // on top of the login form and blocks it — see fixtures.js for why it
  // can't just be clicked shut instead.
  await installOverlayAutoRemover(context);

  const page = context.pages()[0] || (await context.newPage());
  // Same device emulation tests/fixtures.js's `page` fixture applies for
  // every actual test on this project (viewport + UA — that fixture can't
  // be reused directly here since it's keyed off Playwright's own
  // `testInfo`, which doesn't exist outside the test runner). Without it
  // (confirmed 2026-08-14) this debug Chrome window renders the site's
  // desktop layout instead of the mobile one the tests are written
  // against — not broken, just the wrong page to log in from, since the
  // whole point is capturing a session in the same shape tests will use.
  const device = devices['Pixel 7'];
  await page.setViewportSize(device.viewport);
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.setUserAgentOverride', {
    userAgent: device.userAgent,
    platform: 'Android',
    userAgentMetadata: {
      mobile: true,
      platform: 'Android',
      platformVersion: '',
      architecture: '',
      model: 'Pixel 7',
      fullVersion: '',
      brands: [],
    },
  });

  // Confirmed 2026-08-14: a bare page.goto() here (no retry) meant a single
  // unlucky WAF hit left this script showing an error page with no way to
  // recover except manually reloading — and the error page the WAF served
  // that time ("Error — The page cannot be displayed", not the usual "SBG
  // Error" title this script's own instructions below used to mention) is
  // different enough from what the instructions described that it read as
  // a real, persistent block tied to the new phone number/registration
  // flow, not a one-off retry-able hiccup — it wasn't either; same
  // navigation resilience the real tests and save-auth-safari.js already
  // have was just missing here.
  await gotoWithWafRetry(page, '/');
  await pace(page);

  console.log('\nA tab just opened in your debug Chrome.');
  console.log('Log in by hand: phone number + national code + the OTP texted to you.');
  console.log('Once you can see the real app (past login), come back here and press Enter.\n');

  await new Promise((resolve) => process.stdin.once('data', resolve));

  console.log('\nDone — the session lives in the debug Chrome profile itself now.');
  console.log('Every test run that uses npm run chrome:debug will already be logged in.');
  console.log('For "Mobile Safari (iOS)": run `npm run login:safari` separately — see that');
  console.log('script\'s header for why this session can\'t just be copied over to it.\n');
  process.exit(0);
})();
