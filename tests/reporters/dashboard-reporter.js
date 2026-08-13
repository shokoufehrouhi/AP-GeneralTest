// Custom Playwright reporter — writes structured run results to
// reports/results.json after every `npm test` / `npx playwright test` run,
// for the standalone reporting dashboard (see scripts/serve-dashboard.js)
// to read. This is separate from Playwright's own UI Mode (`npm run
// test:ui`, used to *run/debug* individual tests) — this one only produces
// data for a *reporting* view: pass/fail statistics per feature, over time.
//
// Implements the subset of Playwright's Reporter interface this needs:
// https://playwright.dev/docs/api/class-reporter
const fs = require('fs');
const path = require('path');

const CWD = path.join(__dirname, '..', '..');
const OUT_DIR = path.join(CWD, 'reports');
const OUT_FILE = path.join(OUT_DIR, 'results.json');
// Playwright's default output dir (unchanged in playwright.config.js) —
// every attachment's absolute path lives somewhere under here. Attachment
// paths are stored relative to *this*, not CWD, so they line up directly
// with scripts/serve-dashboard.js's /artifacts/ route, which serves
// straight out of this same directory.
const TEST_RESULTS_DIR = path.join(CWD, 'test-results');

class DashboardReporter {
  onBegin(config, suite) {
    this.startedAt = new Date().toISOString();
    this.tests = [];
  }

  onTestEnd(test, result) {
    // test.parent is the immediate enclosing suite — for a test written
    // inside test.describe('نیکوکاری', ...), that suite's own .title is
    // 'نیکوکاری'. Falls back to the file's basename if a test isn't
    // inside any describe() (shouldn't happen in this project's convention
    // of one describe per feature file, but keeps this from crashing if it
    // ever does).
    const feature =
      test.parent && test.parent.title
        ? test.parent.title
        : path.basename(test.location.file, '.spec.js');

    const idMatch = test.title.match(/^([A-Za-z]+-\d+)/);

    // result.attachments carries whatever playwright.config.js's
    // screenshot/video/trace settings actually captured for this result
    // (screenshot: 'only-on-failure', video/trace: 'retain-on-failure' —
    // see playwright.config.js), plus Playwright's own "error-context.md"
    // accessibility snapshot on a failure. Paths are made relative to
    // TEST_RESULTS_DIR (not the project root) so the dashboard's
    // /artifacts/<this path> lines up directly with where
    // scripts/serve-dashboard.js's /artifacts/ route actually looks,
    // without leaking absolute filesystem paths into results.json.
    const attachments = (result.attachments || [])
      .filter((a) => a.path)
      .map((a) => ({ name: a.name, contentType: a.contentType, path: path.relative(TEST_RESULTS_DIR, a.path) }));

    const fullError = result.error
      ? [result.error.message, result.error.stack].filter(Boolean).join('\n')
      : null;

    this.tests.push({
      id: idMatch ? idMatch[1] : null,
      title: test.title,
      feature,
      project: test.parent && test.parent.project ? test.parent.project().name : null,
      file: path.relative(CWD, test.location.file),
      line: test.location.line,
      status: result.status, // 'passed' | 'failed' | 'timedOut' | 'skipped' | 'interrupted'
      duration: result.duration,
      retry: result.retry,
      error: fullError ? fullError.split('\n')[0] : null, // short form, for the row summary
      errorFull: fullError, // full message + stack, for the "View Result" modal
      attachments,
    });
  }

  onEnd(result) {
    // Merge this run's results into whatever's already in results.json,
    // instead of overwriting the whole file — the dashboard's own Run
    // buttons (see scripts/serve-dashboard.js's startRun()) deliberately
    // run just one test or one test-case's tests via --grep, and running
    // *anything* less than the full suite used to wipe out every other
    // test's previously recorded result the instant this file was
    // rewritten from just `this.tests` (only what ran this time). Confirmed
    // by the user 2026-08-14 as an actual problem, not a database-shaped
    // one — this is a local, single-user, file-based dashboard already
    // built dependency-free on purpose (see scripts/serve-dashboard.js's
    // header); a read-merge-write on the same JSON file solves exactly
    // this without adding a database server, a client library, schema
    // migrations, or credentials to manage.
    //
    // Keyed by "title|project" — same key scripts/serve-dashboard.js's
    // catalog and reports/dashboard/index.html's merge() already use to
    // match a catalog entry to its result, so this stays consistent with
    // how the rest of the dashboard identifies "the same test".
    let previousTests = [];
    try {
      const previous = JSON.parse(fs.readFileSync(OUT_FILE, 'utf8'));
      previousTests = (previous.features || []).flatMap((f) => f.tests);
    } catch {
      // No previous file yet (first-ever run), or it's missing/corrupt —
      // start from nothing, same as this reporter always did before.
    }

    const mergedByKey = new Map();
    for (const t of previousTests) mergedByKey.set(t.title + '|' + t.project, t);
    for (const t of this.tests) mergedByKey.set(t.title + '|' + t.project, t); // this run's results win
    const allTests = [...mergedByKey.values()];

    const byFeatureMap = new Map();
    for (const t of allTests) {
      if (!byFeatureMap.has(t.feature)) {
        byFeatureMap.set(t.feature, { name: t.feature, file: t.file, tests: [] });
      }
      byFeatureMap.get(t.feature).tests.push(t);
    }

    const countStatus = (tests, status) => tests.filter((t) => t.status === status).length;
    const summarize = (tests) => ({
      total: tests.length,
      passed: countStatus(tests, 'passed'),
      failed: countStatus(tests, 'failed') + countStatus(tests, 'timedOut') + countStatus(tests, 'interrupted'),
      skipped: countStatus(tests, 'skipped'),
    });

    const features = [...byFeatureMap.values()].map((f) => ({
      ...f,
      stats: summarize(f.tests),
    }));

    // overallStatus reflects the FULL merged set now, not just this run —
    // a small single-test run that itself passed shouldn't paint the
    // dashboard's "وضعیت کلی" banner green while some other, previously
    // recorded test is still sitting there failed.
    const anyFailed = allTests.some((t) => ['failed', 'timedOut', 'interrupted'].includes(t.status));

    const payload = {
      startedAt: this.startedAt, // this run's own start — "آخرین اجرا" means most recent activity
      finishedAt: new Date().toISOString(),
      overallStatus: anyFailed ? 'failed' : 'passed',
      stats: summarize(allTests),
      features,
    };

    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(OUT_FILE, JSON.stringify(payload, null, 2), 'utf8');
  }
}

module.exports = DashboardReporter;
