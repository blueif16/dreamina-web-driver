#!/usr/bin/env node
// dw: Dreamina web driver. Image and video generation on dreamina.capcut.com through a headless Chrome that keeps
// the account holder's own sign-in, so a plan that only works on the web page can be used from scripts. Agents never
// drive the page: they submit a job file to a queue and read the result. See README.md and AGENTS.md.
const HELP = `dw - Dreamina web driver (image: GPT Image 2.5, video: Seedance 2.0) through a headless browser

Setup once per machine (README.md, "Setup"):
  dw doctor                      check node, config, Chrome, Playwright, profile, queue, service, sign-in and plan
  dw signin                      open the one visible window for the person to sign in (waits at most 10 min)

Service (one copy per machine, runs in the background, headless):
  dw serve [--dry-run]           start the service: headless Chrome up, each kind's queue worked one at a time
  dw stop                        ask the service to stop after the running job (closes its browser)
  dw status [<id>]               service health, or one job's state and result

Queue (one queue per kind, each with one running slot: max_running in service.json; add --json for agents):
  dw queue status | watch [--every s] [--for s]   each kind's running task (stage, time, Dreamina status), order, counts
  dw queue list [--state queued,failed] [--kind image] | show <id>
  dw queue add <job.json>            the same as dw submit
  dw queue edit <id> --set key=value [--set ...]    only while queued (prompt, ratio, duration, model, ...)
  dw queue move <id> --to <n> | --top              within its kind's queue
  dw queue cancel <id>               queued: removed; with Dreamina: no longer collected (Dreamina keeps the result)
  dw queue retry <id>                failed/not_free/cancelled; a timed-out one is collected again, not resubmitted
  dw queue clear --state done|failed|cancelled|not_free   drop records (outbox files kept)
  States: queued, submitting, waiting_on_dreamina, collecting, done, failed, not_free, cancelled.
  Records: <queue>/tasks/<id>.json; every change: <queue>/events.jsonl.

Jobs (what agents do):
  dw submit <job.json> [--dry-run]   put a job in the queue, print its id (--dry-run: print the settings it would use)
  dw wait <id> [--timeout <s>]       wait for a job; exit 0 done, 1 failed/not_free/cancelled, 2 timed out (default 1800 s)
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
Outputs: <queue>/outbox/<id>/ with the files and result.json. Machine settings (queue_dir is <queue>): config/local.json.`;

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
  health: path.join(L.queue_dir, 'health.json'), tasks: path.join(L.queue_dir, 'tasks'), events: path.join(L.queue_dir, 'events.jsonl'), browser: path.join(L.queue_dir, 'browser.json'), lock: path.join(L.queue_dir, 'serve.lock'), stop: path.join(L.queue_dir, 'stop'),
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
  const a = { _: [], ref: [], 'ref-video': [], 'ref-image': [], set: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!k.startsWith('--')) { a._.push(k); continue; }
    const key = k.slice(2);
    if (['dry-run', 'help', 'json', 'top'].includes(key)) { a[key] = true; continue; }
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
function ensureQueue() { for (const d of [Q.tasks, Q.outbox]) fs.mkdirSync(d, { recursive: true }); }
async function cdpVersion() {
  try { const r = await fetch(`${CDP}/json/version`, { signal: AbortSignal.timeout(3000) }); return await r.json(); } catch { return null; }
}
// Ownership of the browser on the port. dw records the browser it starts
// (its DevTools id from /json/version) in <queue_dir>/browser.json and drives, closes or attaches to a browser only
// when the id matches: anything else on the port (another tool's Chrome, the person's own browser) is never touched.
class ForeignBrowser extends Error {}
const wsPath = v => { try { return new URL(v.webSocketDebuggerUrl).pathname; } catch { return null; } };
function isOwn(v) { const m = readJson(Q.browser); return !!(v && m && m.port === L.port && m.ws_path && m.ws_path === wsPath(v)); }
const FOREIGN = () => `a browser that dw did not start answers on port ${L.port}; dw will not drive, close or attach to it. If it is this tool's own Chrome left from an older run, close it; otherwise set a free port in config/local.json`;
class JobError extends Error { constructor(msg, { retry = false, next = '', reason = null, price = null, busy = false } = {}) { super(msg); this.retry = retry; this.next = next; this.reason = reason; this.price = price; this.busy = busy; } }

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

// Dreamina's own records, as the page receives them in its history answers (the driver only listens). Kept by
// history_record_id, so a job submitted earlier is collected whatever the page shows now.
const RECS = new Map();
function scanRecords(o, depth = 0) {
  if (!o || typeof o !== 'object' || depth > 8) return;
  if (o.history_record_id && o.status !== undefined) {
    const prev = RECS.get(o.history_record_id);
    const prevDone = prev && prev.status === SEL.api.status_done && prev.item_list?.length;
    if (!prevDone || (o.status === SEL.api.status_done && o.item_list?.length)) RECS.set(o.history_record_id, o);
  }
  for (const v of Array.isArray(o) ? o : Object.values(o)) if (v && typeof v === 'object') scanRecords(v, depth + 1);
}
function watchPage(page) {
  if (page.__dwWatch) return; page.__dwWatch = true;
  page.on('response', async r => {
    if (!new RegExp(SEL.api.history_any).test(r.url())) return;
    try { scanRecords(JSON.parse(await r.text())); } catch {}
  });
}

// Step 1 of a job: set the page up, run the free check, press Generate and take Dreamina's record id. The page is
// then free for the next job; step 2 (collectJob) picks the result up by that id.
async function submitJob(page, job, outDir, log, othersRunning) {
  const s = settingsFor(job);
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
  // The free check, on the screen, for this exact job (after model, settings and references): the plan's switch
  // must be on and the price shown must be 0. Otherwise nothing is submitted and an agent steps in.
  const price = await readPrice(page);
  if (s.unlimited && !(price.switch_on && price.now === 0)) {
    await page.screenshot({ path: path.join(outDir, 'not_free.png') }).catch(() => {});
    throw new JobError(`not_free: the page shows ${price.switch_on ? 'the Unlimited switch on' : price.switch_shown ? 'the Unlimited switch off' : 'no Unlimited switch'} and price ${price.text || '?'} for this job; nothing was submitted`,
      { reason: 'not_free', price, next: 'an agent steps in: look at not_free.png; change the settings to ones the plan covers, or set "unlimited": false to spend credits' });
  }
  const seen = [];
  const onResp = async r => { if (!r.url().includes(SEL.api.generate)) return; try { seen.push(await r.text()); } catch {} };
  page.on('response', onResp);
  await page.screenshot({ path: path.join(outDir, 'before_submit.png') }).catch(() => {});
  const btn = gen.locator(SEL.submit).filter({ visible: true }).first();
  // A page that will not take another generation while one runs: the job waits for a running one to finish.
  if (othersRunning && await btn.isDisabled().catch(() => false)) { page.off('response', onResp); throw new JobError('Generate is not available while other jobs run', { busy: true }); }
  await btn.click({ timeout: 10000 });
  log(`Generate pressed (${s.model}, ${JSON.stringify(s)})`);
  let hid = null, submitId = null, acked = false;
  const end = Date.now() + 90000;
  try {
    while (Date.now() < end && !hid) {
      await sleep(1500);
      // Dreamina asks the account holder to acknowledge terms for uploaded materials before a Seedance job runs.
      // Accepting is the person's choice: the driver clicks Agree only if config/local.json says they agreed.
      const ack = page.getByText(SEL.ack_dialog_title, { exact: true }).filter({ visible: true }).first();
      if (!acked && await ack.count()) {
        if (!L.accept_upload_acknowledgment) {
          await page.screenshot({ path: path.join(outDir, 'acknowledgment.png') }).catch(() => {});
          throw new JobError('Dreamina asks the account holder to agree to its terms for uploaded materials (Acknowledgment dialog); nothing was generated',
            { next: 'the person reads acknowledgment.png and either agrees once in the visible window or, as the account holder\'s own decision, sets accept_upload_acknowledgment true in config/local.json' });
        }
        await page.getByRole('button', { name: SEL.ack_agree, exact: true }).filter({ visible: true }).first().click({ timeout: 5000 }).catch(() => {});
        acked = true; log('clicked Agree on the uploaded-materials acknowledgment (config/local.json allows it)');
      }
      for (const body of seen) {
        let d; try { d = JSON.parse(body); } catch { continue; }
        if (d.ret !== '0') {
          const m = String(d.errmsg || d.ret);
          if (new RegExp(SEL.common_error_text, 'i').test(m)) throw new JobError('the page refused the job: ' + m, { reason: 'common_error', next: 'Dreamina gave no reason; the service retries once after the slot frees' });
          throw new JobError('the page refused the job: ' + m, { busy: new RegExp(SEL.busy_text, 'i').test(m), next: 'read the message; change the prompt or settings' });
        }
        hid = d.data?.aigc_data?.history_record_id || hid; submitId = d.data?.aigc_data?.task?.submit_id || submitId;
      }
    }
  } finally { page.off('response', onResp); }
  if (!hid) throw new JobError('the page gave no record id after Generate', { retry: true, busy: !!othersRunning });
  return { settings: s, page_used: used, price_at_submit: price, unlimited_offered: unl.offered, unlimited_used: unl.on,
    history_record_id: hid, submit_id: submitId, workspace_url: page.url(), toolbar_at_submit: toolbar, submitted_at: now() };
}

// A job's own session page (its workspace URL) carries its records in the page's embedded data; read without
// navigating, so the browser stays free for submitting.
async function readSession(page, url) {
  const t = await (await page.request.get(url, { timeout: 30000 })).text();
  for (const m of t.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)) {
    const c = m[1].trim(); if (!c.includes('history_record_id')) continue;
    let j = null; try { j = JSON.parse(c); } catch { const k = c.indexOf('{'); try { j = JSON.parse(c.slice(k).replace(/;?\s*$/, '')); } catch {} }
    if (j) scanRecords(j);
  }
}

// Step 2: null while Dreamina still works on it; the files once it is done; a JobError if Dreamina failed it.
function progressOf(rec, depth = 0) {
  // Dreamina's own progress figure for a record, when its data carries one.
  if (!rec || typeof rec !== 'object' || depth > 4) return null;
  for (const [k, v] of Object.entries(rec)) { if (/progress|percent/i.test(k) && typeof v === 'number') return v; if (v && typeof v === 'object' && !Array.isArray(v)) { const p = progressOf(v, depth + 1); if (p != null) return p; } }
  return null;
}
async function collectJob(page, job, sub, outDir, beforeDownload) {
  const known = RECS.get(sub.history_record_id);
  if (sub.workspace_url && /workspace=/.test(sub.workspace_url) && !(known && known.status === SEL.api.status_done && known.item_list?.length) && Date.now() - (sub._read || 0) > (sub._every || 15000)) {
    sub._read = Date.now(); await readSession(page, sub.workspace_url).catch(() => {});
  }
  const rec = RECS.get(sub.history_record_id);
  if (rec) sub._seen = Date.now();
  if (!rec) return null;
  if (rec.status === SEL.api.status_failed) {
    fs.writeFileSync(path.join(outDir, 'last_record.json'), JSON.stringify(rec, null, 2));
    const msg = String(rec.fail_msg || rec.fail_code || 'status ' + rec.status);
    throw new JobError('Dreamina failed the job: ' + msg,
      { next: /violat|guideline|sensitive|risk/i.test(msg) ? 'the output filter refused it: change the prompt (an unclothed human figure was refused on 2026-12-03)' : 'retry once, then change the prompt' });
  }
  if (rec.status !== SEL.api.status_done || !rec.item_list?.length) return null;
  const media = extractMedia(rec.item_list, job.kind);
  if (!media.length) return null;
  if (beforeDownload) await beforeDownload();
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
  return files;
}

// ---------- the task store: one record per task, written atomically ----------
// States: queued -> submitting -> waiting_on_dreamina -> collecting -> done; or failed, not_free, cancelled.
// A task that reached Dreamina keeps its record id and session in the record, so a restart collects it and never
// submits it again. Every state change is one line in events.jsonl.
const ACTIVE = ['submitting', 'waiting_on_dreamina', 'collecting'];
const FINAL = ['done', 'failed', 'not_free', 'cancelled'];
const taskFile = id => path.join(Q.tasks, id + '.json');
const readTask = id => readJson(taskFile(id));
const allTasks = () => fs.readdirSync(Q.tasks).filter(f => f.endsWith('.json')).map(f => readJson(path.join(Q.tasks, f))).filter(Boolean);
const slots = kind => (SVC.max_running && SVC.max_running[kind]) || (SVC.max_running && SVC.max_running.default) || 1;
const queuedInOrder = kind => allTasks().filter(t => t.state === 'queued' && (!kind || t.kind === kind)).sort((x, y) => (x.position - y.position) || x.created.localeCompare(y.created));
function event(e) { fs.appendFileSync(Q.events, JSON.stringify({ t: now(), ...e }) + '\n'); }
function lockTask(id) {
  const lf = taskFile(id) + '.lock', end = Date.now() + 15000;
  for (;;) {
    try { fs.closeSync(fs.openSync(lf, 'wx')); return () => { try { fs.unlinkSync(lf); } catch {} }; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(lf).mtimeMs > 30000) fs.unlinkSync(lf); } catch {}
      if (Date.now() > end) throw new Error(`task ${id} is locked by another dw`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}
// Change one task under its lock, from a fresh read. fn returns false to leave it unchanged.
function updateTask(id, fn) {
  const unlock = lockTask(id);
  try {
    const t = readTask(id); if (!t) return null;
    const from = t.state;
    if (fn(t) === false) return null;
    t.updated = now();
    if (t.state !== from) { (t.changes ||= []).push({ state: t.state, at: t.updated, note: t._note || null }); event({ id, from, to: t.state, note: t._note || null }); }
    else if (t._note) event({ id, state: t.state, note: t._note });
    delete t._note;
    writeJson(taskFile(id), t);
    return t;
  } finally { unlock(); }
}
function newTask(id, job, key, state = 'queued', extra = {}) {
  const q = queuedInOrder(job.kind);
  const t = { id, kind: job.kind, key, job, state, position: (q.length ? q[q.length - 1].position : 0) + 1, created: now(), updated: now(),
    changes: [{ state, at: now(), note: extra._note || 'added' }], attempts: 0, dreamina: null, price_at_submit: null, page_used: null,
    settings: null, outputs: [], out_dir: path.join(Q.outbox, id), last_error: null, cancel_requested: false, ...extra };
  delete t._note;
  writeJson(taskFile(id), t); event({ id, from: null, to: state, note: 'added' });
  return t;
}
function writeResult(t) {
  fs.mkdirSync(t.out_dir, { recursive: true });
  writeJson(path.join(t.out_dir, 'result.json'), { id: t.id, kind: t.kind, job: t.job, prompt: t.job.prompt,
    inputs: [...(t.job.refs || []), ...(t.job.ref_images || []), ...(t.job.ref_videos || [])].map(f => ({ file: f, sha1: fs.existsSync(f) ? sha1(f) : null })),
    tool: { driver: 'dreamina-web-driver', page: SEL.home }, finished: now(), pass: t.state === 'done', state: t.state,
    settings: t.settings, page_used: t.page_used, price_at_submit: t.price_at_submit, history_record_id: t.dreamina?.history_record_id || null,
    workspace_url: t.dreamina?.workspace_url || null, outputs: t.outputs, attempts: t.attempts, changes: t.changes,
    reason: t.last_error?.reason || null, error: t.last_error?.msg || null, next_action: t.state === 'done' ? null : (t.last_error?.next || null) });
}
// The old folders (inbox, running, done, failed) become records once; their files move to legacy/.
function migrate() {
  for (const [dir, st] of [['done', 'done'], ['failed', 'failed'], ['running', 'running'], ['inbox', 'queued']]) {
    const d = path.join(Q.root, dir); if (!fs.existsSync(d)) continue;
    const files = fs.readdirSync(d).filter(f => f.endsWith('.json')).map(f => ({ f, t: fs.statSync(path.join(d, f)).mtimeMs })).sort((x, y) => x.t - y.t);
    for (const { f } of files) {
      const id = f.replace(/\.json$/, ''); const j = readJson(path.join(d, f));
      if (j && !readTask(id)) {
        const sub = j._dreamina; const job = { ...j }; delete job._dreamina; delete job._attempt; delete job.submitted;
        const res = readJson(path.join(Q.outbox, id, 'result.json'));
        const state = st === 'running' ? (sub?.history_record_id ? 'waiting_on_dreamina' : 'queued') : st;
        newTask(id, job, id.split('-')[1], state, { _note: `from the ${dir} folder`, dreamina: sub || (res?.history_record_id ? { history_record_id: res.history_record_id } : null),
          outputs: res?.outputs || [], price_at_submit: res?.price_at_submit || null, page_used: res?.page_used || null,
          last_error: st === 'failed' ? { msg: res?.error || null, reason: res?.reason || null, next: res?.next_action || null } : null });
      }
      fs.mkdirSync(path.join(Q.root, 'legacy', dir), { recursive: true });
      fs.renameSync(path.join(d, f), path.join(Q.root, 'legacy', dir, f));
    }
  }
}

// ---------- the service ----------
async function serve(a) {
  ensureQueue();
  if (a['dry-run']) { console.log(JSON.stringify({ would: 'serve', chrome: L.chrome_path, launch: L.launch, profile: L.profile_dir, port: L.port, queue: Q.root, max_running: SVC.max_running, accept_upload_acknowledgment: L.accept_upload_acknowledgment, headless: true }, null, 2)); return 0; }
  const held = readJson(Q.lock);
  if (held && pidAlive(held.pid)) { console.error(`dw: the service already runs (pid ${held.pid})`); return 1; }
  { const v = await cdpVersion(); if (v && !isOwn(v)) { console.error('dw: ' + FOREIGN()); return 1; } }
  writeJson(Q.lock, { pid: process.pid, started: now() });
  try { fs.unlinkSync(Q.stop); } catch {}
  migrate();
  const H = { alive: true, pid: process.pid, started: now(), mode: 'none', signed_in: null, max_running: SVC.max_running, queue_length: {}, running: [],
    last_error: null, last_success: null, needs: null, updated: now() };
  const beat = () => { H.updated = now(); const ts = allTasks(); H.queue_length = {}; for (const t of ts) if (t.state === 'queued') H.queue_length[t.kind] = (H.queue_length[t.kind] || 0) + 1;
    H.running = ts.filter(t => ACTIVE.includes(t.state)).map(t => ({ id: t.id, kind: t.kind, state: t.state, since: t.updated, history_record_id: t.dreamina?.history_record_id || null, dreamina_status: t.dreamina?.status ?? null, progress: t.dreamina?.progress ?? null }));
    writeJson(Q.health, H); };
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
    await startChrome(true); B = await connect(); watchPage(B.page); H.mode = 'headless'; H.signed_in = await openHome(B.page, 'image');
  }
  async function up() {
    if (B && B.browser.isConnected()) return B;
    await drop();
    const v = await cdpVersion();
    if (v && !/Headless/.test(v['User-Agent'] || '')) { log('a visible window holds the profile; closing it for headless'); await closeChrome(); }
    if (!(await cdpVersion())) { log('starting headless Chrome'); await startChrome(true); }
    B = await connect(); watchPage(B.page); H.mode = B.headless ? 'headless' : 'visible';
    B.browser.on('disconnected', () => { log('browser disconnected'); B = null; });
    H.signed_in = await openHome(B.page, 'image');
    if (!H.signed_in) await signInFlow();
    return B;
  }
  const fail = (id, state, e, note) => { const t = updateTask(id, t => { t.state = state; t._note = note || e.message.split('\n')[0]; t.last_error = { at: now(), msg: e.message.split('\n')[0], reason: e.reason || null, price: e.price || null, next: e.next || null }; }); if (t) writeResult(t); log(`task ${id} ${state}: ${e.message.split('\n')[0]}`); };
  log(`service up (pid ${process.pid}), queue ${Q.root}, max_running per kind ${JSON.stringify(SVC.max_running)}`);
  // A task left in submitting by a service that died had not got a record id: it goes back to the queue.
  for (const t of allTasks().filter(t => t.state === 'submitting')) updateTask(t.id, t => { t.state = 'queued'; t._note = 'the service stopped before Dreamina answered; queued again'; });
  for (const t of allTasks().filter(t => t.state === 'waiting_on_dreamina' || t.state === 'collecting')) log(`resumed ${t.id}: collecting ${t.dreamina?.history_record_id}`);
  // The plan also refuses a second generation of a kind ("You can run up to 1 generation at a time with unlimited
  // generations"): a kind refused that way waits a minute (the running one may be someone else's).
  const blocked = {}, reads = new Map();
  while (!fs.existsSync(Q.stop)) {
    try { await up(); } catch (e) { H.last_error = { time: now(), msg: e.message }; if (e instanceof ForeignBrowser) H.needs = e.message; log('browser: ' + e.message); await sleep(15000); continue; }
    // 1. Collect: every task with Dreamina, from its own session page.
    for (const t of allTasks().filter(t => t.state === 'waiting_on_dreamina' || t.state === 'collecting')) {
      const hid = t.dreamina?.history_record_id;
      if (t.cancel_requested) { const c = updateTask(t.id, t => { t.state = 'cancelled'; t._note = `cancelled while with Dreamina; it keeps generating record ${hid} and the result stays in the account's history (session ${t.dreamina?.workspace_url || '-'}); the service no longer collects it`; }); if (c) writeResult(c); log(`task ${t.id} cancelled`); continue; }
      const sub = reads.get(t.id) || { ...t.dreamina }; reads.set(t.id, sub);
      try {
        const files = await collectJob(B.page, t.job, sub, t.out_dir, async () => { updateTask(t.id, x => { x.state = 'collecting'; x._note = 'Dreamina is done; downloading'; }); });
        const rec = RECS.get(hid);
        if (rec && (rec.status !== t.dreamina?.status || progressOf(rec) !== t.dreamina?.progress)) updateTask(t.id, x => { if (!x.dreamina) return false; x.dreamina.status = rec.status; x.dreamina.progress = progressOf(rec); });
        if (files) {
          const d = updateTask(t.id, x => { x.state = 'done'; x.outputs = files; x._note = `${files.length} file(s)`; x.seconds_with_dreamina = Math.round((Date.now() - Date.parse(x.dreamina.submitted_at)) / 1000); });
          if (d) writeResult(d); reads.delete(t.id); delete blocked[t.kind]; H.last_success = { time: now(), job: t.id }; log(`task ${t.id} done`); continue;
        }
        if (sub._seen && (!t.dreamina.last_seen || Date.now() - Date.parse(t.dreamina.last_seen) > 60000)) updateTask(t.id, x => { if (x.dreamina) x.dreamina.last_seen = new Date(sub._seen).toISOString(); });
        if (Date.now() - Date.parse(t.dreamina.collect_from || t.dreamina.submitted_at) > SVC.job_timeout_min[t.kind] * 60000) {
          // Past our timeout. While Dreamina still reports the record as generating it keeps the kind's slot on the
          // site anyway, so the task keeps waiting (checked once a minute) and fails only when it is lost: the
          // session page has not shown the record for lost_after_min. A status unchanged for a long time is not
          // lost: one take sat at status 20 for over 40 min under Dreamina's "Too many people are generating".
          sub._every = 60000;
          const lastSeen = Date.parse(t.dreamina.last_seen || t.dreamina.submitted_at);
          if (!rec && Date.now() - lastSeen > SVC.lost_after_min * 60000) {
            await B.page.screenshot({ path: path.join(t.out_dir, 'after.png') }).catch(() => {});
            fail(t.id, 'failed', new JobError(`lost: Dreamina's session page has not shown record ${hid} for ${SVC.lost_after_min} min`, { next: `look at the session ${t.dreamina.workspace_url || ''}; dw queue retry ${t.id} collects it again, or cancel it and add it again` }));
            reads.delete(t.id); delete blocked[t.kind]; continue;
          }
          if (!t.dreamina.overdue) updateTask(t.id, x => { x.dreamina.overdue = now(); x._note = `past ${SVC.job_timeout_min[t.kind]} min; Dreamina still reports status ${rec?.status ?? '?'}, so it keeps waiting (checked once a minute)`; });
          // Dreamina's own notice is drawn by the page, not in the session data: look at the session in a second tab
          // every few minutes, without moving the working page.
          if (t.dreamina.workspace_url && Date.now() - (sub._noticeAt || 0) > 300000) {
            sub._noticeAt = Date.now();
            const tab = await B.page.context().newPage().catch(() => null);
            if (tab) {
              try { await tab.goto(t.dreamina.workspace_url, { waitUntil: 'domcontentloaded', timeout: 30000 }); await sleep(6000);
                const txt = await tab.evaluate(() => document.body.innerText).catch(() => '');
                const m = txt.match(new RegExp(SEL.dreamina_notice_text, 'i')); const pr = txt.match(/(\d+)%\s*Dreaming/);
                updateTask(t.id, x => { x.dreamina.notice = m ? m[0] : null; x.dreamina.page_progress = pr ? Number(pr[1]) : null; x.dreamina.notice_read = now(); });
              } catch {} finally { await tab.close().catch(() => {}); }
            }
          }
        }
      } catch (e) {
        if (e instanceof JobError && e.retry) { log(`task ${t.id}: ${e.message}; trying again`); continue; }
        fail(t.id, 'failed', e); reads.delete(t.id); delete blocked[t.kind];
      }
    }
    // 2. Submit: one queue per kind, each with its own slot (max_running per kind, default 1: the site runs one
    // generation per kind at a time). An image and a video may run together, never two of one kind.
    for (const k of Object.keys(blocked)) if (Date.now() > blocked[k]) delete blocked[k];
    const ts = allTasks(), activeOf = k => ts.filter(t => t.kind === k && ACTIVE.includes(t.state)).length;
    const active = ts.filter(t => ACTIVE.includes(t.state)).length;
    const next = queuedInOrder().find(t => !blocked[t.kind] && activeOf(t.kind) < slots(t.kind));
    if (next) {
      const t = updateTask(next.id, t => { if (t.state !== 'queued') return false; t.state = 'submitting'; t.attempts += 1; t._note = `attempt ${t.attempts}`; });
      if (!t) continue;
      log(`task ${t.id} (${t.kind}) submitting, attempt ${t.attempts}`);
      fs.mkdirSync(t.out_dir, { recursive: true });
      try {
        const sub = await Promise.race([submitJob(B.page, t.job, t.out_dir, m => log(`task ${t.id}: ${m}`), activeOf(t.kind)),
          sleep(300000).then(() => { throw new JobError('stuck before Generate', { retry: true }); })]);
        const w = updateTask(t.id, x => {
          x.settings = sub.settings; x.page_used = sub.page_used; x.price_at_submit = sub.price_at_submit;
          x.unlimited_offered = sub.unlimited_offered; x.unlimited_used = sub.unlimited_used; x.toolbar_at_submit = sub.toolbar_at_submit;
          x.dreamina = { history_record_id: sub.history_record_id, submit_id: sub.submit_id, workspace_url: sub.workspace_url, submitted_at: sub.submitted_at, status: null, progress: null };
          x.state = 'waiting_on_dreamina'; x._note = `record ${sub.history_record_id}`;
        });
        log(`task ${t.id}: with Dreamina, record ${sub.history_record_id}${w?.cancel_requested ? ' (cancel asked; stops collecting next round)' : ''}`);
      } catch (e) {
        H.last_error = { time: now(), job: t.id, msg: e.message.split('\n')[0] };
        if (e instanceof ForeignBrowser) { H.needs = e.message; updateTask(t.id, x => { x.state = 'queued'; x.attempts -= 1; x._note = 'waits: ' + e.message; }); }
        else if (e.reason === 'not_free') fail(t.id, 'not_free', e);
        else if (e.reason === 'common_error' && !(t.common_error_retries >= 1)) {
          // Dreamina's "common error" came only when the kind's slot was held outside this queue (19:14, while the CLI
          // made pictures on the same account). Rule: wait as for a busy slot, then retry once; a second one fails.
          blocked[t.kind] = Date.now() + 60000;
          updateTask(t.id, x => { x.state = 'queued'; x.attempts -= 1; x.common_error_retries = (x.common_error_retries || 0) + 1; x.last_error = { at: now(), msg: e.message, reason: 'common_error' }; x._note = 'Dreamina said "common error"; retried once after the slot frees'; });
          log(`task ${t.id}: common error; retried once after the slot frees`);
        }
        else if (e.busy) { blocked[t.kind] = Date.now() + 60000; updateTask(t.id, x => { x.state = 'queued'; x.attempts -= 1; x._note = `waits: Dreamina runs one ${t.kind} at a time on the plan and one is running`; }); log(`task ${t.id} waits: ${e.message}`); }
        else if ((!(e instanceof JobError) || e.retry) && t.attempts <= SVC.retries) {
          updateTask(t.id, x => { x.state = 'queued'; x.last_error = { at: now(), msg: e.message.split('\n')[0] }; x._note = 'queued again after: ' + e.message.split('\n')[0]; });
          log(`task ${t.id} attempt ${t.attempts} failed: ${e.message.split('\n')[0]}; queued again`);
          if (!(e instanceof JobError)) { await drop(); await closeChrome().catch(() => {}); }
        } else fail(t.id, 'failed', e);
      }
      beat(); continue;
    }
    await sleep(3000);
  }
  log(`stop asked; closing (tasks with Dreamina stay waiting_on_dreamina and are collected on the next start)`); await drop(); await closeChrome().catch(() => {});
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
  ensureQueue(); migrate();
  const raw = typeof jobOrFile === 'string' ? readJson(jobOrFile) : jobOrFile;
  if (!raw) throw new Error('cannot read the job file');
  const job = normaliseJob(raw, typeof jobOrFile === 'string' ? path.dirname(path.resolve(jobOrFile)) : process.cwd());
  if (a['dry-run']) { console.log(JSON.stringify({ would_submit: job, settings: settingsFor(job), queue: Q.tasks }, null, 2)); return null; }
  // Resumable: the same job (same content) already queued, running or done is not added again.
  const key = crypto.createHash('sha1').update(JSON.stringify(job)).digest('hex').slice(0, 10);
  const same = allTasks().find(t => t.key === key && !['failed', 'cancelled', 'not_free'].includes(t.state));
  if (same) return same.id;
  const id = `${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${key}`;
  newTask(id, job, key);
  return id;
}
function jobState(id) { return readTask(id)?.state || 'unknown'; }
async function waitFor(id, timeoutS) {
  const end = Date.now() + timeoutS * 1000;
  while (Date.now() < end) {
    const st = jobState(id);
    if (FINAL.includes(st)) return { state: st, result: readJson(path.join(Q.outbox, id, 'result.json')) };
    if (st === 'unknown') return { state: st };
    await sleep(3000);
  }
  return { state: 'timeout' };
}

// ---------- dw queue: list, show, add, edit, move, cancel, retry, clear, status, watch ----------
const ago = iso => { const s = Math.round((Date.now() - Date.parse(iso)) / 1000); return s < 120 ? s + 's' : s < 7200 ? Math.round(s / 60) + 'm' : Math.round(s / 3600) + 'h'; };
const brief = t => ({ id: t.id, kind: t.kind, state: t.state, position: t.state === 'queued' ? queuedInOrder(t.kind).findIndex(x => x.id === t.id) + 1 : null,
  attempts: t.attempts, since: t.updated, created: t.created, record: t.dreamina?.history_record_id || null, outputs: (t.outputs || []).map(o => o.file),
  error: t.last_error?.msg || null, prompt: (t.job.prompt || '').slice(0, 70) });
function queueStatus() {
  const ts = allTasks(), h = health(), kinds = [...new Set(['image', 'video', ...ts.map(t => t.kind)])];
  const counts = {}; for (const t of ts) counts[t.state] = (counts[t.state] || 0) + 1;
  const per = {};
  for (const k of kinds) per[k] = { slots: slots(k),
    running: ts.filter(t => t.kind === k && ACTIVE.includes(t.state)).map(t => ({ id: t.id, stage: t.state, for: ago(t.updated),
      with_dreamina_for: t.dreamina?.submitted_at ? ago(t.dreamina.submitted_at) : null, record: t.dreamina?.history_record_id || null,
      dreamina_status: t.dreamina?.status ?? null, progress: t.dreamina?.progress ?? t.dreamina?.page_progress ?? null, overdue_since: t.dreamina?.overdue || null,
      dreamina_notice: t.dreamina?.notice || null, notice_read: t.dreamina?.notice_read || null, last_seen: t.dreamina?.last_seen || null, cancel_asked: !!t.cancel_requested, prompt: (t.job.prompt || '').slice(0, 60) })),
    queued: queuedInOrder(k).map((t, i) => ({ n: i + 1, id: t.id, waiting: ago(t.created), note: t.changes?.[t.changes.length - 1]?.note || null, prompt: (t.job.prompt || '').slice(0, 60) })) };
  return { service: { alive: h.alive, pid: h.pid || null, mode: h.mode || null, signed_in: h.signed_in ?? null, needs: h.needs || null, last_error: h.last_error || null, last_success: h.last_success || null },
    kinds: per, counts };
}
function printStatus(s) {
  const v = s.service;
  console.log(`service: ${v.alive ? `up (pid ${v.pid}, ${v.mode}, signed in ${v.signed_in})` : 'DOWN (start: dw serve)'}${v.needs ? `  NEEDS: ${v.needs}` : ''}`);
  for (const [k, q] of Object.entries(s.kinds)) {
    console.log(`\n${k} (${q.slots} at a time)`);
    if (!q.running.length) console.log('  running: -');
    for (const r of q.running) console.log(`  running: ${r.id}  ${r.stage} ${r.for}${r.with_dreamina_for ? `, Dreamina has held it ${r.with_dreamina_for}` : ''}${r.record ? `, record ${r.record}` : ''}${r.dreamina_status != null ? `, Dreamina status ${r.dreamina_status}` : ''}${r.progress != null ? `, ${r.progress}%` : ''}${r.overdue_since ? `, past our timeout ${ago(r.overdue_since)} ago, still waiting` : ''}${r.dreamina_notice ? `\n           Dreamina says: "${r.dreamina_notice}" (read ${ago(r.notice_read)} ago)` : ''}${r.cancel_asked ? ', CANCEL ASKED' : ''}\n           ${r.prompt}`);
    for (const q2 of q.queued) console.log(`  ${String(q2.n).padStart(3)}. ${q2.id}  waiting ${q2.waiting}  ${q2.prompt}`);
  }
  console.log('\ncounts: ' + Object.entries(s.counts).map(([k, n]) => `${k} ${n}`).join(', '));
  if (v.last_error) console.log(`last error: ${v.last_error.time} ${v.last_error.job || ''} ${v.last_error.msg}`);
}
function parseValue(v) { if (v === 'true') return true; if (v === 'false') return false; if (v === 'null') return null; if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v); return v; }
async function queueCmd(a) {
  ensureQueue(); migrate();
  const sub = a._[1], id = a._[2], out = o => console.log(JSON.stringify(o, null, 2));
  const need = () => { const t = id && readTask(id); if (!t) throw new Error(`no task ${id || '(give an id)'}; dw queue list shows them`); return t; };
  if (sub === 'list') {
    let ts = allTasks(); if (a.state) ts = ts.filter(t => a.state.split(',').includes(t.state)); if (a.kind) ts = ts.filter(t => t.kind === a.kind);
    ts.sort((x, y) => x.created.localeCompare(y.created));
    if (a.json) { out(ts.map(brief)); return 0; }
    for (const b of ts.map(brief)) console.log(`${b.id}  ${b.kind.padEnd(5)} ${b.state.padEnd(19)} ${b.position ? '#' + b.position + ' ' : ''}${ago(b.since)} ago  ${b.error ? 'error: ' + b.error.slice(0, 60) : b.prompt}`);
    return 0;
  }
  if (sub === 'show') { const t = need(); out({ ...t, result: readJson(path.join(t.out_dir, 'result.json')) }); return 0; }
  if (sub === 'add') { if (!id) throw new Error('dw queue add <job.json>'); const nid = submit(id, a); if (nid) console.log(a.json ? JSON.stringify(brief(readTask(nid))) : nid); return 0; }
  if (sub === 'edit') {
    need(); const sets = a.set || []; if (!sets.length) throw new Error('dw queue edit <id> --set key=value [--set ...]');
    const t = updateTask(id, t => {
      if (t.state !== 'queued') throw new Error(`task ${id} is ${t.state}; only a queued task can be edited`);
      const j = { ...t.job };
      for (const kv of sets) { const i = kv.indexOf('='); if (i < 1) throw new Error('--set takes key=value'); const k = kv.slice(0, i); j[k] = parseValue(kv.slice(i + 1)); if (k === 'prompt') delete j.prompt_file; }
      if (j.kind !== t.kind) throw new Error('kind cannot change; cancel it and add a new task');
      t.job = normaliseJob(j, process.cwd()); t._note = 'edited: ' + sets.join(', ');
    });
    out(brief(t)); return 0;
  }
  if (sub === 'move') {
    const t = need(); if (t.state !== 'queued') throw new Error(`task ${id} is ${t.state}; only a queued task can move`);
    const q = queuedInOrder(t.kind).filter(x => x.id !== id);
    const n = a.top ? 1 : Number(a.to); if (!(n >= 1)) throw new Error('dw queue move <id> --to <n> | --top');
    q.splice(Math.min(n, q.length + 1) - 1, 0, t);
    q.forEach((x, i) => updateTask(x.id, y => { if (y.state !== 'queued') return false; if (y.position === i + 1 && x.id !== id) return false; y.position = i + 1; if (x.id === id) y._note = `moved to ${i + 1} in the ${t.kind} queue`; }));
    out(queuedInOrder(t.kind).map((x, i) => ({ n: i + 1, id: x.id }))); return 0;
  }
  if (sub === 'cancel') {
    need();
    const t = updateTask(id, t => {
      if (t.state === 'queued') { t.state = 'cancelled'; t._note = 'cancelled while queued; nothing was sent to Dreamina'; return; }
      if (ACTIVE.includes(t.state)) { t.cancel_requested = true; t._note = 'cancel asked'; return; }
      throw new Error(`task ${id} is already ${t.state}`);
    });
    if (t.state === 'cancelled') writeResult(t);
    out({ id, state: t.state, note: t.state === 'cancelled' ? 'removed from the queue; nothing was sent to Dreamina'
      : `the service stops collecting it within seconds and marks it cancelled. Dreamina cannot be stopped from here: ${t.dreamina?.history_record_id ? `record ${t.dreamina.history_record_id} keeps generating and its result stays in the account's history` : 'if Generate was already pressed, the result appears in the account history'}; it still holds the ${t.kind} slot on Dreamina until it ends` });
    return 0;
  }
  if (sub === 'retry') {
    need();
    const t = updateTask(id, t => {
      if (!FINAL.includes(t.state) || t.state === 'done') throw new Error(`task ${id} is ${t.state}; retry is for failed, not_free or cancelled tasks`);
      if (t.dreamina?.history_record_id && /no result within/.test(t.last_error?.msg || '')) { t.state = 'waiting_on_dreamina'; t.dreamina.collect_from = now(); t._note = 'retry: collect the same record again (not submitted again)'; }
      else { t.state = 'queued'; t.dreamina = null; t.attempts = 0; t.position = (queuedInOrder(t.kind).pop()?.position || 0) + 1; t._note = 'retry: queued again at the end'; }
      t.cancel_requested = false; t.last_error = null;
    });
    out(brief(t)); return 0;
  }
  if (sub === 'clear') {
    const st = a.state; if (!['done', 'failed', 'cancelled', 'not_free'].includes(st)) throw new Error('dw queue clear --state done|failed|cancelled|not_free');
    const gone = [];
    for (const t of allTasks().filter(t => t.state === st)) { const unlock = lockTask(t.id); try { fs.unlinkSync(taskFile(t.id)); event({ id: t.id, from: st, to: null, note: 'cleared (outbox folder kept)' }); gone.push(t.id); } finally { unlock(); } }
    out({ cleared: gone.length, ids: gone, note: 'records removed; their outbox folders and files are kept' }); return 0;
  }
  if (sub === 'status') { const s = queueStatus(); if (a.json) out(s); else printStatus(s); return 0; }
  if (sub === 'watch') {
    const every = Number(a.every || 3) * 1000, end = a.for ? Date.now() + Number(a.for) * 1000 : Infinity;
    while (Date.now() < end) { process.stdout.write('\x1b[2J\x1b[H'); console.log(`dw queue watch, ${new Date().toLocaleTimeString()} (Ctrl-C ends)\n`); printStatus(queueStatus()); await sleep(every); }
    return 0;
  }
  throw new Error('dw queue list|show|add|edit|move|cancel|retry|clear|status|watch (dw --help)');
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
  if (cmd === 'stop') { ensureQueue(); fs.writeFileSync(Q.stop, now()); console.log('stop asked; the service ends after the job it is submitting (jobs already with Dreamina are collected on the next start)'); return 0; }
  if (cmd === 'doctor') return await doctor();
  if (cmd === 'queue') return await queueCmd(a);
  if (cmd === 'signin') return await signin();
  if (cmd === 'status') {
    const id = a._[1];
    if (!id) { const h = health(); console.log(JSON.stringify(h, null, 2)); return h.alive ? 0 : 1; }
    ensureQueue(); migrate(); const t = readTask(id);
    console.log(JSON.stringify({ id, state: t?.state || 'unknown', task: t ? brief(t) : null, result: readJson(path.join(Q.outbox, id, 'result.json')) }, null, 2)); return 0;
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
