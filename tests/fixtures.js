// Custom test fixture that makes the automated browser look like a normal
// mobile Chrome/Safari session instead of an obviously-automated one.
// Needed because m.asanpardakht.com's WAF blocks Playwright's default
// "Chrome for Testing" fingerprint even though it loads fine in a real browser.
const base = require('@playwright/test');

// Confirmed 2026-08-13: even real Chrome (channel: 'chrome') launched by
// Playwright can still get WAF-fingerprinted as automation, while the SAME
// user's manual browsing in their own Chrome never does. The difference a
// stealth patch can't paper over is *how the process was started* —
// anything Playwright launches itself picks up automation tells at the
// process level. The fix: don't launch Chrome at all for this project;
// connect to one the user started normally (via `npm run chrome:debug`,
// see scripts/launch-chrome-debug.js) over its remote-debugging port. See
// [[ap-generaltest-waf-flakiness]] in project memory for the fuller story.
const CDP_PROJECT_NAME = 'Mobile Chrome (Android)';
const CDP_ENDPOINT = 'http://localhost:9222';

// Requested by the user 2026-08-13: actions running back-to-back with no
// pause is itself a bot signal (no real person clicks immediately after a
// page finishes loading), and separately, a page can be visually "loaded"
// while a transient element (e.g. a carousel/slider still initializing) is
// still covering the real target — confirmed the same day via a click on
// "خیریه‌ها" blocked by the landing-tab carousel's slider div right after
// opening it. A pause after each load/action gives both problems room to
// settle before the next action.
const HUMAN_PACING_MS = 3000;

async function pace(page) {
  await page.waitForTimeout(HUMAN_PACING_MS);
}

// Requested by the user 2026-08-13, on top of fullyParallel:false/workers:1
// in playwright.config.js (no two tests running at once) and the pacing
// above (no back-to-back actions within a test): also space out the tests
// *themselves* by at least this long, so one test finishing doesn't
// immediately fire the next test's first request — keeps requests/sec from
// this one IP down, which is a plausible extra rate-limit trigger.
const TEST_SPACING_MS = 5000;

const test = base.test.extend({
  // Auto fixture (applies to every test without being named as a fixture
  // input) — runs after each test finishes (the wait sits after `use()`,
  // in the fixture's teardown phase) and delays the next test's setup
  // until it's done, since workers:1 means fully serial execution.
  _testSpacing: [
    async ({}, use) => {
      await use();
      await new Promise((resolve) => setTimeout(resolve, TEST_SPACING_MS));
    },
    { auto: true },
  ],
  // Overriding `context` directly (rather than `browser`) so a Chrome-CDP
  // test never triggers Playwright's own default browser launch as a side
  // effect — fixture dependencies are resolved whether or not the function
  // body ends up using them, so `browser`/`context` can't be listed as
  // inputs here without launching a throwaway Chrome we'd immediately
  // discard. `playwright` (the browserType launchers) and `contextOptions`
  // (the merged use.* config, including project-level device/storageState)
  // are what we actually need either way.
  context: async ({ playwright, contextOptions }, use, testInfo) => {
    const isChromeCdp = testInfo.project.name === CDP_PROJECT_NAME;

    if (isChromeCdp) {
      // Confirmed 2026-08-13: connecting to a real (not a Playwright/CI
      // "for automation" build of) Chrome fails outright — "Protocol error
      // (Browser.setDownloadBehavior): Browser context management is not
      // supported" — unless `noDefaults: true` is passed. Without it,
      // connectOverCDP() tries to apply its usual default overrides
      // (acceptDownloads etc.) to the browser's *existing* default context
      // as part of connecting, and real Chrome rejects that CDP call.
      const browser = await base.chromium.connectOverCDP(CDP_ENDPOINT, { noDefaults: true }).catch((err) => {
        throw new Error(
          `Couldn't reach Chrome's remote-debugging port (${CDP_ENDPOINT}): ${err.message}\n` +
          `Start it first, in its own terminal: npm run chrome:debug`
        );
      });
      // Separately, browser.newContext() (creating an *additional*
      // isolated context) is unaffected by noDefaults and still isn't
      // supported for a real Chrome reached this way — only Chromium
      // builds made for automation (what chromium.launch() itself uses)
      // support creating additional isolated contexts. So instead of a
      // fresh isolated context per test, every test in this project shares
      // the one context that already exists in the debug Chrome. That's
      // fine here specifically because
      // scripts/launch-chrome-debug.js always points at the same
      // dedicated, persistent profile (auth/chrome-debug-profile) — a
      // login done once via `npm run login` stays in its cookies across
      // every future run, so this path doesn't need storageState either.
      const context = browser.contexts()[0];
      if (!context) {
        throw new Error('The debug Chrome has no open context — is npm run chrome:debug still running?');
      }
      await context.addInitScript(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
        Object.defineProperty(navigator, 'languages', { get: () => ['fa-IR', 'fa', 'en-US', 'en'] });
        Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
        window.chrome = window.chrome || { runtime: {} };
      });
      await installOverlayAutoRemover(context);
      await use(context);
      // Never close the *context* — it's the real, shared, persistent debug
      // Chrome profile, and closing it would close the user's actual
      // browser. But `browser` here is just this one test's own
      // connectOverCDP() connection (a fresh CDP WebSocket, opened fresh at
      // the top of this fixture on every test since `context` isn't
      // worker-scoped), and THAT does need closing:
      //
      // Confirmed 2026-08-14, by reading playwright-core's own connect path
      // (Chromium._connectOverCDPInternal / _connectOverCDPImpl in
      // node_modules/playwright-core/lib/coreBundle.js) — `browser.close()`
      // on a CDP-*connected* (not launched) browser only closes that local
      // WebSocket transport (`chromeTransport.closeAndWait()`) and clears
      // this wrapper's own bookkeeping. It never sends Chrome any command
      // to close pages, contexts, or the browser itself — confirmed safe to
      // call here without touching the real Chrome process or its context.
      //
      // Root cause this explains: every connectOverCDP() call issues its
      // own `Target.setAutoAttach({autoAttach:true, waitForDebuggerOnStart:
      // true, ...})` on the shared debug Chrome. Leaving test 1's
      // connection open meant test 2's fresh connection was the *second*
      // auto-attach session racing to attach to/resume any new page test 2
      // created via `context.newPage()` — both sessions' CRBrowser wrappers
      // saw the new target and competed over it, which is what left test 2
      // (and everything after it) hanging instead of ever completing. See
      // [[cdp-connect-architecture]].
      await browser.close();
      return;
    }

    // WebKit: playwright.webkit.launch() is a browser *we* start, not one
    // we're attaching to after the fact — the CDP restriction above
    // doesn't apply, so this keeps the normal fresh-context-per-test setup
    // with full contextOptions support (storageState, device emulation, …).
    const browser = await playwright.webkit.launch(testInfo.project.use.launchOptions);
    const context = await browser.newContext(contextOptions);
    await context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
      Object.defineProperty(navigator, 'languages', { get: () => ['fa-IR', 'fa', 'en-US', 'en'] });
      Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
      window.chrome = window.chrome || { runtime: {} };
    });
    await installOverlayAutoRemover(context);
    await use(context);
    await context.close();
    await browser.close();
  },

  // Device emulation (viewport + UA) for the Chrome-CDP project can't go
  // through newContext() (see `context` fixture above), so it's applied
  // per-page here instead — Playwright's built-in `page` fixture just does
  // `context.newPage()`; this does the same plus the emulation.
  page: async ({ context }, use, testInfo) => {
    const page = await context.newPage();
    if (testInfo.project.name === CDP_PROJECT_NAME) {
      const device = base.devices['Pixel 7'];
      await page.setViewportSize(device.viewport);
      // hasTouch/isMobile/deviceScaleFactor have no post-hoc API on an
      // existing context — viewport + UA cover what m.asanpardakht.com
      // actually keys its mobile-vs-desktop experience off of, based on
      // testing so far; revisit if a test starts seeing desktop markup.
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
    }
    await use(page);
    await page.close();
  },
});

// Confirmed 2026-08-12 (120s -> 180s same day -> 60s on 2026-08-13, back in
// line with playwright.config.js's default actionTimeout/expect.timeout):
// opening a menu/module (e.g. clicking "نیکوکاری" to open the charity
// module) needs its own explicit timeout separate from ACTION_TIMEOUT_MS —
// kept as its own constant (not just relying on the ambient default) since
// it's been retuned independently before and likely will again. Pass it
// explicitly as `{ timeout: MENU_OPEN_TIMEOUT_MS }` on any click that opens
// a menu, so a slow-but-eventually-successful open isn't reported as a
// failure.
const MENU_OPEN_TIMEOUT_MS = 60000;

// Confirmed 2026-08-13: an iframe-embedded module (e.g. "نیکوکاری"'s
// key=ap_charity iframe) makes its own separate request to the site, which
// the WAF can independently serve "SBG Error" for even when the outer page
// load already succeeded — gotoWithWafRetry() only covers the outer page's
// navigation, not a sub-frame's. Reloading the outer page and re-opening
// the menu is the workaround (there's no direct way to retry just the
// iframe's own navigation); this caps how many times to try that.
const IFRAME_WAF_MAX_ATTEMPTS = 3;

// Confirmed 2026-08-13: page.goto(path) resolving a relative path (e.g.
// '/') against playwright.config.js's `use.baseURL` only works when the
// *context* was created with that option — which the Chrome-CDP project's
// shared context (see the `context` fixture above) never is, since it's
// reused rather than created via newContext(contextOptions). Without this,
// a bare '/' fails with "Protocol error (Page.navigate): Cannot navigate
// to invalid URL". Resolving explicitly here works regardless of how the
// context was made, so it's used unconditionally rather than only for the
// Chrome project.
const BASE_URL = 'https://m.asanpardakht.com/v2/new';

const WAF_BLOCK_TITLE = 'SBG Error';
const WAF_MAX_ATTEMPTS = 6;
// Confirmed 2026-08-13: a flat 2s delay between attempts means 6 identical
// GETs to the same URL inside ~15s — a mechanically regular pattern that
// can itself read as bot traffic and get rate-limited, independent of IP
// reputation (proven the same day: the user's own manual browsing kept
// working fine on the same network while this loop was hitting a
// "persisted after 6 attempts" failure). Bumped the base delay and added
// jitter so retries land less predictably, same reasoning as
// HUMAN_PACING_MS above.
const WAF_RETRY_DELAY_MS = 4000;
const WAF_RETRY_JITTER_MS = 2000;

/**
 * Navigates like page.goto, but retries when the WAF serves its
 * "SBG Error" block page instead of the real app — that block is
 * intermittent (not consistently tied to headless/stealth settings),
 * so re-requesting a handful of times recovers most of the time.
 * Throws if every attempt still returns the block page.
 */
async function gotoWithWafRetry(page, path = '/') {
  const url = new URL(path, BASE_URL).toString();
  let lastTitle = '';
  for (let attempt = 1; attempt <= WAF_MAX_ATTEMPTS; attempt++) {
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    lastTitle = await page.title();
    if (lastTitle !== WAF_BLOCK_TITLE) return;
    if (attempt < WAF_MAX_ATTEMPTS) {
      await page.waitForTimeout(WAF_RETRY_DELAY_MS + Math.random() * WAF_RETRY_JITTER_MS);
    }
  }
  throw new Error(
    `WAF block page ("${WAF_BLOCK_TITLE}") persisted after ${WAF_MAX_ATTEMPTS} attempts — ` +
    `this is an environment/access issue, not necessarily an app bug.`
  );
}

// Shared with installOverlayAutoRemover() below — kept as one place so the
// removal logic only exists once. Runs inside the page, so it can't close
// over anything from Node.
//
// m.asanpardakht.com's app shell wraps every full-page dialog in the same
// generic component — an outer `overlay-<hash>` element that gets an
// `activeOverlay-<hash>` class while shown. Confirmed instances: the iOS
// "Add to Home Screen" install splash on first load, and (intermittently,
// on a fresh logged-out session) an uninvited side-nav drawer that opens on
// its own and blocks clicks on the home screen underneath it — likely a
// login prompt uses the same wrapper too. None of these matter for
// navigation tests and their close buttons are unreliable (the install
// splash's is CSS-hidden), so instead of chasing each one's specific
// content/title, this strips whichever one is currently active by that
// shared class marker.
function stripActiveOverlay() {
  const overlay = document.querySelector('[class*="activeOverlay-"]');
  if (!overlay) return false;
  overlay.remove();
  document.documentElement.style.overflow = '';
  document.body.style.overflow = '';
  return true;
}

/**
 * One-shot removal of whatever full-page overlay is active right now (see
 * stripActiveOverlay() above). No-op if none is present *at this instant*
 * — for tests, prefer installOverlayAutoRemover() instead, since these
 * overlays render asynchronously (after domcontentloaded) and a one-shot
 * check can run before one exists and miss it entirely.
 */
async function dismissInstallOverlay(page) {
  await page.evaluate(stripActiveOverlay);
}

/**
 * Installs a MutationObserver (via addInitScript, so it's live before the
 * app's own JS runs on every navigation) that strips any active full-page
 * overlay (see stripActiveOverlay() above) the instant it's added to the
 * DOM — no race with when it happens to render. This is what
 * tests/fixtures.js's `context` fixture uses; call it directly for
 * contexts built outside that fixture (e.g. scripts/save-auth.js).
 */
async function installOverlayAutoRemover(context) {
  await context.addInitScript((stripFnSource) => {
    const strip = new Function(`return (${stripFnSource})`)();
    strip();
    // Belt-and-suspenders poll, registered unconditionally and first: at
    // this point in navigation (addInitScript runs before the page's own
    // scripts, sometimes before <html> even exists) MutationObserver setup
    // below can throw, and an uncaught throw here would otherwise abort
    // this whole script — silently skipping the poll too. Confirmed
    // 2026-08-12 that's exactly what was happening.
    setInterval(strip, 250);
    try {
      // Observe `document` itself, not document.documentElement — the
      // latter can be null this early and throws ("parameter 1 is not of
      // type 'Node'"), which is what was breaking this silently. `document`
      // always exists and still reports everything under it via subtree.
      new MutationObserver(strip).observe(document, {
        childList: true,
        subtree: true,
        // childList covers overlays that get freshly inserted; attributes
        // covers ones that already exist in the DOM (hidden) and just get
        // the "activeOverlay-*" class toggled onto them — confirmed
        // 2026-08-12 the side-nav-drawer overlay is the latter case.
        attributes: true,
        attributeFilter: ['class'],
      });
    } catch {
      // The setInterval above already covers us if this ever fails again.
    }
  }, stripActiveOverlay.toString());
}

module.exports = {
  test,
  expect: base.expect,
  gotoWithWafRetry,
  dismissInstallOverlay,
  installOverlayAutoRemover,
  MENU_OPEN_TIMEOUT_MS,
  IFRAME_WAF_MAX_ATTEMPTS,
  pace,
  BASE_URL,
};
