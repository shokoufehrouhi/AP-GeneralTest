// One-time (re-run whenever the session expires) manual login capture —
// for the "Mobile Safari (iOS)" (WebKit) project ONLY. See save-auth.js for
// "Mobile Chrome (Android)" — that one is NOT a substitute for this.
//
// Unlike Chrome, WebKit isn't attached to via CDP (no automation
// fingerprinting was ever confirmed for it — the WAF's automation-detection
// is a Chrome-specific finding, see [[ap-generaltest-waf-flakiness]]), so
// this launches a normal, fresh WebKit browser directly with the same
// device emulation (`devices['iPhone 14']`) the actual tests use.
//
// Why this can't just reuse Chrome's session (tried 2026-08-14, in
// save-auth.js, before this script existed): copying Chrome's session
// cookies into WebKit's context was mechanically fine (valid,
// non-expired cookies, applied to the right domain) but the SITE still
// showed the real login screen. Decoding the access_token JWT showed why:
// it carries an "os" claim recorded at login time — asanpardakht.com binds
// a session to the device/browser it was issued on server-side (a real
// security measure for a payment app, not a bug here). A token from a
// Chrome/Android login is rejected from a WebKit/iPhone request even with
// byte-identical cookie values, so WebKit needs its OWN real login, done
// as WebKit, not a copy.
//
// YOU log in by hand (phone number + national code + the OTP texted to
// your phone — that step can't be scripted and never will be run by an
// agent).
//
// Usage:
//   npm run login:safari
const path = require('path');
const { webkit, devices } = require('@playwright/test');
const { installOverlayAutoRemover, gotoWithWafRetry, pace, BASE_URL } = require('../tests/fixtures');

// Same file playwright.config.js's AUTH_FILE reads for the "Mobile Safari
// (iOS)" project.
const AUTH_FILE = path.join(__dirname, '..', 'auth', 'storageState.json');

(async () => {
  const browser = await webkit.launch({ headless: false });
  // Same device emulation as playwright.config.js's "Mobile Safari (iOS)"
  // project (`...devices['iPhone 14']`) — logging in under a different
  // UA/viewport than the tests actually run with risks the exact
  // device-binding mismatch this script exists to avoid (see file header).
  const context = await browser.newContext({ ...devices['iPhone 14'] });
  context.setDefaultTimeout(60000);
  context.setDefaultNavigationTimeout(60000);
  // Same stealth patch as tests/fixtures.js's `context` fixture applies for
  // this exact WebKit branch — missing here (confirmed 2026-08-14) produced
  // a *different*, non-intermittent error page ("The page cannot be
  // displayed", not the usual "SBG Error") on the very first request from
  // this fresh, never-before-seen context — consistent with a stricter,
  // first-contact automation check than whatever intermittently blocks an
  // already-established session. Applying the same patch the real tests
  // already use (and which reaches this site fine) is the fix, not a retry.
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    Object.defineProperty(navigator, 'languages', { get: () => ['fa-IR', 'fa', 'en-US', 'en'] });
    Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
    window.chrome = window.chrome || { runtime: {} };
  });

  // Must be installed before the first goto — see tests/fixtures.js for why
  // (async-rendered overlays that can block the login form).
  await installOverlayAutoRemover(context);

  const page = await context.newPage();
  // Same retry-on-WAF-block navigation the real tests use, instead of a
  // bare page.goto() — this script had skipped it, but there's no reason
  // a login capture should be any less resilient to the WAF's intermittent
  // block page than every actual test already is.
  await gotoWithWafRetry(page, '/');
  await pace(page);

  console.log('\nA WebKit window just opened (iPhone 14 emulation).');
  console.log('Log in by hand: phone number + national code + the OTP texted to you.');
  console.log('Once you can see the real app (past login), come back here and press Enter.\n');

  await new Promise((resolve) => process.stdin.once('data', resolve));

  // Plain newContext()-created context — none of the CDP-attach
  // restrictions that block this on the Chrome-CDP project apply here
  // (see [[cdp-connect-architecture]]), so the normal Playwright API works
  // directly.
  await context.storageState({ path: AUTH_FILE });
  await browser.close();

  console.log(`\nDone — session saved to ${path.relative(process.cwd(), AUTH_FILE)}.`);
  console.log('Every "Mobile Safari (iOS)" test run loads this automatically (playwright.config.js).');
  process.exit(0);
})();
