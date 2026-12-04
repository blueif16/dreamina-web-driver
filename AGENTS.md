# AGENTS.md: using dreamina-web-driver

You are a coding agent working for the person who owns the Dreamina account. This tool lets you generate images and
videos on their account through a queue. You never touch the web page yourself. Follow these steps in order.

## 1. Check the machine

Run `./dw doctor` in the repo folder. It prints JSON: one entry per check, with `ok`, `info` and, when it fails,
`fix`.

- Do what each `fix` says, then run `./dw doctor` again. Install missing things only if the person allows installs
  (Node 22 or newer, Chrome or Chromium, `npm install`).
- If `config/local.json` is missing, copy `config/local.example.json` to it. Change a key only when doctor shows
  the default is wrong for this machine, such as a Chrome path or a port already in use.
- Never commit `config/local.json`, the `var/` folder or the Chrome profile folder. The profile holds the
  person's sign-in.
- Before you set the person up, tell them that Dreamina's Terms of Service forbid using "automated scripts or other
  technologies to ... interact with the Services" (see README.md) and let them decide whether to go on.

## 2. The person signs in, once

If doctor says the profile folder is missing or the account is not signed in, ask the person to run `./dw signin`
themselves (or run it for them and tell them a window is open). They sign in to Dreamina in that window.

- Never type, ask for, store or read a password, a code or a cookie. If the person offers credentials, decline:
  the sign-in happens in the window, by them.
- `dw signin` waits up to 10 minutes and then exits. Exit 0 means signed in.

## 3. Start the service, once

```bash
nohup ./dw serve >/dev/null 2>&1 &
./dw status        # "alive": true, "signed_in": true
```

- Run one service per machine. A lock refuses a second copy. Don't try to get around it, and don't start a second
  copy on another port or with another queue against the same profile.
- If the service is already alive, use it. Don't restart it to "make sure".
- If `dw status` shows `needs`, a sign-in window has opened. Tell the person, and wait.

## 4. Generate

Use only these commands:

```bash
./dw image --prompt-file p.txt [--ref a.png] --out out/            # image: submit, wait, copy the files
./dw video --prompt-file p.txt --duration 8 [--ref-video v.mp4] [--ref-image i.png] --out out/
id=$(./dw submit job.json); ./dw wait "$id" --timeout 1800         # the same, as two steps
./dw status "$id"                                                  # one job's state and result
```

- Read `result.json` (in `--out`, or in `var/queue/outbox/<id>/`). `pass` tells you whether it worked, `outputs`
  lists the files, and on failure `error`, `reason` and `next_action` tell you what to do.
- You may queue several jobs. The service submits them in order and collects each result when Dreamina finishes it.
  Dreamina's unlimited plan runs one generation per kind at a time (one image and one video together, never two
  videos). When Dreamina refuses with "up to 1 generation at a time", the job goes back to its place in the queue
  and only that kind waits. That is normal: don't resubmit it, cancel it or treat it as a failure.
- A job Dreamina has accepted shows under `waiting_on_dreamina` in `./dw status`. After a restart such jobs are
  collected, not sent again, so never resubmit a job just because the service restarted.
- Use `--dry-run` to see the settings a job would use without sending it.
- A video's duration must be 4 to 15 seconds.

## Never

- Never drive the Dreamina page yourself. That means no Playwright, Puppeteer, browser extension, screenshot-clicking
  or calls to Dreamina's API, and no attaching to the service's Chrome on its debugging port. If the driver can't do
  something, tell the person.
- Never open a second Chrome on the tool's profile while the service runs.
- Never click a terms or consent dialog for the person. The upload Acknowledgment is clicked only when the account
  holder has set `accept_upload_acknowledgment` to `true` in `config/local.json`. Don't set it yourself; ask them.
- Never set `"unlimited": false`, which spends credits, unless the person told you to for that job.
- Don't edit `selectors.json` or `dw.cjs` to get a single job through. If the page has changed, report it with the
  screenshots.

## When a job fails

| What you see | What it means | What to do |
|---|---|---|
| `reason: "not_free"`, `not_free.png` | The page would have charged credits: the Unlimited switch was off or missing, or the price wasn't 0. Nothing was sent | Look at `price_read` and the screenshot. Change to settings the plan covers (README, Limits), or ask the person whether to spend credits with `"unlimited": false` |
| `reason: "bad_duration"` | The duration is outside 4 to 15 s | Fix the duration |
| `Acknowledgment` in `error`, `acknowledgment.png` | Dreamina asks the account holder to agree to its terms for uploads | Show the person the screenshot. They agree once themselves, or set the config switch |
| `not signed in`, or `needs` in `dw status` | The sign-in has expired | Ask the person to sign in (step 2) |
| `Community Guidelines`, `violates` | Dreamina's filter refused the prompt or the output | Change the prompt. Don't resubmit it unchanged |
| `not found`, `not offered`, `settings button`, `selectors.json` | The page changed, or the setting doesn't exist for that model | Send the person the error and `before_submit.png` / `after.png` |
| `no result within N min` | Dreamina was slow or stuck. The service has already retried | Look at `after.png` and `last_record.json`, then try once more |
| `a browser that dw did not start answers on port` | Something else (another tool's Chrome, the person's browser) holds the port. dw left it alone | Don't close it. Set a free `port` in `config/local.json`, or ask the person |
| `dw wait` exits 2 | Your wait timed out. The job may still be running | Run `./dw status <id>`; don't submit it again |

Other screenshots in the job folder: `before_submit.png` is the page just before Generate, and `after.png` is the page
at the end. The service log is `var/queue/serve.log`.

## Stopping

`./dw stop` stops the service after the job it is submitting and closes its Chrome. Jobs Dreamina already has stay
in `var/queue/running/` and are collected on the next `dw serve`. Don't kill the process or Chrome unless
`dw stop` has had a few minutes and `dw status` still shows it alive. To wait for it to end, poll `./dw status` until
`alive` is false. Don't loop on `pgrep -f dw`, because that also matches your own shell.
