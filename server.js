'use strict';

const express = require('express');
const puppeteer = require('puppeteer');

// ---------------------------------------------------------------- config
const PORT = process.env.PORT || 3000;
const API_KEY = process.env.API_KEY || '';                       // optional
const TARGET_URL = 'https://www.midasbuy.com/midasbuy/us/buy/pubgm'; // same as original app.js
const JOB_TIMEOUT_MS = Number(process.env.JOB_TIMEOUT_MS) || 100000; // hard cap per lookup
const RESPONSE_TIMEOUT_MS = 15000;                                   // wait for getCharac after OK
const MAX_QUEUE = Number(process.env.MAX_QUEUE) || 10;
const RECYCLE_BROWSER_AFTER = 100;                                   // jobs
const CACHE_OK_MS = 24 * 60 * 60 * 1000;
const CACHE_NOT_FOUND_MS = 5 * 60 * 1000;
const CACHE_MAX = 5000;
const BLOCK_ASSETS = process.env.BLOCK_ASSETS === '1';               // set to 1 to block images/fonts/media

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- selectors
// Taken from the original app.js; hashed suffixes replaced with [class*=...] so
// they survive Midasbuy redeploys.
const SEL = {
  cookie: ['[class*="PopCookie_btn_wrap_block"] > div:nth-child(1)'],
  adClose: [
    '[class*="PatFacePopWrapper_close-btn"]',
    '[class*="PopGetPoints_close"]',
  ],
  idButton: [
    '[class*="UserTabBox_user_head"] > span',
    '[class*="UserTabBox_user_head"]',
    '[class*="UserTabBox_switch_btn"]',
    '[class*="user_head"]',
  ],
  idInput: [
    '[class*="BindLoginPop_login_channel_box"] input[type="text"]',
    '[class*="BindLoginPop_login_channel_box"] input',
    '[class*="BindLoginPop"] input[type="text"]',
    'input[type="text"]',
    'input[type="tel"]',
    'input[inputmode="numeric"]',
  ],
  okButton: [
    '[class*="BindLoginPop_btn_wrap"] > div > div',
    '[class*="BindLoginPop_btn_wrap"] > div',
    '[class*="BindLoginPop_btn_wrap"] div',
  ],
};

// ---------------------------------------------------------------- from original app.js
function decodePlayerName(encodedName) {
  try {
    return decodeURIComponent(encodedName);
  } catch (error) {
    console.error('Error decoding player name:', error);
    return encodedName;
  }
}

// ---------------------------------------------------------------- browser (shared)
let browserPromise = null;
let jobsDone = 0;

function getBrowser() {
  if (!browserPromise) {
    browserPromise = puppeteer
      .launch({
        headless: true,
        executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu',
        ],
      })
      .then((b) => {
        b.on('disconnected', () => {
          browserPromise = null;
        });
        return b;
      })
      .catch((e) => {
        browserPromise = null;
        throw e;
      });
  }
  return browserPromise;
}

async function recycleBrowserIfNeeded() {
  if (jobsDone < RECYCLE_BROWSER_AFTER || !browserPromise) return;
  const p = browserPromise;
  browserPromise = null;
  jobsDone = 0;
  try {
    (await p).close();
  } catch (_) {}
}

// ---------------------------------------------------------------- page helpers
async function findFirst(page, selectors, timeout) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    for (const s of selectors) {
      const h = await page.$(s).catch(() => null);
      if (h) return h;
    }
    await sleep(250);
  }
  return null;
}

async function safeClick(page, handle) {
  try {
    await handle.click();
  } catch (_) {
    await page.evaluate((el) => el.click(), handle);
  }
}

async function acceptCookies(page) {
  const btn = await findFirst(page, SEL.cookie, 2500);
  if (btn) {
    await safeClick(page, btn).catch(() => {});
    await sleep(500);
  }
}

async function closeAds(page) {
  for (const s of SEL.adClose) {
    const btn = await page.$(s).catch(() => null);
    if (btn) {
      await safeClick(page, btn).catch(() => {});
      await sleep(400);
    }
  }
}


async function findByText(page, texts) {
  const handle = await page.evaluateHandle((texts) => {
    const want = texts.map((t) => t.toLowerCase());
    const vis = (el) => {
      const r = el.getBoundingClientRect();
      const st = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
    };
    let best = null;
    for (const el of document.querySelectorAll('div,span,button,a,p,li')) {
      const t = (el.innerText || '').trim().toLowerCase();
      if (want.includes(t) && vis(el)) {
        if (!best || el.querySelectorAll('*').length < best.querySelectorAll('*').length) best = el;
      }
    }
    return best;
  }, texts);
  const el = handle.asElement();
  if (!el) {
    await handle.dispose().catch(() => {});
    return null;
  }
  return el;
}

// Try CSS selectors first, then visible elements whose text matches.
async function findAny(page, selectors, texts, timeout) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    for (const s of selectors) {
      const h = await page.$(s).catch(() => null);
      if (h) return h;
    }
    if (texts && texts.length) {
      const h = await findByText(page, texts).catch(() => null);
      if (h) return h;
    }
    await sleep(300);
  }
  return null;
}

async function diag(page, label) {
  const info = await page
    .evaluate(() => {
      const out = [];
      const q = '[class*="User"],[class*="Login"],[class*="Bind"],[class*="Sign"],[class*="Pop"],input,button';
      for (const el of document.querySelectorAll(q)) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        out.push(
          el.tagName.toLowerCase() + '.' + String(el.className).slice(0, 80) + ' | ' +
            (el.innerText || '').trim().slice(0, 30).replace(/\s+/g, ' ')
        );
        if (out.length >= 30) break;
      }
      return { title: document.title, url: location.href, els: out };
    })
    .catch(() => ({}));
  return label + ' ' + JSON.stringify(info);
}

// ---------------------------------------------------------------- the real lookup
// Returns { status: 'ok', nickname } | { status: 'not_found' }; throws on technical failure.
async function lookup(uid, ctx) {
  const browser = await getBrowser();
  const page = await browser.newPage();
  ctx.page = page;

  try {
    await page.setViewport({ width: 1366, height: 768 });
    const ua = (await browser.userAgent()).replace('HeadlessChrome', 'Chrome');
    await page.setUserAgent(ua);

    if (BLOCK_ASSETS) {
      await page.setRequestInterception(true);
      page.on('request', (req) => {
        const t = req.resourceType();
        if (t === 'image' || t === 'media' || t === 'font') req.abort().catch(() => {});
        else req.continue().catch(() => {});
      });
    }

    // Watch the site's own getCharac call (same as original app.js).
    let capturing = false;
    let settle;
    const getCharacResult = new Promise((resolve) => (settle = resolve));
    page.on('response', async (response) => {
      if (!capturing || !response.url().includes('getCharac')) return;
      try {
        const data = JSON.parse(await response.text());
        settle(data);
      } catch (_) {}
    });

    await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded', timeout: 40000 });

    // cookie popup ("CONFIRM")
    const ck = await findAny(page, SEL.cookie, ['confirm'], 6000);
    if (ck) {
      await safeClick(page, ck).catch(() => {});
      await sleep(600);
    }
    await closeAds(page);

    // open the "enter Player ID" dialog (user head / sign in)
    const idBtn = await findAny(page, SEL.idButton, ['sign in', 'log in', 'login'], 30000);
    if (!idBtn) throw new Error(await diag(page, 'ID_BUTTON_NOT_FOUND'));
    await safeClick(page, idBtn);

    const input = await findAny(page, SEL.idInput, [], 15000);
    if (!input) throw new Error(await diag(page, 'ID_INPUT_NOT_FOUND'));

    // clear whatever is in the field, then type the UID
    await input.click({ clickCount: 3 }).catch(() => {});
    await page.keyboard.down('Control');
    await page.keyboard.press('KeyA');
    await page.keyboard.up('Control');
    await page.keyboard.press('Backspace');
    await page.evaluate((el) => {
      if (el.value) {
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        set.call(el, '');
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }, input);
    await input.type(uid, { delay: 20 });

    const ok = await findAny(page, SEL.okButton, ['ok', 'confirm', 'login', 'log in'], 8000);
    capturing = true;
    if (ok) await safeClick(page, ok);
    else await page.keyboard.press('Enter');

    const data = await Promise.race([
      getCharacResult,
      sleep(RESPONSE_TIMEOUT_MS).then(() => null),
    ]);
    if (!data) throw new Error('GETCHARAC_TIMEOUT');

    if (data.ret === 0 && data.info && data.info.charac_name) {
      return { status: 'ok', nickname: decodePlayerName(data.info.charac_name) };
    }
    return { status: 'not_found' };
  } finally {
    await page.close().catch(() => {});
    ctx.page = null;
  }
}

// ---------------------------------------------------------------- queue: one Puppeteer job at a time
let tail = Promise.resolve();
let pending = 0;

function enqueue(task) {
  if (pending >= MAX_QUEUE) return Promise.reject(new Error('QUEUE_FULL'));
  pending++;
  const run = tail.then(task);
  tail = run.catch(() => {});
  return run.finally(() => {
    pending--;
  });
}

function runLookup(uid) {
  return enqueue(async () => {
    const ctx = { page: null };
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        if (ctx.page) ctx.page.close().catch(() => {});
        reject(new Error('JOB_TIMEOUT'));
      }, JOB_TIMEOUT_MS);
    });
    try {
      return await Promise.race([lookup(uid, ctx), timeout]);
    } finally {
      clearTimeout(timer);
      jobsDone++;
      await recycleBrowserIfNeeded();
    }
  });
}

// ---------------------------------------------------------------- cache + de-dup
const cache = new Map();
const inflight = new Map();

function cacheGet(uid) {
  const c = cache.get(uid);
  if (!c) return null;
  if (c.exp < Date.now()) {
    cache.delete(uid);
    return null;
  }
  return c.value;
}

function cacheSet(uid, value) {
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(uid, {
    value,
    exp: Date.now() + (value.status === 'ok' ? CACHE_OK_MS : CACHE_NOT_FOUND_MS),
  });
}

async function resolveUid(uid) {
  const cached = cacheGet(uid);
  if (cached) return cached;
  if (inflight.has(uid)) return inflight.get(uid);
  const p = runLookup(uid)
    .then((r) => {
      cacheSet(uid, r);
      return r;
    })
    .finally(() => inflight.delete(uid));
  inflight.set(uid, p);
  return p;
}

// ---------------------------------------------------------------- http
const app = express();
app.disable('x-powered-by');

app.get('/health', (_req, res) => res.json({ ok: true }));

app.get('/player/:uid', async (req, res) => {
  if (API_KEY && (req.query.key || req.get('x-api-key')) !== API_KEY) {
    return res.status(401).json({ success: false, error: 'UNAUTHORIZED' });
  }

  const uid = req.params.uid;
  if (!/^\d{5,15}$/.test(uid)) {
    return res.status(400).json({ success: false, error: 'INVALID_UID' });
  }

  try {
    const r = await resolveUid(uid);
    if (r.status === 'ok') {
      return res.json({ success: true, uid, nickname: r.nickname });
    }
    return res.status(404).json({ success: false, error: 'PLAYER_NOT_FOUND' });
  } catch (err) {
    console.error(`[${uid}] lookup failed:`, err.message);
    return res.status(503).json({ success: false, error: 'SERVICE_ERROR' });
  }
});

// Temporary: shows what the server sees when it opens Midasbuy (screenshot).
app.get('/debug', async (req, res) => {
  if (API_KEY && (req.query.key || req.get('x-api-key')) !== API_KEY) {
    return res.status(401).json({ success: false, error: 'UNAUTHORIZED' });
  }
  try {
    const png = await enqueue(async () => {
      const browser = await getBrowser();
      const page = await browser.newPage();
      try {
        await page.setViewport({ width: 1366, height: 768 });
        const ua = (await browser.userAgent()).replace('HeadlessChrome', 'Chrome');
        await page.setUserAgent(ua);
        await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded', timeout: 40000 }).catch(() => {});
        await sleep(15000);
        return await page.screenshot({ type: 'png' });
      } finally {
        await page.close().catch(() => {});
      }
    });
    res.set('Content-Type', 'image/png').send(Buffer.from(png));
  } catch (err) {
    console.error('debug failed:', err.message);
    res.status(503).json({ success: false, error: 'SERVICE_ERROR' });
  }
});

app.use((_req, res) => res.status(404).json({ success: false, error: 'NOT_FOUND' }));

const server = app.listen(PORT, () => {
  console.log(`PUBG nickname API listening on :${PORT}`);
  getBrowser().catch((e) => console.error('Browser warm-up failed:', e.message));
});

async function shutdown() {
  server.close();
  if (browserPromise) {
    try {
      (await browserPromise).close();
    } catch (_) {}
  }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
