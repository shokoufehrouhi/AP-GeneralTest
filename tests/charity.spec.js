// @ts-check
const {
  test,
  expect,
  gotoWithWafRetry,
  MENU_OPEN_TIMEOUT_MS,
  IFRAME_WAF_MAX_ATTEMPTS,
  pace,
} = require('./fixtures');

/**
 * Charity module — mirrors the manual test cases tracked in the QA dashboard.
 *
 * m.asanpardakht.com sits behind a WAF that intermittently serves an
 * "SBG Error" block page instead of the real app, even for a real Chrome
 * fingerprint. gotoWithWafRetry() (see fixtures.js) retries a handful of
 * times to recover from that — it's a stopgap, not a fix; the reliable fix
 * is getting the QA automation's IP/environment allowlisted with security.
 *
 * Also: /v2/new wraps every full-page dialog in the same generic overlay
 * component — confirmed instances so far: a PWA "Add to Home Screen" install
 * splash on first load (close button is CSS-hidden and unclickable), and,
 * intermittently on a fresh logged-out session, an uninvited side-nav
 * drawer that opens on its own and blocks clicks on the home screen
 * underneath it. Both render asynchronously (after domcontentloaded), so a
 * one-shot removal right after goto can miss them. The `test` fixture from
 * ./fixtures installs a MutationObserver (installOverlayAutoRemover(),
 * wired into its `context` fixture) that strips whichever one is active the
 * instant it appears — nothing to call here, it's automatic for every test
 * using this file's `test` import.
 *
 * Login (phone + national code) is inconsistent — some loads gate the whole
 * home screen behind it (possibly via that same overlay, unconfirmed),
 * others (confirmed 2026-08-12, fresh logged-out Playwright profile) let
 * you browse the home screen and reach "نیکوکاری" anonymously. Since it's
 * intermittent rather than guaranteed, `npm run login` (see
 * scripts/save-auth.js) still exists to capture a real authenticated
 * session into auth/storageState.json — playwright.config.js loads it
 * automatically when present — but don't assume every failure past this
 * point is a login gate; check the screenshot/trace first.
 *
 * Confirmed real flow (2026-08-12, logged-in session):
 *   1. The home screen nav item is labeled "نیکوکاری" — NOT "خیریه", that
 *      was a wrong guess. Clicking it opens an <iframe> (key=ap_charity),
 *      so everything past it must go through page.frameLocator('iframe'),
 *      not page.getByText(...)/page.locator(...) directly on `page`.
 *   2. Inside the iframe, the landing tab (title "خیریه") shows a campaign
 *      carousel — each slide has a "جزئیات بیشتر" (more details) button and
 *      a progress label (e.g. "۳۵٪ مشارکت تا الان" on the first slide
 *      seen) — plus two donation entry points below it: "صدقه (همدلی سریع
 *      و تصادفی)" (quick/random) and "همدلی خودکار و مستمر" (recurring).
 *      Neither the campaign-detail page nor anything past either donation
 *      button has been explored yet (didn't want to trigger a real
 *      payment) — TC-002 and TC-005 onward are informed guesses from this
 *      landing tab only, not verified end-to-end.
 *   3. The bottom nav's "خیریه‌ها" tab opens the actual charity-org list
 *      page ("لیست خیریه‌ها"): a search box (placeholder "جستجوی خیریه
 *      ها"), category filter chips (همه / کودکان و ایتام / بیماران خاص /
 *      اطعام — no "status" filter was seen, only category), and a list of
 *      org cards (e.g. "کلبه مهربانی", "خیریه بچه‌های آسمان"). Card markup
 *      is plain divs styled with Emotion (css-xxxxx classes, no
 *      data-testid) — confirmed 2026-08-13 the leaf `<p>` name's own class
 *      is NOT stable (drifted within a day), but its ancestors up through
 *      `.css-1o1afb6` (the card wrapper) were identical across both
 *      captures, so tests target that instead; re-verify with
 *      `npm run codegen` if TC-001's card-count
 *      assertion starts failing.
 */

/**
 * Shared by every test below that starts from the charity-org list —
 * navigates there and returns its frameLocator. See the file header for
 * why each step looks the way it does.
 */
async function openCharityList(page) {
  await gotoWithWafRetry(page, '/');
  await pace(page);

  // The "نیکوکاری" iframe (key=ap_charity) makes its own separate request
  // to the site — confirmed 2026-08-13 that the WAF can independently
  // serve its "SBG Error" block page for *that* request even when the
  // outer page load already succeeded. There's no direct way to retry just
  // the iframe's navigation, so re-run gotoWithWafRetry (handles an outer
  // WAF block too, unlike a bare page.reload()) and re-open the menu.
  //
  // Checking for "SBG Error" *before* attempting the real click (an
  // earlier version of this loop) was a race: the iframe can still be
  // loading — neither the block page nor the real content up yet — when
  // that check runs, so it wrongly concluded "not blocked" and then waited
  // out the full click timeout for text that was never coming. Attempting
  // the real click first and only checking for a WAF block on failure
  // avoids the race, and only retries what's actually a WAF block instead
  // of masking a genuine failure.
  for (let attempt = 1; attempt <= IFRAME_WAF_MAX_ATTEMPTS; attempt++) {
    // Opening a menu/module gets its own explicit timeout (see
    // MENU_OPEN_TIMEOUT_MS in fixtures.js) rather than relying on the
    // ambient default, since it's been retuned independently before.
    await page.getByText('نیکوکاری', { exact: true }).first().click({ timeout: MENU_OPEN_TIMEOUT_MS });
    const charityFrame = page.frameLocator('iframe[src*="ap_charity"]');
    // The iframe's own content (carousel/slider etc.) needs a moment to
    // finish initializing — confirmed 2026-08-13 a click here can otherwise
    // get blocked by the landing-tab carousel's slider div still covering
    // the bottom nav right after the iframe "loads".
    await pace(page);

    try {
      // Confirmed 2026-08-13 via a failed run's accessibility snapshot: the
      // real label is "خیریه‌‌ها" with TWO consecutive ZWNJs (U+200C U+200C)
      // between خیریه/ها — likely a typo on the site's end, not one ZWNJ (a
      // normal compound-word separator) or a space (like the search
      // placeholder "جستجوی خیریه ها" uses for the same two words). `*`
      // (zero-or-more), not `?` (zero-or-one), so any number survives a
      // future typo fix or regression.
      await charityFrame.getByText(/^خیریه[\s‌]*ها$/).click({ timeout: MENU_OPEN_TIMEOUT_MS });
      await pace(page);
      return charityFrame;
    } catch (err) {
      const iframeWafBlocked = await charityFrame
        .getByText('SBG Error', { exact: false })
        .isVisible()
        .catch(() => false);
      if (!iframeWafBlocked || attempt === IFRAME_WAF_MAX_ATTEMPTS) throw err;
    }

    await gotoWithWafRetry(page, '/');
    await pace(page);
  }
}

test.describe('نیکوکاری', () => {
  test('TC-001: نمایش لیست کمپین‌های خیریه در صفحه اصلی', async ({ page }) => {
    const charityFrame = await openCharityList(page);

    await expect(charityFrame.getByPlaceholder('جستجوی خیریه ها')).toBeVisible();

    // No data-testid exists on these cards. The org name's own <p> class
    // drifted between two captures a day apart (css-1xmsbkt -> css-394cmt)
    // — NOT stable, don't target it. Every ancestor up through
    // `.css-1o1afb6` (the card wrapper) stayed identical both times, so
    // target that instead of the unstable leaf. Re-verify via
    // `npm run codegen` if this starts failing anyway.
    const charityCards = charityFrame.locator('.css-1o1afb6');
    await expect(charityCards.first()).toBeVisible();
    await expect(charityCards).not.toHaveCount(0);
  });

  test('TC-002: مشاهده جزئیات یک کمپین', async ({ page }) => {
    // Entry point confirmed live 2026-08-14 (dashboard steps picked this
    // one of the two candidates the file header flagged as ambiguous): from
    // "لیست خیریه‌ها", search a real org name and tap its card — lands on
    // that org's own detail page, which shows its bio *and* a list of its
    // campaigns (not a single stand-alone campaign page). "کلبه مهربانی" is
    // the same real org name TC-003 already uses for the search box.
    const charityFrame = await openCharityList(page);

    const ORG_NAME = 'کلبه مهربانی';
    await charityFrame.getByPlaceholder('جستجوی خیریه ها').fill(ORG_NAME);
    await pace(page);

    // Same card wrapper as TC-001 (.css-1o1afb6) — confirmed 2026-08-14 the
    // search narrows to exactly this one org.
    const charityCards = charityFrame.locator('.css-1o1afb6');
    await expect(charityCards.first()).toBeVisible();
    await charityCards.first().click();
    await pace(page);

    // توضیحات (description) — the org's own bio text, static content (not
    // per-campaign numbers that drift), so a partial text match is a safe,
    // stable anchor. Confirmed live 2026-08-14.
    await expect(charityFrame.getByText(/موسسه خیریه کلبه مهربانی/)).toBeVisible();

    // هدف مالی / مبلغ جمع‌آوری‌شده / تاریخ پایان — this page shows all
    // three per-campaign rather than as single top-level figures: each
    // campaign card has a funding-progress bar (native `role="progressbar"`
    // — an ARIA attribute, stable regardless of Emotion's css-hash churn,
    // unlike the leaf classes the file header already flags as unstable),
    // a "ریال"-denominated target amount next to it (هدف مالی — the
    // progress % against that target stands in for مبلغ جمع‌آوری‌شده, since
    // no separate raised-amount figure is shown), and either a
    // days-remaining countdown or a "موفق" (completed) status in place of
    // an explicit end date. Confirmed live 2026-08-14 (e.g. "۳۹ روز مانده"
    // / "۵۸٪" / "60,000,000,000 ریال" for the one still-active campaign
    // seen, "موفق" for completed ones) — don't assert exact numbers, they're
    // live production data.
    await expect(charityFrame.locator('[role="progressbar"]').first()).toBeVisible();
    await expect(charityFrame.getByText(/ریال/).first()).toBeVisible();
    await expect(charityFrame.getByText(/روز مانده|موفق/).first()).toBeVisible();
  });

  test.fixme('TC-003: جستجوی کمپین بر اساس نام', async ({ page }) => {
    // openCharityList() lands on the right page and its search box's real
    // selector is confirmed (placeholder "جستجوی خیریه ها", e.g. "کلبه
    // مهربانی" is a real org name to search for) — what's NOT verified yet
    // is the live-filter behavior itself (debounce timing, whether Enter
    // is required, whether results reuse the same `.css-1o1afb6` card
    // wrapper — see TC-001).
    // ۱. openCharityList(page) → پر کردن جستجو (placeholder «جستجوی خیریه
    //    ها») با نام یک خیریه واقعی (مثلاً «کلبه مهربانی»)
    // ۲. بررسی این‌که فقط خیریه‌های منطبق (.css-1o1afb6) نمایش داده می‌شوند
  });

  test.fixme('TC-004: فیلتر کمپین‌ها بر اساس وضعیت و دسته‌بندی', async ({ page }) => {
    // openCharityList() + real filter-chip labels confirmed 2026-08-12:
    // همه (default) / کودکان و ایتام / بیماران خاص / اطعام. Chip selector
    // itself (charityFrame.getByText(<label>, { exact: true })) and
    // post-click list-update behavior not yet verified.
    // ۱. openCharityList(page) → انتخاب یکی از چیپ‌های «کودکان و ایتام» /
    //    «بیماران خاص» / «اطعام»
    // ۲. بررسی به‌روزرسانی صحیح لیست نسبت به حالت «همه»
  });

  test.fixme('TC-005: انتخاب مبلغ اهدا (پیش‌فرض یا دلخواه)', async ({ page }) => {
    // Entry points confirmed 2026-08-12 (see file header): "صدقه (همدلی
    // سریع و تصادفی)" or "همدلی خودکار و مستمر" on the "خیریه" landing tab
    // (charityFrame after clicking "نیکوکاری", before the "خیریه‌ها" tab).
    // The amount-selection screen past either button is unexplored.
    // ۱. ورود از طریق «صدقه (همدلی سریع و تصادفی)» یا یک کمپین مشخص
    // ۲. انتخاب یکی از مبالغ پیشنهادی، یا وارد کردن مبلغ دلخواه
    // ۳. بررسی ثبت صحیح مبلغ در مرحله بعد
  });

  test.fixme('TC-006: اهدای کمک با کیف پول داخل اپ', async ({ page }) => {
    // نیازمند لاگین و موجودی کافی — قبل از اجرا اکانت تست تنظیم شود.
    // Entry point confirmed (see TC-005); everything past amount selection
    // is unexplored — didn't want to trigger a real payment while scouting.
    // ۱. انتخاب مبلغ
    // ۲. انتخاب روش پرداخت کیف پول
    // ۳. تأیید نهایی پرداخت
    // ۴. بررسی کسر مبلغ و ثبت موفق اهدا
  });

  test.fixme('TC-007: اهدای کمک با درگاه بانکی', async ({ page }) => {
    // نکته: پرداخت واقعی بانکی نباید در تست خودکار Regression تکمیل شود؛
    // تا مرحله ورود به درگاه تست و mock/sandbox درگاه (در صورت وجود) پیش بروید.
    // ۱. انتخاب مبلغ
    // ۲. انتخاب پرداخت آنلاین
    // ۳. بررسی هدایت صحیح به درگاه
  });

  test.fixme('TC-008: پیام خطا هنگام موجودی ناکافی کیف پول', async ({ page }) => {
    // ۱. انتخاب مبلغی بیشتر از موجودی کیف پول (اکانت تست با موجودی کم)
    // ۲. تلاش برای پرداخت با کیف پول
    // ۳. بررسی نمایش پیام خطای واضح و عدم انجام پرداخت
  });

  test.fixme('TC-009: اهدای ناشناس (Anonymous)', async ({ page }) => {
    // No "anonymous" toggle observed yet on the landing tab or either
    // donation entry point — likely surfaces later in the flow, unexplored.
    // ۱. فعال‌کردن گزینه «ناشناس»
    // ۲. تکمیل فرآیند اهدا
    // ۳. بررسی عدم نمایش نام کاربر در کمپین/رسید عمومی
  });

  test.fixme('TC-010: مشاهده تاریخچه اهداهای کاربر', async ({ page }) => {
    // نیازمند اکانت تست با حداقل یک اهدای قبلی.
    // ۱. مراجعه به بخش «اهداهای من»
    // ۲. بررسی صحت لیست (تاریخ، مبلغ، کمپین)
  });

  test.fixme('TC-011: دریافت رسید اهدا', async ({ page }) => {
    // ۱. پس از یک اهدای موفق، ورود به صفحه رسید
    // ۲. دریافت/دانلود رسید و بررسی صحت اطلاعات
  });

  test.fixme('TC-012: تنظیم اهدای مستمر (ماهانه)', async ({ page }) => {
    // ۱. فعال‌کردن گزینه «اهدای ماهانه»
    // ۲. تأیید مبلغ و روش پرداخت
    // ۳. بررسی ثبت صحیح در تاریخچه
  });

  test.fixme('TC-013: لغو اهدای مستمر فعال', async ({ page }) => {
    // نیازمند اکانت تست با یک اهدای مستمر از پیش فعال.
    // ۱. مراجعه به تنظیمات اهدای مستمر
    // ۲. انتخاب «لغو» و بررسی توقف پرداخت بعدی
  });

  test.fixme('TC-014: به‌روزرسانی نوار پیشرفت کمپین پس از اهدا', async ({ page }) => {
    // ۱. ثبت مبلغ/درصد پیشرفت کمپین قبل از اهدا
    // ۲. انجام یک اهدای موفق
    // ۳. بررسی به‌روزرسانی نوار پیشرفت بدون نیاز به رفرش دستی
  });

  test('TC-015: رفتار در حالت آفلاین هنگام اهدا (PWA)', async ({ page, context }) => {
    await gotoWithWafRetry(page, '/');
    await pace(page);
    await context.setOffline(true);

    // TODO: confirm real selector for the donate action once reachable.
    // Expectation: a clear offline message appears and the app does not crash
    // or submit a partial payment.
    await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
    // No explicit timeout here — inherits the 60s default from
    // playwright.config.js's `expect.timeout`, same as every other action.
    const offlineIndicator = page.getByText(/اتصال|آفلاین|offline/i);
    await expect(offlineIndicator).toBeVisible();

    await context.setOffline(false);
  });
});
