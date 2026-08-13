// Tiny static file server for the reporting dashboard (reports/dashboard/)
// and the results.json it reads (reports/results.json, written by
// tests/reporters/dashboard-reporter.js after every test run). No
// dependencies beyond Node's built-ins — this is a local dev tool, not a
// deployed service.
//
// Serves three dynamic things beyond static files:
//   GET  /catalog.json   — every test case that exists in source *right
//                           now* (via `playwright test --list`), enriched
//                           with hand-written step text from
//                           tests/test-case-catalog.js. Independent of
//                           whether anything has ever run — results.json
//                           only knows about tests that actually executed,
//                           so without this the dashboard would be blank
//                           until the whole suite ran once.
//   POST /run             — runs one test or one whole feature file, right
//                           here, instead of sending the user to Playwright's
//                           separate UI Mode (localhost:8086) via an iframe
//                           or a redirect. Neither of those gets you back to
//                           this dashboard with fresh results on their own;
//                           running in-process here does, for free, through
//                           the results.json polling reports/dashboard/index.html
//                           already does — see that file's `refresh()`.
//   GET  /run/status       — polled by the dashboard while a run is in
//                           flight, to show a live log tail and know when
//                           to stop disabling the other Run buttons.
//   GET  /artifacts/*      — serves screenshots/videos/traces/error-context
//                           straight out of test-results/ (Playwright's own
//                           output dir, per playwright.config.js's
//                           screenshot/video/trace settings), for the
//                           dashboard's "مشاهده نتیجه" (View Result) modal.
//                           results.json's `attachments[].path` entries
//                           (written by tests/reporters/dashboard-reporter.js)
//                           are already relative to test-results/'s parent,
//                           i.e. exactly what this route expects.
//
// Usage: npm run dashboard   (defaults to port 8087; override with PORT=...)
const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');

const PROJECT_ROOT = path.join(__dirname, '..');
const ROOT = path.join(PROJECT_ROOT, 'reports');
const ARTIFACTS_ROOT = path.join(PROJECT_ROOT, 'test-results');
const PORT = process.env.PORT ? Number(process.env.PORT) : 8087;
const CATALOG_PATH = path.join(PROJECT_ROOT, 'tests', 'test-case-catalog.js');
const testCaseDetails = require(CATALOG_PATH);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webm': 'video/webm',
  '.zip': 'application/zip',
  '.md': 'text/markdown; charset=utf-8',
};

// ---------------------------------------------------------------- catalog --

// Flattens Playwright's --list --reporter=json suite tree into the same
// shape reports/results.json's entries use (minus status/duration/error,
// which only exist once a test has actually run), plus hand-written
// steps/note from tests/test-case-catalog.js. `titlePath` tracks the
// nesting of describe() blocks down to each spec; the innermost one is the
// "feature" (this project's convention: one describe() per file).
function flattenCatalog(rootSuites) {
  const out = [];
  function walk(suite, titlePath) {
    (suite.suites || []).forEach((s) => walk(s, titlePath.concat(s.title)));
    (suite.specs || []).forEach((spec) => {
      const feature = titlePath.length
        ? titlePath[titlePath.length - 1]
        : spec.file.replace(/\.spec\.js$/, '');
      const idMatch = spec.title.match(/^([A-Za-z]+-\d+)/);
      const id = idMatch ? idMatch[1] : null;
      const detail = testCaseDetails[feature + '|' + id] || {};
      (spec.tests || []).forEach((t) => {
        out.push({
          id,
          title: spec.title,
          feature,
          project: t.projectName,
          file: 'tests/' + spec.file,
          line: spec.line,
          steps: detail.steps || [],
          note: detail.note || null,
        });
      });
    });
  }
  rootSuites.forEach((fileSuite) => walk(fileSuite, []));
  return out;
}

function serveCatalog(res) {
  execFile(
    process.platform === 'win32' ? 'npx.cmd' : 'npx',
    ['playwright', 'test', '--list', '--reporter=json'],
    { cwd: PROJECT_ROOT, maxBuffer: 10 * 1024 * 1024 },
    (err, stdout) => {
      if (err && !stdout) {
        sendJson(res, 500, { error: String(err.message || err) });
        return;
      }
      let tests = [];
      try {
        tests = flattenCatalog(JSON.parse(stdout).suites || []);
      } catch (parseErr) {
        sendJson(res, 500, { error: 'Failed to parse test list: ' + parseErr.message });
        return;
      }
      sendJson(res, 200, { tests });
    }
  );
}

// --------------------------------------------------------- edit test case --

// User-requested (2026-08-14): only a test case's *steps* are editable from
// the dashboard — not its title/id (those live in the .spec.js file, which
// this tool never writes to) and not raw automation code (too easy to break
// a real, working test with no git history in this repo to fall back to).
// This mutates tests/test-case-catalog.js — the same file `testCaseDetails`
// above was require()'d from — and rewrites it deterministically from the
// in-memory object on every save, matching its existing single-quoted,
// 2-space-indented style. Comments beyond the file header don't exist today
// (see the file itself) so there's nothing hand-written to lose by
// regenerating it wholesale each time.

// Prefers single quotes to match the file's existing style; falls back to
// JSON.stringify (double-quoted, fully escaped) for any string containing a
// single quote, a backslash, or a newline, so this can never emit broken JS
// no matter what a user types into the steps editor.
function jsQuote(str) {
  if (!/['\\\r\n]/.test(str)) return "'" + str + "'";
  return JSON.stringify(str);
}

function serializeCatalog(catalog) {
  const lines = [
    '// Human-authored step/detail text for the reporting dashboard',
    '// (reports/dashboard) — kept separate from the spec files so it can',
    '// describe *planned* (test.fixme) cases too, which have no running code',
    '// for the dashboard to introspect. Keyed by "<feature>|<TC-id>", matching',
    '// tests/charity.spec.js and tests/card-to-card.spec.js exactly. Update',
    '// this alongside the spec files when a test case\'s steps/status change.',
    '//',
    '// Steps are editable from the dashboard\'s "✎ ویرایش مراحل" button (see',
    '// scripts/serve-dashboard.js\'s POST /testcase/steps) — this file is',
    '// regenerated wholesale on every save, so hand edits should be made',
    '// through the dashboard, not by hand-formatting entries here.',
    'module.exports = {',
  ];
  for (const key of Object.keys(catalog)) {
    const entry = catalog[key] || {};
    lines.push('  ' + jsQuote(key) + ': {');
    const steps = Array.isArray(entry.steps) ? entry.steps : [];
    if (steps.length) {
      lines.push('    steps: [');
      steps.forEach((s) => lines.push('      ' + jsQuote(String(s)) + ','));
      lines.push('    ],');
    } else {
      lines.push('    steps: [],');
    }
    if (entry.note) lines.push('    note: ' + jsQuote(String(entry.note)) + ',');
    lines.push('  },');
  }
  lines.push('};');
  lines.push('');
  return lines.join('\n');
}

// Mutates the in-memory `testCaseDetails` object directly (rather than
// re-require()-ing the file after writing it) so /catalog.json's next
// request — served straight from this same object via flattenCatalog() —
// reflects the edit immediately, with no require-cache dance needed.
function updateSteps(body) {
  const feature = body && body.feature;
  const id = body && body.id;
  const steps = body && body.steps;
  if (!feature || typeof feature !== 'string') return { ok: false, error: 'Missing feature.' };
  if (!id || typeof id !== 'string') return { ok: false, error: 'Missing id.' };
  if (!Array.isArray(steps)) return { ok: false, error: 'steps must be an array of strings.' };

  const cleanSteps = steps
    .map((s) => (typeof s === 'string' ? s.trim() : String(s || '').trim()))
    .filter(Boolean);

  const key = feature + '|' + id;
  testCaseDetails[key] = Object.assign({}, testCaseDetails[key], { steps: cleanSteps });

  try {
    fs.writeFileSync(CATALOG_PATH, serializeCatalog(testCaseDetails), 'utf8');
  } catch (err) {
    return { ok: false, error: 'Failed to write test-case-catalog.js: ' + err.message };
  }
  return { ok: true, steps: cleanSteps };
}

// User-requested (2026-08-14): the descriptive part of a test case's title
// (after "TC-XXX: ") is editable too, alongside steps. Unlike steps, a
// title lives inside the .spec.js file itself (the first argument to that
// test's test()/test.fixme() call) — there is no separate metadata file for
// it, so this edits that source file directly. Two things keep this safe
// despite there being no git history to fall back to in this repo:
//   1. The TC-XXX id prefix is locked, both here and client-side — it's the
//      key tying together the .spec.js title, test-case-catalog.js's
//      "feature|TC-id" key, and results.json's matching, so silently
//      letting it drift would break all three at once. Confirmed with the
//      user 2026-08-14: only the text after the id is meant to be editable.
//   2. The rewrite touches only the exact quoted title string literal
//      (matched byte-for-byte against the *old* title first) — the rest of
//      the file, including real automation code, is never re-serialized or
//      reformatted, unlike test-case-catalog.js above which is regenerated
//      wholesale every time.
function jsStringLiteral(str) {
  // Matches this project's convention (always single-quoted in the spec
  // files) — falls back to a double-quoted literal only if the string
  // itself contains a single quote, same reasoning as jsQuote() above.
  if (!/['\\\r\n]/.test(str)) return "'" + str + "'";
  return JSON.stringify(str);
}

function renameTestTitle(absPath, oldTitle, newTitle) {
  let src;
  try {
    src = fs.readFileSync(absPath, 'utf8');
  } catch (err) {
    return { ok: false, error: 'Failed to read ' + path.basename(absPath) + ': ' + err.message };
  }

  // Both quote styles for the *old* title, in case a file ever uses double
  // quotes — matching against test-case-catalog.js's own preference isn't
  // safe to assume for every .spec.js file.
  const oldVariants = [
    "'" + oldTitle.replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'",
    '"' + oldTitle.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"',
  ];
  const callRe = /\btest(?:\.fixme)?\s*\(\s*/g;
  const matches = [];
  let m;
  while ((m = callRe.exec(src))) {
    const argStart = m.index + m[0].length;
    const hit = oldVariants.find((v) => src.startsWith(v, argStart));
    if (hit) matches.push({ start: argStart, end: argStart + hit.length });
  }

  if (matches.length === 0) {
    return {
      ok: false,
      error: 'عنوان قبلی در فایل پیدا نشد — احتمالاً روی دیسک تغییر کرده. صفحه را رفرش کن و دوباره امتحان کن.',
    };
  }
  if (matches.length > 1) {
    return { ok: false, error: 'این عنوان بیش از یک‌بار در فایل پیدا شد — برای جلوگیری از خطا، دستی ویرایش کن.' };
  }

  const { start, end } = matches[0];
  const updated = src.slice(0, start) + jsStringLiteral(newTitle) + src.slice(end);
  try {
    fs.writeFileSync(absPath, updated, 'utf8');
  } catch (err) {
    return { ok: false, error: 'Failed to write ' + path.basename(absPath) + ': ' + err.message };
  }
  return { ok: true, title: newTitle };
}

function updateTitle(body) {
  const file = body && body.file;
  const oldTitle = body && body.oldTitle;
  const newTitle = body && body.newTitle;
  if (!file || typeof file !== 'string') return { ok: false, error: 'Missing file.' };
  if (!oldTitle || typeof oldTitle !== 'string') return { ok: false, error: 'Missing oldTitle.' };
  if (!newTitle || typeof newTitle !== 'string' || !newTitle.trim()) {
    return { ok: false, error: 'عنوان جدید نمی‌تواند خالی باشد.' };
  }

  const oldId = (oldTitle.match(/^([A-Za-z]+-\d+)/) || [])[1];
  const newId = (newTitle.match(/^([A-Za-z]+-\d+)/) || [])[1];
  if (!oldId || !newId || oldId !== newId) {
    return { ok: false, error: 'شماره TC نباید تغییر کند.' };
  }

  // Path-traversal guard, same shape as serveStaticFile()'s: `file` comes
  // from the dashboard's own catalog data in practice, but this endpoint
  // takes it over the network, so don't trust it blindly — resolve and
  // require it to land inside tests/ and end in .spec.js before writing
  // anything.
  const absPath = path.resolve(PROJECT_ROOT, file);
  const testsDir = path.join(PROJECT_ROOT, 'tests') + path.sep;
  if (!absPath.startsWith(testsDir) || !absPath.endsWith('.spec.js')) {
    return { ok: false, error: 'Refusing to edit a file outside tests/*.spec.js.' };
  }

  return renameTestTitle(absPath, oldTitle, newTitle);
}

// -------------------------------------------------------------------- run --

// Only one run at a time, on purpose: the target site has a WAF that's
// already shown it can rate-limit on request *pattern*, not just volume —
// two Playwright processes spawned back-to-back from stray double-clicks
// would double up on exactly that. See project memory
// (ap-generaltest-waf-flakiness) for why this project is this careful
// about concurrent/rapid requests.
let runState = { running: false, target: null, log: [], startedAt: null, finishedAt: null, exitCode: null };

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function startRun(body) {
  if (runState.running) return { ok: false, error: 'A run is already in progress.' };

  const args = ['playwright', 'test'];
  let target;
  if (body.scope === 'test') {
    // One child's own "▶ اجرا" — a single project. --project is required
    // here (unlike 'testcase' below): --grep matches by title only, and
    // every spec file's tests run under both projects with the *same*
    // title, so without it this would silently run the other project's
    // copy too. User-requested 2026-08-14, alongside the dashboard's
    // TC-case/per-project-child restructure.
    if (!body.file || !body.title || !body.project) {
      return { ok: false, error: 'Missing file/title/project for a single-project test run.' };
    }
    args.push(body.file, '--grep', escapeRegex(body.title), '--project', body.project);
    target = body.title + ' (' + body.project + ')';
  } else if (body.scope === 'testcase') {
    // The case-level "▶ اجرای هر دو مرورگر" — same title, deliberately no
    // --project filter, so it runs under every configured project (Chrome
    // + Safari) in one go.
    if (!body.file || !body.title) return { ok: false, error: 'Missing file/title for a test-case run.' };
    args.push(body.file, '--grep', escapeRegex(body.title));
    target = body.title;
  } else if (body.scope === 'feature') {
    if (!body.file) return { ok: false, error: 'Missing file for a feature run.' };
    args.push(body.file);
    target = body.feature || body.file;
  } else {
    return { ok: false, error: 'Unknown scope: ' + body.scope };
  }

  runState = { running: true, target, log: [], startedAt: new Date().toISOString(), finishedAt: null, exitCode: null };

  const child = spawn(process.platform === 'win32' ? 'npx.cmd' : 'npx', args, { cwd: PROJECT_ROOT });
  const capture = (chunk) => {
    runState.log.push(chunk.toString());
    if (runState.log.length > 500) runState.log.shift(); // cap memory for a long/looping run
  };
  child.stdout.on('data', capture);
  child.stderr.on('data', capture);
  child.on('close', (code) => {
    runState.running = false;
    runState.exitCode = code;
    runState.finishedAt = new Date().toISOString();
  });
  child.on('error', (err) => {
    runState.running = false;
    runState.log.push('\n[failed to start] ' + err.message);
    runState.finishedAt = new Date().toISOString();
  });

  return { ok: true, target };
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

// Shared by the reports/ static handler and the /artifacts/ route below —
// same path-traversal guard, same 404 shape, different root directory.
//
// Cache-Control: no-store on every response, deliberately, even for
// artifacts that never change once written: this is a local dev tool
// edited far more often than it's meaningfully "deployed," and a stale
// cached copy of reports/dashboard/index.html silently serving old JS
// after an edit (confirmed 2026-08-13 — a user saw stale run-result
// behavior from exactly this) is a worse failure mode than the small perf
// cost of always refetching on a page most people reload rarely anyway.
function serveStaticFile(res, rootDir, relativePath, notFoundMessage) {
  const filePath = path.join(rootDir, relativePath);
  if (!filePath.startsWith(rootDir)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(notFoundMessage || 'Not found: ' + relativePath);
      return;
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(data);
  });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

// ------------------------------------------------------------------ server --

const server = http.createServer((req, res) => {
  let reqPath = decodeURIComponent(req.url.split('?')[0]);
  if (reqPath === '/') reqPath = '/dashboard/';
  if (reqPath.endsWith('/')) reqPath += 'index.html';

  if (reqPath === '/catalog.json') {
    serveCatalog(res);
    return;
  }

  if (reqPath === '/run/status') {
    sendJson(res, 200, runState);
    return;
  }

  if (reqPath === '/run' && req.method === 'POST') {
    readJsonBody(req)
      .then((body) => {
        const result = startRun(body);
        sendJson(res, result.ok ? 200 : 409, result);
      })
      .catch((err) => sendJson(res, 400, { ok: false, error: 'Bad request: ' + err.message }));
    return;
  }

  if (reqPath === '/testcase/steps' && req.method === 'POST') {
    readJsonBody(req)
      .then((body) => {
        const result = updateSteps(body);
        sendJson(res, result.ok ? 200 : 400, result);
      })
      .catch((err) => sendJson(res, 400, { ok: false, error: 'Bad request: ' + err.message }));
    return;
  }

  if (reqPath === '/testcase/title' && req.method === 'POST') {
    readJsonBody(req)
      .then((body) => {
        const result = updateTitle(body);
        sendJson(res, result.ok ? 200 : 400, result);
      })
      .catch((err) => sendJson(res, 400, { ok: false, error: 'Bad request: ' + err.message }));
    return;
  }

  if (reqPath.startsWith('/artifacts/')) {
    serveStaticFile(res, ARTIFACTS_ROOT, reqPath.slice('/artifacts/'.length));
    return;
  }

  serveStaticFile(
    res,
    ROOT,
    reqPath,
    reqPath === '/results.json' ? 'No results yet — run `npm test` first.' : undefined
  );
});

server.listen(PORT, () => {
  console.log(`Dashboard running at http://localhost:${PORT}`);
  console.log('Auto-refreshes every 4s — leave this running; use the panel\'s own Run buttons or `npm test`.');
});
