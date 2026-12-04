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

- Never run a second service. There is one per machine; a lock refuses a second copy. Don't get around it, and don't
  start another copy on another port, with another queue or against the same profile.
- If the service is already alive, use it. Don't restart it to "make sure".
- If `dw status` shows `needs`, a sign-in window has opened. Tell the person, and wait.

## 4. Generate

Before you add work, run `./dw queue status --json`. It shows what each kind's queue is running and how many jobs
wait. Then use only these commands:

```bash
./dw image --prompt-file p.txt [--ref a.png] --out out/            # image: submit, wait, copy the files
./dw video --prompt-file p.txt --duration 8 [--ref-video v.mp4] [--ref-image i.png] --out out/
id=$(./dw submit job.json); ./dw wait "$id" --timeout 1800         # the same, as two steps
./dw queue status --json                                           # each kind: running job, its stage, what waits
./dw queue list --json [--state queued,failed] [--kind video]      # jobs; ./dw queue show <id> --json for one
./dw queue edit <id> --set prompt=... | move <id> --top | cancel <id> | retry <id>
```

- Read `result.json` (in `--out`, or in `var/queue/outbox/<id>/`). `pass` tells you whether it worked, `outputs`
  lists the files, and on failure `error`, `reason` and `next_action` tell you what to do.
- Each kind (image, video) has its own queue with one running slot, because Dreamina's unlimited plan runs one
  generation per kind at a time. You may queue several jobs; they run in order within their kind. If Dreamina still
  refuses with "up to 1 generation at a time", the job goes back to its place and waits. That is normal: don't
  resubmit, cancel or report it as a failure.
- Anything that generates on the same account outside the queue (Dreamina's CLI, a job started on the web page by
  hand) takes that kind's slot. Don't run those beside the queue unless the person wants it; queued jobs of that kind
  wait meanwhile.
- A job's states are queued, submitting, waiting_on_dreamina, collecting, then done, or failed, not_free or
  cancelled. Every change is a line in `var/queue/events.jsonl`. After a restart, jobs Dreamina already has are
  collected, not sent again, so never resubmit a job because the service restarted.
- `cancel` on a job Dreamina already has only stops the collecting: Dreamina finishes it in the account and it holds
  that kind's slot on Dreamina until it ends. Use `retry` on a timed-out job; it collects, it doesn't resubmit.
- Use `--dry-run` to see the settings a job would use without sending it.
- A video's duration must be 4 to 15 seconds.

## Never

- Never drive the Dreamina page yourself. That means no Playwright, Puppeteer, browser extension, screenshot-clicking
  or calls to Dreamina's API, and no attaching to the service's Chrome on its debugging port. If the driver can't do
  something, tell the person.
- Never run a second `dw serve`, whatever port or queue folder.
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
| `a browser that dw did not start answers on port` | Something else (another tool's Chrome, the person's browser) holds the port. dw left it alone | Don't close it. Set a free `port` in `config/local.json`, or ask the person |
| `reason: "common_error"` | Dreamina refused twice with "common error" and no reason. It has come when the kind's slot was held outside the queue | Check that nothing else generates on the account, then `./dw queue retry <id>` |
| `lost:` in `error` | Past the timeout, Dreamina's session page stopped showing the job for 10 minutes. A job still generating is never failed for time | Look at the session page named in `next_action`; `./dw queue retry <id>` collects it again (nothing is resubmitted) |
| `dw wait` exits 2 | Your wait timed out. The job may still be running | Run `./dw queue show <id>`; don't submit it again |

Other screenshots in the job folder: `before_submit.png` is the page just before Generate, and `after.png` is the page
at the end. The service log is `var/queue/serve.log`.

## Stopping

`./dw stop` stops the service after the job it is submitting and closes its Chrome. Jobs Dreamina already has keep their
records in `var/queue/tasks/` and are collected on the next `dw serve`. Don't kill the process or Chrome unless
`dw stop` has had a few minutes and `dw status` still shows it alive. To wait for it to end, poll `./dw status` until
`alive` is false. Don't loop on `pgrep -f dw`, because that also matches your own shell.
