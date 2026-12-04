#!/usr/bin/env node
// dw: Dreamina web driver. Image and video generation on dreamina.capcut.com through a headless Chrome that keeps
// the account holder's own sign-in, so a plan that only works on the web page can be used from scripts. Agents never
// drive the page: they submit a job file to a queue and read the result. See README.md and AGENTS.md.
const HELP = `dw - Dreamina web driver (image: GPT Image 2.5, video: Seedance 2.0) through a headless browser

Setup once per machine (README.md, "Setup"):
  dw doctor                      check node, config, Chrome, Playwright, profile, queue, service, sign-in and plan
  dw signin                      open the one visible window for the person to sign in (waits at most 10 min)

Service (one copy per machine, runs in the background, headless):
  dw serve [--dry-run]           start the service: headless Chrome up, queue worked one job at a time
  dw stop                        ask the service to stop after the running job (closes its browser)
  dw status [<id>]               service health, or one job's state and result

Jobs (what agents do):
  dw submit <job.json> [--dry-run]   put a job in the queue, print its id (--dry-run: print the settings it would use)
  dw wait <id> [--timeout <s>]       wait for a job; exit 0 done, 1 failed, 2 timed out (default 1800 s)
  dw image --prompt-file p.txt [--ref a.png ...] [--model gpt_image_2.5|gpt_image_2.5_sunburst]
           [--ratio 16:9] [--resolution 1K] [--quality medium] [--count 1] [--unlimited on|off] --out <dir>
  dw video --prompt-file p.txt [--ref-video v.mp4 ...] [--ref-image i.png ...] [--model seedance_2.0]
           [--duration 5] [--ratio 16:9] [--resolution 720P] [--unlimited on|off] --out <dir>
           (image and video = submit + wait, then copy the outputs to --out)

Job file: {"kind":"image"|"video", "prompt":"..." or "prompt_file":"p.txt", "model":"...",
           "refs":[...] (image) | "ref_videos":[...], "ref_images":[...] (video),
           "ratio","resolution","quality","duration","count","unlimited":true}
Unset settings come from service.json; --duration N sets the slider to exactly N seconds.
Free check: with unlimited true (default), just before Generate the page must show the Unlimited switch on and price 0
for that job; otherwise nothing is submitted and the job fails with reason not_free, the price read and not_free.png.
With "unlimited": false the check is skipped and credits are spent.
Outputs: <queue_dir>/outbox/<id>/ with the files and result.json. Machine settings: config/local.json.`;

const fs = require('fs');
const path = require('path');
const os = require('os');
const cp = require('child_process');
const crypto = require('crypto');

const ROOT = __dirname;
const SEL = JSON.parse(fs.readFileSync(path.join(ROOT, 'selectors.json'), 'utf8'));
const SVC = JSON.parse(fs.readFileSync(path.join(ROOT, 'service.json'), 'utf8'));
const IS_WSL = /microsoft/i.test(fs.existsSync('/proc/version') ? fs.readFileSync('/proc/version', 'utf8') : '');
const WIN_CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

// Machine settings: config/local.json (keys explained in config/local.example.json). Every key has a default.
function defaultChrome() {
  if (process.platform === 'win32') return WIN_CHROME;
  if (process.platform === 'darwin') return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (IS_WSL && fs.existsSync('/mnt/c/Program Files/Google/Chrome/Application/chrome.exe')) return WIN_CHROME;
  return ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(f => fs.existsSync(f)) || '/usr/bin/google-chrome';
}
function windowsLocalAppData() {
  try { return cp.execFileSync('cmd.exe', ['/c', 'echo %LOCALAPPDATA%'], { stdio: ['ignore', 'pipe', 'ignore'], cwd: '/mnt/c' }).toString().trim(); } catch { return null; }
}
function loadLocal() {
  const f = path.join(ROOT, 'config', 'local.json');
  const raw = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {};
  const c = raw.dreamina_web || raw;
  const chrome_path = c.chrome_path || defaultChrome();
  const launch = c.launch || (IS_WSL && /^[A-Za-z]:\\/.test(chrome_path) ? 'wsl-windows' : 'native');
  let profile_dir = c.profile_dir;
  if (!profile_dir) {
    if (launch === 'wsl-windows') { const la = windowsLocalAppData(); profile_dir = la ? `${la}\\dreamina-web-driver\\chrome-profile` : 'C:\\dreamina-web-driver\\chrome-profile'; }
    else if (process.platform === 'win32') profile_dir = path.join(process.env.LOCALAPPDATA || os.homedir(), 'dreamina-web-driver', 'chrome-profile');
    else profile_dir = path.join(os.homedir(), '.cache', 'dreamina-web-driver', 'chrome-profile');
  }
  return {
    file: f, exists: fs.existsSync(f), chrome_path, launch, profile_dir,
    port: Number(c.port || 9333),
    queue_dir: c.queue_dir ? path.resolve(ROOT, c.queue_dir) : path.join(ROOT, 'var', 'queue'),
    accept_upload_acknowledgment: c.accept_upload_acknowledgment === true,
  };
}
const L = loadLocal();
const Q = {
  root: L.queue_dir, inbox: path.join(L.queue_dir, 'inbox'), running: path.join(L.queue_dir, 'running'),
  outbox: path.join(L.queue_dir, 'outbox'), done: path.join(L.queue_dir, 'done'), failed: path.join(L.queue_dir, 'failed'),
  health: path.join(L.queue_dir, 'health.json'), browser: path.join(L.queue_dir, 'browser.json'), lock: path.join(L.queue_dir, 'serve.lock'), stop: path.join(L.queue_dir, 'stop'),
};
const CDP = `http://localhost:${L.port}`;
let PW;
function playwright() {
  if (PW) return PW;
  for (const m of [process.env.DW_PLAYWRIGHT, 'playwright-core', 'playwright'].filter(Boolean)) {
    try { PW = require(m); return PW; } catch {}
  }
  throw new Error(`Playwright not found: run npm install in ${ROOT}, or set DW_PLAYWRIGHT to the folder of an existing playwright or playwright-core install`);
}

// ---------- small helpers ----------
function parseArgs(argv) {
  const a = { _: [], ref: [], 'ref-video': [], 'ref-image': [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!k.startsWith('--')) { a._.push(k); continue; }
    const key = k.slice(2);
    if (['dry-run', 'help'].includes(key)) { a[key] = true; continue; }
    const v = argv[++i];
    if (Array.isArray(a[key])) a[key].push(v); else a[key] = v;
  }
  return a;
}
const now = () => new Date().toISOString();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
function writeJson(f, o) { const t = f + '.tmp' + process.pid; fs.writeFileSync(t, JSON.stringify(o, null, 2)); fs.renameSync(t, f); }
const pidAlive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sha1 = f => crypto.createHash('sha1').update(fs.readFileSync(f)).digest('hex');
function ensureQueue() { for (const d of [Q.inbox, Q.running, Q.outbox, Q.done, Q.failed]) fs.mkdirSync(d, { recursive: true }); }
async function cdpVersion() {
  try { const r = await fetch(`${CDP}/json/version`, { signal: AbortSignal.timeout(3000) }); return await r.json(); } catch { return null; }
}
// Ownership of the browser on the port. dw records the browser it starts (its DevTools id from /json/version) in
// <queue_dir>/browser.json and drives, closes or attaches to a browser only when the id matches: anything else on the
// port (another tool's Chrome, the person's own browser) is never touched. The check is one read of /json/version.
class ForeignBrowser extends Error {}
const wsPath = v => { try { return new URL(v.webSocketDebuggerUrl).pathname; } catch { return null; } };
function isOwn(v) { const m = readJson(Q.browser); return !!(v && m && m.port === L.port && m.ws_path && m.ws_path === wsPath(v)); }
const FOREIGN = () => `a browser that dw did not start answers on port ${L.port}; dw will not drive, close or attach to it. If it is this tool's own Chrome left from an older run, close it; otherwise set a free port in config/local.json`;
class JobError extends Error { constructor(msg, { retry = false, next = '', reason = null, price = null } = {}) { super(msg); this.retry = retry; this.next = next; this.reason = reason; this.price = price; } }

// ---------- the browser ----------
function chromeArgs(headless, url) {
  return [
    ...(headless ? ['--headless=new'] : []),
    `--user-data-dir=${L.profile_dir}`, `--remote-debugging-port=${L.port}`, `--window-size=${SVC.window_size}`,
    '--no-first-run', '--no-default-browser-check', '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', url || 'about:blank',
  ];
}
async function startChrome(headless, url) {
  if (await cdpVersion()) throw new ForeignBrowser(FOREIGN());
  const args = chromeArgs(headless, url);
  if (L.launch === 'wsl-windows') {
    const list = args.map(x => `'${x.replace(/'/g, "''")}'`).join(',');
    cp.execFileSync('powershell.exe', ['-NoProfile', '-Command',
      `Start-Process -FilePath '${L.chrome_path}' ${headless ? '-WindowStyle Hidden ' : ''}-ArgumentList ${list}`], { stdio: 'ignore' });
  } else {
    cp.spawn(L.chrome_path, args, { detached: true, stdio: 'ignore' }).unref();
  }
  for (let i = 0; i < 40; i++) {
    const v = await cdpVersion();
    if (v) { ensureQueue(); writeJson(Q.browser, { port: L.port, ws_path: wsPath(v), profile_dir: L.profile_dir, started: now() }); return true; }
    await sleep(500);
  }
  throw new Error(`Chrome did not answer on port ${L.port} within 20 s (path ${L.chrome_path}, launch ${L.launch})`);
}
async function closeChrome() {
  const v = await cdpVersion(); if (!v) return;
  if (!isOwn(v)) throw new ForeignBrowser(FOREIGN());
  try {
    const ws = new WebSocket(v.webSocketDebuggerUrl);
    await new Promise(res => { ws.onopen = () => { ws.send(JSON.stringify({ id: 1, method: 'Browser.close' })); setTimeout(res, 500); }; ws.onerror = res; setTimeout(res, 3000); });
  } catch {}
  for (let i = 0; i < 20 && await cdpVersion(); i++) await sleep(500);
}
// Connect, with one page for the driver. In headless the browser's own user agent says "HeadlessChrome";
// the page is given the ordinary Chrome agent of the same version.
async function connect() {
  const v = await cdpVersion(); if (!v) throw new Error('no browser on port ' + L.port);
  if (!isOwn(v)) throw new ForeignBrowser(FOREIGN());
  const browser = await playwright().chromium.connectOverCDP(CDP, { timeout: 30000 });
  const ctx = browser.contexts()[0];
  const page = ctx.pages().find(p => { try { return new URL(p.url()).hostname === SEL.host; } catch { return false; } }) || ctx.pages()[0] || await ctx.newPage();
  const ua = (v['User-Agent'] || '').replace('HeadlessChrome', 'Chrome');
  if (ua) { const s = await ctx.newCDPSession(page); await s.send('Emulation.setUserAgentOverride', { userAgent: ua }); }
  return { browser, ctx, page, headless: /Headless/.test(v['User-Agent'] || '') };
}
async function isSignedIn(page) {
  return await page.evaluate(([sIn, sOut]) => {
    if (document.body && document.body.innerText.includes(sOut)) return false;
    return !!document.querySelector(sIn);
  }, [SEL.signed_in, SEL.signed_out_text]).catch(() => false);
}
async function openHome(page, kind) {
  await page.goto(`${SEL.home}?type=${kind || 'image'}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.locator(SEL.generator).first().waitFor({ timeout: 30000 });
  for (let i = 0; i < 12; i++) { if (await isSignedIn(page)) return true; await sleep(1500); }
  return false;
}

// ---------- one job on the page ----------
function settingsFor(job) {
  const d = SVC.defaults[job.kind];
  const unlimited = job.unlimited !== undefined ? !!job.unlimited : d.unlimited;
  const tier = unlimited ? d.unlimited_settings : d.credit_settings;
  const s = { model_key: job.model || d.model, ratio: job.ratio || d.ratio, unlimited };
  s.model = SEL.models[s.model_key] || s.model_key;
  s.resolution = String(job.resolution || tier.resolution).toUpperCase();
  if (job.kind === 'image') {
    const q = String(job.quality || tier.quality).toLowerCase(); s.quality = q[0].toUpperCase() + q.slice(1);
    s.count = Number(job.count || d.count);
  } else {
    s.duration = String(job.duration || d.duration).replace(/s$/, '') + 's';
  }
  return s;
}
async function pickModel(page, label) {
  const gen = page.locator(SEL.generator).first();
  const cur = (await gen.locator(SEL.model_button).first().innerText()).trim();
  if (cur === label) return;
  await gen.locator(SEL.model_button).first().click();
  const pop = page.locator('.lv-trigger').filter({ has: page.getByPlaceholder(SEL.model_search_placeholder) }).last();
  await pop.waitFor({ timeout: 10000 });
  await pop.getByPlaceholder(SEL.model_search_placeholder).fill(label);
  await sleep(1000);
  const opt = pop.getByText(label, { exact: true }).first();
  if (!(await opt.count())) throw new JobError(`model "${label}" is not in the page's list`, { next: 'check the model name against the page (dw doctor shows the plan)' });
  await opt.click(); await sleep(1200);
  const nowLbl = (await gen.locator(SEL.model_button).first().innerText()).trim();
  if (nowLbl !== label) throw new JobError(`model "${label}" not selected (page shows "${nowLbl}")`, { retry: true });
}
async function setOptions(page, items) {
  const gen = page.locator(SEL.generator).first();
  const btn = gen.locator('button').filter({ visible: true }).filter({ hasText: new RegExp(SEL.settings_button_text) }).first();
  if (!(await btn.count())) throw new JobError('the settings button (ratio and resolution) was not found; selectors.json settings_button_text no longer matches the page', { next: 'compare settings_button_text with the button text on the page' });
  const shown = (await btn.innerText()).replace(/\s+/g, ' ').split(' ');
  items = items.filter(([, v]) => v != null && !shown.includes(String(v)));
  if (!items.length) return;
  await btn.click();
  const pop = page.locator(SEL.popover).filter({ visible: true }).filter({ hasText: items[0][0] }).last();
  await pop.waitFor({ timeout: 10000 });
  for (const [section, v] of items) {
    const el = pop.getByText(String(v), { exact: true }).first();
    if (!(await el.count())) throw new JobError(`${section} "${v}" is not offered by the page for this model`, { next: 'use a value the page offers' });
    await el.click(); await sleep(400);
  }
  await page.keyboard.press('Escape'); await sleep(500);
}
async function setDuration(page, want) {
  // Duration is its own button ("14s"); it opens a popover with a slider (role slider, label Duration), set by arrow keys.
  const gen = page.locator(SEL.generator).first();
  const b = gen.locator('button').filter({ visible: true }).filter({ hasText: new RegExp(SEL.duration_button_text) }).first();
  if (!(await b.count()) || (await b.innerText()).trim() === want) return;
  const n = Number(want.replace(/s$/, ''));
  const pop = page.locator(SEL.duration_popover).filter({ hasText: SEL.duration_popover_text }).last();
  if (!(await pop.isVisible().catch(() => false))) { await b.click(); await sleep(1000); }
  const h = pop.locator(SEL.duration_slider).first();
  if (!(await h.count())) throw new JobError('the duration control was not found', { retry: true });
  const min = Number(await pop.locator('[role="spinbutton"]').first().getAttribute('aria-valuemin').catch(() => 0)) || 0;
  const max = Number(await h.getAttribute('aria-valuemax'));
  if (n < min || n > max) throw new JobError(`duration ${want} is outside the page's ${min}s to ${max}s`, { next: `use ${min} to ${max} seconds` });
  await h.focus();
  for (let i = 0; i < 40; i++) {
    const v = Number(await h.getAttribute('aria-valuenow'));
    if (v === n) break;
    await page.keyboard.press(v > n ? 'ArrowLeft' : 'ArrowRight'); await sleep(150);
  }
  await page.keyboard.press('Escape'); await sleep(800);
  const shown = (await b.innerText()).trim();
  if (shown !== want) throw new JobError(`duration not set (page shows ${shown})`, { retry: true });
}
// The price at the right of the generator's toolbar reads "<now> <struck>" (e.g. "0 85") or "<now>".
async function readPrice(page) {
  const gen = page.locator(SEL.generator).first();
  const sw = gen.locator(SEL.unlimited_switch).filter({ visible: true }).first();
  const shown = (await sw.count()) > 0;
  const on = shown && (await sw.getAttribute('aria-checked')) === 'true';
  const tail = (await gen.innerText()).replace(/\s+/g, ' ').trim().match(/(\d+)(?: (\d+))?$/);
  return { switch_shown: shown, switch_on: on, now: tail ? Number(tail[1]) : null, struck: tail && tail[2] ? Number(tail[2]) : null, text: tail ? tail[0] : '' };
}
async function setUnlimited(page, want) {
  const sw = page.locator(SEL.generator).first().locator(SEL.unlimited_switch).filter({ visible: true }).first();
  if (!(await sw.count())) return { offered: false, on: false };
  const isOn = async () => (await sw.getAttribute('aria-checked')) === 'true';
  if ((await isOn()) !== want) { await sw.click(); await sleep(1200); }
  return { offered: true, on: await isOn() };
}
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm' };
async function addFiles(page, files) {
  // Image mode has a file input in the generator. Video mode's "+" box (label "Reference") opens the browser's
  // file-system picker, which a driver cannot answer, so the files are dropped on the box as a drag-and-drop
  // (measured 2026-12-03: the page takes the drop and shows the reference).
  if (!files.length) return;
  const gen = page.locator(SEL.generator).first();
  const input = gen.locator(SEL.file_input);
  if (await input.count()) await input.last().setInputFiles(files);
  else {
    const target = gen.locator(SEL.upload_area).first();
    if (!(await target.count())) throw new JobError('the reference box was not found', { next: 'fix upload_area in selectors.json' });
    const payload = files.map(f => ({ name: path.basename(f), type: MIME[path.extname(f).toLowerCase()] || 'application/octet-stream', b64: fs.readFileSync(f).toString('base64') }));
    const dt = await page.evaluateHandle(list => {
      const d = new DataTransfer();
      for (const x of list) { const bin = atob(x.b64); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); d.items.add(new File([u], x.name, { type: x.type })); }
      return d;
    }, payload);
    for (const ev of ['dragenter', 'dragover', 'drop']) await target.dispatchEvent(ev, { dataTransfer: dt });
  }
  await sleep(5000 + 2000 * files.length);
  const shown = await gen.locator(SEL.reference_remove).count();
  if (shown < files.length) throw new JobError(`only ${shown} of ${files.length} references show on the page`, { retry: true, next: 'check the reference formats and sizes the model takes' });
}
async function clearRefs(page) {
  const r = page.locator(SEL.generator).first().locator(SEL.reference_remove);
  for (let i = 0; i < 20 && await r.count(); i++) { await r.first().click({ force: true }); await sleep(400); }
}
function extractMedia(items, kind) {
  const out = [];
  for (const it of items) {
    let best = null;
    if (kind === 'image') {
      for (const im of it.image?.large_images || []) if (im.image_url && (!best || im.width * im.height > best.w * best.h)) best = { key: 'image.large_images', url: im.image_url, w: im.width, h: im.height };
    } else {
      const v = it.video?.transcoded_video?.origin || it.video;
      if (v?.video_url) best = { key: 'video.transcoded_video.origin', url: v.video_url, w: v.width || 0, h: v.height || 0 };
    }
    if (best) out.push(best);
  }
  return out;
}

async function runJob(page, job, outDir, log) {
  const s = settingsFor(job);
  const t0 = Date.now();
  const allow = SVC.defaults[job.kind].duration_allowance;
  if (job.kind === 'video' && allow) {
    const n = Number(s.duration.replace(/s$/, ''));
    if (!(n >= allow.min && n <= allow.max)) throw new JobError(`duration ${s.duration} is outside Seedance 2.0's allowance ${allow.min}s to ${allow.max}s; nothing was submitted`, { reason: 'bad_duration', next: `use ${allow.min} to ${allow.max} seconds` });
  }
  if (!(await openHome(page, job.kind))) throw new JobError('not signed in', { retry: true, next: 'run dw signin and sign in in the window' });
  const gen = page.locator(SEL.generator).first();
  await pickModel(page, s.model);
  if (job.kind === 'image') await setOptions(page, [['Aspect ratio', s.ratio], ['Resolution', s.resolution], ['Quality', s.quality]]);
  else { await setOptions(page, [['Aspect ratio', s.ratio], ['Resolution', s.resolution]]); await setDuration(page, s.duration); }
  const unl = await setUnlimited(page, s.unlimited);
  const refs = job.kind === 'image' ? job.refs : [...job.ref_images, ...job.ref_videos];
  await clearRefs(page);   // the page keeps the last job's references in its draft
  await addFiles(page, refs);
  const box = gen.locator(SEL.prompt).first();
  await box.click(); await page.keyboard.press('Control+A'); await page.keyboard.press('Delete');
  await page.keyboard.insertText(job.prompt); await sleep(500);
  const toolbar = (await gen.innerText()).replace(/\s+/g, ' ');
  // What the page shows at submit: the settings button ("16:9 720P" or "16:9 1K Medium") and the duration button.
  const used = { settings_button: (await gen.locator('button').filter({ visible: true }).filter({ hasText: new RegExp(SEL.settings_button_text) }).first().innerText().catch(() => '')).replace(/\s+/g, ' ').trim() };
  if (job.kind === 'video') used.duration = (await gen.locator('button').filter({ visible: true }).filter({ hasText: new RegExp(SEL.duration_button_text) }).first().innerText().catch(() => '')).trim();
  if (job.kind === 'video' && used.duration !== s.duration) throw new JobError(`the page shows duration ${used.duration}, not ${s.duration}; nothing was submitted`, { retry: true });
  // Follow the job in the page's own API answers (the page polls them; the driver only listens).
  const seen = [];
  const onResp = async r => {
    const u = r.url(); if (!u.includes(SEL.api.generate) && !u.includes(SEL.api.history)) return;
    try { seen.push({ url: u, t: Date.now(), body: await r.text() }); } catch {}
  };
  // The free check, on the screen, for this exact job (after model, settings and references): the plan's switch
  // must be on and the price shown must be 0. Otherwise nothing is submitted and an agent steps in.
  const price = await readPrice(page);
  if (s.unlimited && !(price.switch_on && price.now === 0)) {
    await page.screenshot({ path: path.join(outDir, 'not_free.png') }).catch(() => {});
    throw new JobError(`not_free: the page shows ${price.switch_on ? 'the Unlimited switch on' : price.switch_shown ? 'the Unlimited switch off' : 'no Unlimited switch'} and price ${price.text || '?'} for this job; nothing was submitted`,
      { reason: 'not_free', price, next: 'an agent steps in: look at not_free.png; change the settings to ones the plan covers, or set "unlimited": false to spend credits' });
  }
  page.on('response', onResp);
  await page.screenshot({ path: path.join(outDir, 'before_submit.png') }).catch(() => {});
  const submitAt = Date.now();
  await gen.locator(SEL.submit).filter({ visible: true }).first().click();
  log(`submitted (${s.model}, ${JSON.stringify(s)})`);
  let hid = null, submitId = null, rec = null, media = [];
  const limit = SVC.job_timeout_min[job.kind] * 60000;
  try {
    while (Date.now() - submitAt < limit) {
      await sleep(4000);
      // Dreamina asks the account holder to acknowledge terms for uploaded materials before a job with references
      // runs. Accepting is the person's choice: the driver clicks Agree only if config/local.json says they agreed.
      const ack = page.getByText(SEL.ack_dialog_title, { exact: true }).filter({ visible: true }).first();
      if (!hid && await ack.count()) {
        if (!L.accept_upload_acknowledgment) {
          await page.screenshot({ path: path.join(outDir, 'acknowledgment.png') }).catch(() => {});
          throw new JobError('Dreamina asks the account holder to agree to its terms for uploaded materials (Acknowledgment dialog); nothing was generated',
            { next: 'the person reads acknowledgment.png and either agrees once in the visible window (dw stop, dw signin, upload a reference in AI Video, click Agree) or, as the account holder\'s own decision, sets accept_upload_acknowledgment true in config/local.json' });
        }
        await page.getByRole('button', { name: SEL.ack_agree, exact: true }).filter({ visible: true }).first().click();
        log('clicked Agree on the uploaded-materials acknowledgment (config/local.json allows it)');
      }
      for (const j of seen) {
        let d; try { d = JSON.parse(j.body); } catch { continue; }
        if (j.url.includes(SEL.api.generate)) {
          if (d.ret !== '0') throw new JobError('the page refused the job: ' + (d.errmsg || d.ret), { next: 'read the message; change the prompt or settings' });
          hid = d.data?.aigc_data?.history_record_id || hid; submitId = d.data?.aigc_data?.task?.submit_id || submitId;
        }
        if (j.url.includes(SEL.api.history) && hid && d.data) for (const r of Object.values(d.data)) if (r && r.history_record_id === hid) rec = r;
      }
      if (rec && rec.status === SEL.api.status_failed) {
        const msg = await page.getByText(new RegExp(SEL.fail_text, 'i')).first().innerText().catch(() => '');
        throw new JobError('Dreamina failed the job: ' + (rec.fail_msg || msg || 'status ' + rec.status),
          { next: /violat|guideline/i.test(msg) ? 'the output filter refused it: change the prompt (an unclothed human figure was refused on 2026-12-03)' : 'retry once, then change the prompt' });
      }
      if (rec && rec.item_list?.length && rec.status === SEL.api.status_done) { media = extractMedia(rec.item_list, job.kind); if (media.length) break; }
    }
  } finally { page.off('response', onResp); }
  await page.screenshot({ path: path.join(outDir, 'after.png') }).catch(() => {});
  if (!media.length) {
    fs.writeFileSync(path.join(outDir, 'last_record.json'), JSON.stringify(rec || {}, null, 2));
    throw new JobError(`no result within ${SVC.job_timeout_min[job.kind]} min (history ${hid}, status ${rec?.status})`, { retry: true, next: 'the service retries; if it keeps failing, look at after.png and last_record.json' });
  }
  const files = [];
  for (const [i, m] of media.entries()) {
    const r = await page.request.get(m.url);
    if (!r.ok()) throw new JobError(`download failed (${r.status()})`, { retry: true });
    const ct = r.headers()['content-type'] || '';
    const ext = job.kind === 'video' ? 'mp4' : ct.includes('png') ? 'png' : ct.includes('webp') ? 'webp' : 'jpg';
    const f = path.join(outDir, `${job.kind}_${String(i + 1).padStart(2, '0')}.${ext}`);
    fs.writeFileSync(f, await r.body());
    files.push({ file: f, bytes: fs.statSync(f).size, sha1: sha1(f), width: m.w, height: m.h, from: m.key });
  }
  return { settings: s, page_used: used, price_at_submit: price, unlimited_offered: unl.offered, unlimited_used: unl.on, history_record_id: hid, submit_id: submitId,
    toolbar_at_submit: toolbar, outputs: files, seconds: Math.round((Date.now() - t0) / 1000) };
}

// ---------- the service ----------
async function serve(a) {
  ensureQueue();
  if (a['dry-run']) { console.log(JSON.stringify({ would: 'serve', chrome: L.chrome_path, launch: L.launch, profile: L.profile_dir, port: L.port, queue: Q.root, accept_upload_acknowledgment: L.accept_upload_acknowledgment, headless: true }, null, 2)); return 0; }
  const held = readJson(Q.lock);
  if (held && pidAlive(held.pid)) { console.error(`dw: the service already runs (pid ${held.pid})`); return 1; }
  { const v = await cdpVersion(); if (v && !isOwn(v)) { console.error('dw: ' + FOREIGN()); return 1; } }
  writeJson(Q.lock, { pid: process.pid, started: now() });
  try { fs.unlinkSync(Q.stop); } catch {}
  const H = { alive: true, pid: process.pid, started: now(), mode: 'none', signed_in: null, queue_length: 0, running: null,
    last_error: null, last_success: null, needs: null, updated: now() };
  const beat = () => { H.updated = now(); H.queue_length = fs.readdirSync(Q.inbox).filter(f => f.endsWith('.json')).length; writeJson(Q.health, H); };
  const timer = setInterval(beat, SVC.health_every_s * 1000); beat();
  const log = m => { const line = `${now()} ${m}`; console.log(line); fs.appendFileSync(path.join(Q.root, 'serve.log'), line + '\n'); };
  let B = null;
  const drop = async () => { try { await B?.browser.close(); } catch {} B = null; };
  async function signInFlow() {
    // Signed out: the only time a window appears. It waits for the person, then goes back to headless.
    H.needs = 'sign in to Dreamina in the window that opened'; H.signed_in = false; beat();
    await drop(); await closeChrome(); await startChrome(false, SEL.home); H.mode = 'visible';
    log('signed out: opened the visible window for sign-in');
    const end = Date.now() + SVC.signin_wait_min * 60000;
    let ok = false;
    while (Date.now() < end && !ok) { await sleep(5000); try { const c = await connect(); ok = await isSignedIn(c.page); await c.browser.close(); } catch {} }
    await closeChrome();
    if (!ok) { H.needs = `not signed in after ${SVC.signin_wait_min} min; run dw signin`; H.mode = 'none'; throw new Error('not signed in'); }
    H.needs = null; log('signed in; back to headless');
    await startChrome(true); B = await connect(); H.mode = 'headless'; H.signed_in = await openHome(B.page, 'image');
  }
  async function up() {
    if (B && B.browser.isConnected()) return B;
    await drop();
    const v = await cdpVersion();
    if (v && !/Headless/.test(v['User-Agent'] || '')) { log('a visible window holds the profile; closing it for headless'); await closeChrome(); }
    if (!(await cdpVersion())) { log('starting headless Chrome'); await startChrome(true); }
    B = await connect(); H.mode = B.headless ? 'headless' : 'visible';
    B.browser.on('disconnected', () => { log('browser disconnected'); B = null; });
    H.signed_in = await openHome(B.page, 'image');
    if (!H.signed_in) await signInFlow();
    return B;
  }
  log(`service up (pid ${process.pid}), queue ${Q.root}`);
  // Resume: a job left in running/ by a service that died goes back to the front of the queue.
  for (const f of fs.readdirSync(Q.running).filter(f => f.endsWith('.json'))) { fs.renameSync(path.join(Q.running, f), path.join(Q.inbox, f)); log(`resumed ${f}`); }
  while (!fs.existsSync(Q.stop)) {
    const next = fs.readdirSync(Q.inbox).filter(f => f.endsWith('.json')).map(f => ({ f, t: fs.statSync(path.join(Q.inbox, f)).mtimeMs })).sort((x, y) => x.t - y.t)[0];
    if (!next) {
      try { await up(); } catch (e) { H.last_error = { time: now(), msg: e.message }; if (e instanceof ForeignBrowser) H.needs = e.message; log('browser: ' + e.message); await sleep(15000); }
      await sleep(3000); continue;
    }
    const id = next.f.replace(/\.json$/, '');
    const runFile = path.join(Q.running, next.f);
    fs.renameSync(path.join(Q.inbox, next.f), runFile);
    const job = readJson(runFile);
    const outDir = path.join(Q.outbox, id); fs.mkdirSync(outDir, { recursive: true });
    let result = null, lastErr = null;
    for (let attempt = 1; attempt <= SVC.retries + 1 && !result; attempt++) {
      H.running = { id, kind: job.kind, attempt, started: now() }; beat();
      log(`job ${id} (${job.kind}) attempt ${attempt}`);
      try {
        await up();
        const stuck = SVC.job_timeout_min[job.kind] * 60000 + 120000;
        result = await Promise.race([runJob(B.page, job, outDir, m => log(`job ${id}: ${m}`)),
          sleep(stuck).then(() => { throw new JobError('job stuck', { retry: true }); })]);
      } catch (e) {
        lastErr = e; log(`job ${id} attempt ${attempt} failed: ${e.message.split('\n')[0]}`);
        H.last_error = { time: now(), job: id, msg: e.message.split('\n')[0] };
        if (e instanceof ForeignBrowser) { H.needs = e.message; break; }
        if (!(e instanceof JobError) || e.retry) { await drop(); await closeChrome().catch(() => {}); } else break;
      }
    }
    const base = { id, kind: job.kind, job, prompt: job.prompt,
      inputs: [...(job.refs || []), ...(job.ref_images || []), ...(job.ref_videos || [])].map(f => ({ file: f, sha1: fs.existsSync(f) ? sha1(f) : null })),
      tool: { driver: 'dreamina-web-driver', page: SEL.home, browser: (await cdpVersion())?.Browser || null, mode: H.mode }, finished: now() };
    if (result) {
      writeJson(path.join(outDir, 'result.json'), { ...base, pass: true, ...result, next_action: null });
      fs.renameSync(runFile, path.join(Q.done, next.f)); H.last_success = { time: now(), job: id }; log(`job ${id} done`);
    } else {
      writeJson(path.join(outDir, 'result.json'), { ...base, pass: false, reason: lastErr?.reason || null, price_read: lastErr?.price || null, error: lastErr?.message.split('\n')[0], next_action: lastErr?.next || 'look at serve.log and the screenshots in this folder' });
      fs.renameSync(runFile, path.join(Q.failed, next.f)); log(`job ${id} failed`);
    }
    H.running = null; beat();
  }
  log('stop asked; closing'); await drop(); await closeChrome();
  clearInterval(timer); H.alive = false; H.mode = 'none'; beat();
  try { fs.unlinkSync(Q.lock); } catch {}
  try { fs.unlinkSync(Q.stop); } catch {}
  return 0;
}

// ---------- commands agents use ----------
function normaliseJob(j, base) {
  const job = { ...j };
  if (!['image', 'video'].includes(job.kind)) throw new Error('job.kind must be image or video');
  if (!job.prompt && job.prompt_file) job.prompt = fs.readFileSync(path.resolve(base, job.prompt_file), 'utf8').trim();
  if (!job.prompt) throw new Error('job needs prompt or prompt_file');
  for (const k of ['refs', 'ref_images', 'ref_videos']) {
    job[k] = (job[k] || []).map(f => path.resolve(base, f));
    for (const f of job[k]) if (!fs.existsSync(f)) throw new Error('reference not found: ' + f);
  }
  if (job.kind === 'image' && (job.ref_images.length || job.ref_videos.length)) throw new Error('image jobs take refs, not ref_images/ref_videos');
  const allow = SVC.defaults.video.duration_allowance;
  if (job.kind === 'video' && allow && job.duration != null) {
    const n = Number(String(job.duration).replace(/s$/, ''));
    if (!(n >= allow.min && n <= allow.max)) throw new Error(`duration ${job.duration} is outside Seedance 2.0's allowance ${allow.min}s to ${allow.max}s (service.json); nothing was submitted`);
  }
  return job;
}
function submit(jobOrFile, a) {
  ensureQueue();
  const raw = typeof jobOrFile === 'string' ? readJson(jobOrFile) : jobOrFile;
  if (!raw) throw new Error('cannot read the job file');
  const job = normaliseJob(raw, typeof jobOrFile === 'string' ? path.dirname(path.resolve(jobOrFile)) : process.cwd());
  if (a['dry-run']) { console.log(JSON.stringify({ would_submit: job, settings: settingsFor(job), queue: Q.inbox }, null, 2)); return null; }
  // Resumable: the same job (same content) already queued, running or done is not submitted again.
  const key = crypto.createHash('sha1').update(JSON.stringify(job)).digest('hex').slice(0, 10);
  for (const d of [Q.inbox, Q.running, Q.done]) for (const f of fs.readdirSync(d)) if (f.endsWith(`-${key}.json`)) return f.replace(/\.json$/, '');
  const id = `${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${key}`;
  writeJson(path.join(Q.inbox, id + '.json'), { ...job, submitted: now() });
  return id;
}
function jobState(id) {
  for (const [st, d] of [['queued', Q.inbox], ['running', Q.running], ['done', Q.done], ['failed', Q.failed]]) if (fs.existsSync(path.join(d, id + '.json'))) return st;
  return 'unknown';
}
async function waitFor(id, timeoutS) {
  const end = Date.now() + timeoutS * 1000;
  while (Date.now() < end) {
    const st = jobState(id);
    if (st === 'done' || st === 'failed') return { state: st, result: readJson(path.join(Q.outbox, id, 'result.json')) };
    if (st === 'unknown') return { state: st };
    await sleep(3000);
  }
  return { state: 'timeout' };
}
function health() {
  const h = readJson(Q.health);
  if (!h) return { alive: false, note: 'no health file: the service has not run here (dw serve)' };
  const fresh = Date.now() - Date.parse(h.updated) < SVC.health_every_s * 4000;
  return { ...h, alive: !!(h.alive && fresh && pidAlive(h.pid)) };
}

async function doctor() {
  const checks = [];
  const add = (name, ok, fix, info) => checks.push({ name, ok, ...(info ? { info } : {}), ...(ok ? {} : { fix }) });
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  add('node', nodeMajor >= 22, 'install Node.js 22 or newer (dw uses the built-in fetch and WebSocket)', process.versions.node);
  add('config/local.json', L.exists, 'copy config/local.example.json to config/local.json and check each key (the file says what each one is)', L.file);
  if (L.launch === 'wsl-windows') {
    let mode = null; try { mode = cp.execFileSync('wslinfo', ['--networking-mode'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch {}
    add('wsl networking', mode === 'mirrored', 'set networkingMode=mirrored under [wsl2] in %UserProfile%\\.wslconfig, then wsl --shutdown (so localhost in WSL reaches Chrome on Windows)', mode || 'unknown (wslinfo not found)');
  }
  const asLocal = p => { try { return L.launch === 'wsl-windows' ? cp.execFileSync('wslpath', ['-u', p]).toString().trim() : p; } catch { return p; } };
  add('chrome', fs.existsSync(asLocal(L.chrome_path)), 'install Chrome or Chromium and set chrome_path', `${L.chrome_path} (launch: ${L.launch})`);
  try { playwright(); add('playwright', true); } catch (e) { add('playwright', false, e.message); }
  add('profile folder', fs.existsSync(asLocal(L.profile_dir)), 'the person runs dw signin once: Chrome makes the folder and the person signs in to Dreamina in the window', L.profile_dir);
  add('upload acknowledgment', true, null, L.accept_upload_acknowledgment ? 'accept_upload_acknowledgment is true: the service clicks Agree on Dreamina\'s Acknowledgment dialog (the account holder said so)' : 'accept_upload_acknowledgment is false: a job that meets Dreamina\'s Acknowledgment dialog stops and says so');
  ensureQueue(); add('queue folders', true, null, Q.root);
  const h = health();
  add('service', h.alive, `start it once, in the background: nohup ${path.join(ROOT, 'dw')} serve >/dev/null 2>&1 &`,
    h.alive ? `pid ${h.pid}, ${h.mode}, signed in ${h.signed_in}, queue ${h.queue_length}, last success ${h.last_success?.time || '-'}` : null);
  if (h.alive) {
    add('signed in', h.signed_in === true, 'run dw stop, then dw signin, sign in, then dw serve', h.needs || null);
    add('plan', true, null, 'not re-checked while the service runs (it holds the page); every job records unlimited_offered and unlimited_used. To check the plan page by page: dw stop, dw doctor, dw serve');
  } else {
    const v = await cdpVersion();
    if (v && !isOwn(v)) add('browser on port', false, FOREIGN(), `port ${L.port}: ${v.Browser || 'a browser'}, not started by dw`);
    else if (v) {
      try {
        const c = await connect();
        const signed = await openHome(c.page, 'image');
        add('signed in', signed, 'run dw signin and sign in to Dreamina in the window yourself');
        if (signed) {
          const plan = {};
          for (const kind of ['image', 'video']) {
            await openHome(c.page, kind);
            const s = settingsFor({ kind });
            try {
              await pickModel(c.page, s.model);
              if (kind === 'image') await setOptions(c.page, [['Aspect ratio', s.ratio], ['Resolution', s.resolution], ['Quality', s.quality]]);
              else await setOptions(c.page, [['Aspect ratio', s.ratio], ['Resolution', s.resolution]]);
              const sw = c.page.locator(SEL.generator).first().locator(SEL.unlimited_switch).filter({ visible: true });
              plan[`${s.model} ${s.resolution}${s.quality ? ' ' + s.quality : ''}`] = (await sw.count()) ? 'unlimited offered' : 'credits only';
            } catch (e) { plan[s.model] = 'could not check: ' + e.message.split('\n')[0]; }
          }
          add('plan', Object.values(plan).every(x => x === 'unlimited offered'), 'no unlimited plan for these models here; jobs need "unlimited": false (credits)', plan);
        }
        await c.browser.close();
      } catch (e) { add('signed in', false, 'the browser did not answer: ' + e.message.split('\n')[0]); }
    } else add('signed in', false, 'no browser is up to check: run dw signin (first time) or dw serve');
  }
  const ok = checks.every(c => c.ok);
  console.log(JSON.stringify({ ok, checks }, null, 2));
  return ok ? 0 : 1;
}

async function signin() {
  // The one visible window, for the person to sign in. Ends when signed in or after signin_wait_min.
  if (health().alive) { console.error('dw: stop the service first (dw stop): it holds the profile'); return 1; }
  const v = await cdpVersion();
  if (v && !isOwn(v)) { console.error('dw: ' + FOREIGN()); return 1; }
  if (v && /Headless/.test(v['User-Agent'] || '')) await closeChrome();
  if (!(await cdpVersion())) await startChrome(false, SEL.home);
  console.log('Dreamina\'s sign-in window is open; sign in there. Waiting at most ' + SVC.signin_wait_min + ' min.');
  const end = Date.now() + SVC.signin_wait_min * 60000;
  while (Date.now() < end) {
    try { const c = await connect(); const ok = await isSignedIn(c.page); await c.browser.close(); if (ok) { console.log('signed in; the profile keeps it. Close the window or start dw serve (it closes the window and goes headless).'); return 0; } } catch {}
    await sleep(5000);
  }
  console.error('dw: not signed in after ' + SVC.signin_wait_min + ' min');
  return 2;
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  const cmd = a._[0];
  if (!cmd || a.help || cmd === 'help') { console.log(HELP); return cmd || a.help ? 0 : 2; }
  if (cmd === 'serve') return await serve(a);
  if (cmd === 'stop') { ensureQueue(); fs.writeFileSync(Q.stop, now()); console.log('stop asked; the service ends after the running job'); return 0; }
  if (cmd === 'doctor') return await doctor();
  if (cmd === 'signin') return await signin();
  if (cmd === 'status') {
    const id = a._[1];
    if (!id) { const h = health(); console.log(JSON.stringify(h, null, 2)); return h.alive ? 0 : 1; }
    console.log(JSON.stringify({ id, state: jobState(id), result: readJson(path.join(Q.outbox, id, 'result.json')) }, null, 2)); return 0;
  }
  if (cmd === 'submit') {
    if (!a._[1]) throw new Error('dw submit <job.json>');
    const id = submit(a._[1], a); if (id) console.log(id); return 0;
  }
  if (cmd === 'wait') {
    const r = await waitFor(a._[1], Number(a.timeout || 1800));
    console.log(JSON.stringify(r.result ? { state: r.state, pass: r.result.pass, outputs: r.result.outputs?.map(o => o.file), error: r.result.error, next_action: r.result.next_action } : r, null, 2));
    return r.state === 'done' ? 0 : r.state === 'timeout' ? 2 : 1;
  }
  if (cmd === 'image' || cmd === 'video') {
    if (!a.out) throw new Error('--out <dir> is required');
    const job = { kind: cmd, prompt_file: a['prompt-file'] && path.resolve(a['prompt-file']), prompt: a.prompt, model: a.model, ratio: a.ratio,
      resolution: a.resolution, quality: a.quality, duration: a.duration, count: a.count,
      unlimited: a.unlimited ? a.unlimited !== 'off' : undefined, refs: a.ref, ref_images: a['ref-image'], ref_videos: a['ref-video'] };
    Object.keys(job).forEach(k => job[k] === undefined && delete job[k]);
    const id = submit(job, a); if (!id) return 0;
    if (!health().alive) console.error('dw: the service is not running; the job waits in the queue (start it: dw serve)');
    const r = await waitFor(id, Number(a.timeout || 1800));
    fs.mkdirSync(a.out, { recursive: true });
    if (r.result) {
      for (const o of r.result.outputs || []) fs.copyFileSync(o.file, path.join(a.out, path.basename(o.file)));
      writeJson(path.join(a.out, 'result.json'), r.result);
    }
    console.log(JSON.stringify({ id, state: r.state, outputs: (r.result?.outputs || []).map(o => path.join(a.out, path.basename(o.file))), error: r.result?.error }));
    return r.state === 'done' ? 0 : r.state === 'timeout' ? 2 : 1;
  }
  console.error('dw: unknown command ' + cmd + '\n' + HELP); return 2;
}
main().then(code => process.exit(code || 0)).catch(e => { console.error('dw: ' + e.message.split('\n')[0]); process.exit(1); });
