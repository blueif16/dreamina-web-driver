# dreamina-web-driver

`dw` lets scripts and coding agents use Dreamina's image and video models (GPT Image 2.5 and Seedance 2.0 on
[dreamina.capcut.com](https://dreamina.capcut.com)) through the Dreamina website, signed in as you.

Some Dreamina plans, such as unlimited generation, only apply on the website. Dreamina's own CLI and API don't get
them. With `dw`, a script writes a job file and gets the finished image or video back, and the website does the
generating on your plan.

## Before you use it

Dreamina's [Terms of Service](https://dreamina.capcut.com/clause/dreamina-terms-of-service) (last updated
22 January 2026) say you may not "use automated scripts or other technologies to collect information from or
otherwise interact with the Services". This tool does exactly that, on your own account. Read the terms and decide
for yourself. If you use it, the risk to your account is yours.

## How it works

A background service (`dw serve`) starts Chrome without a window, on a Chrome profile that only this tool uses. You
sign in to Dreamina in that profile once, by hand, and the profile remembers it.

Jobs wait in a queue, and each kind has its own: images in one, videos in the other. Each queue sends one job at a
time, because Dreamina's unlimited plan will make an image and a video at once but refuses a second job of the same
kind. A job goes through two steps. First the service opens the Dreamina page, picks the model and the settings,
attaches your reference files, types the prompt and clicks Generate. Dreamina answers with a record id, which the
service saves in the job's record, and the page is free again. Then, while Dreamina works, the service checks on
the job by loading that job's own session page and reading the result from it. When the result is there, it
downloads the files and writes a `result.json` next to them. It never calls Dreamina's API on its own; it only reads
what the page itself receives.

Every job has a record in `var/queue/tasks/`, and each change to a job adds one line to `var/queue/events.jsonl`. If
the service stops or restarts in the middle, jobs that Dreamina already has are collected when it starts again.
They aren't sent a second time.

Before it clicks Generate, the service checks that the job will be free. The page's "Unlimited" switch has to be on
and the price has to read 0. If either check fails, nothing is sent and the job fails with `not_free`. You can spend
credits on purpose by setting `"unlimited": false` in the job.

## Setup

You need Node.js 22 or newer and Google Chrome or Chromium.

```bash
git clone https://github.com/blueif16/dreamina-web-driver
cd dreamina-web-driver
npm install                                   # Playwright (playwright-core); no browser download
cp config/local.example.json config/local.json
./dw doctor                                   # lists anything missing and how to fix it
./dw signin                                   # a Chrome window opens: sign in to Dreamina yourself
nohup ./dw serve >/dev/null 2>&1 &            # start the service once
```

`config/local.json` holds the settings for your machine: where Chrome is, the profile folder, the port, the queue
folder and the upload acknowledgment (below). Each key is explained in `config/local.example.json`, and the defaults
should work on Windows, WSL and Linux. On WSL2 with Chrome on Windows, WSL has to use mirrored networking, and
`dw doctor` checks that for you.

## Commands

| Command | What it does |
|---|---|
| `dw doctor` | Checks Node, the config, Chrome, Playwright, the profile, the queue, the service, your sign-in, and whether your plan makes the default settings free |
| `dw signin` | Opens a Chrome window so you can sign in (it waits up to 10 minutes) |
| `dw serve` | Starts the service. Only one copy can run |
| `dw stop` | Stops the service after the job it is submitting. Jobs Dreamina already has are collected on the next start |
| `dw status [id]` | Shows the service's health, or the state of one job |
| `dw submit job.json` | Adds a job to the queue and prints its id. The same job submitted twice gets the same id |
| `dw wait id` | Waits for a job. Exits 0 when it is done, 1 when it failed and 2 on timeout |
| `dw image --prompt-file p.txt --out dir` | Submits an image job, waits, and copies the files to `dir` |
| `dw video --prompt-file p.txt --duration 8 --out dir` | The same for a video |
| `dw queue status` | Shows what each kind's queue is running, what waits behind it, and the counts. `dw queue watch` keeps it on screen |
| `dw queue list` / `dw queue show id` | Lists jobs (filter with `--state` and `--kind`), or shows one job's record |
| `dw queue edit id --set key=value` | Changes a job that hasn't started yet, such as its prompt or duration |
| `dw queue move id --to n` | Moves a job within its kind's queue. `--top` puts it first |
| `dw queue cancel id` | Removes a waiting job. A job Dreamina already has keeps generating in your account, but the service stops collecting it |
| `dw queue retry id` | Runs a failed, `not_free` or cancelled job again. A job that timed out is collected again, not sent again |
| `dw queue clear --state done` | Deletes the records in that state. The output files stay |

`dw queue add job.json` is the same as `dw submit`. Add `--json` to any `dw queue` command to get output a script
can read. `dw --help` lists every option. `--dry-run` on `submit`, `image`, `video` and `serve` prints what would happen
without doing it.

## The job file

```json
{
  "kind": "video",
  "prompt_file": "prompt.txt",
  "model": "seedance_2.0",
  "ref_videos": ["blocking.mp4"],
  "ref_images": ["look.png"],
  "ratio": "16:9",
  "resolution": "720P",
  "duration": 8
}
```

`kind` is `image` or `video`. Give the prompt either as `prompt` or as `prompt_file`. Image models are
`gpt_image_2.5` (Flare) and `gpt_image_2.5_sunburst`, and image references go in `refs`. Video models are
`seedance_2.0` and `seedance_2.0_fast`, and video jobs take `ref_videos` and `ref_images`. Paths are relative to the
job file. Anything you leave out comes from `service.json`. A video's `duration` is in seconds, from 4 to 15.

Each job gets a folder, `var/queue/outbox/<id>/`. It holds the files, `result.json` and screenshots from just before
Generate and just after. `result.json` has the settings the page really used, the price it showed, Dreamina's record
id, every output with its size and SHA-1 hash, and when a job fails, the error and what to do next.

## Limits

- It has only been tested with Chrome on Windows, driven from WSL2 with mirrored networking. Chrome and Node both
  on Windows, both on Linux, and macOS should work but haven't been tried.
- It reads the Dreamina page by its labels and test ids, all kept in `selectors.json`. When Dreamina changes the
  page, the jobs fail until that file is updated.
- Which settings your plan makes free depends on your account. When this was written it was GPT Image 2.5 at 1K
  Medium and Seedance 2.0 at 720P. If yours are different, change `defaults` in `service.json`.
- Dreamina's unlimited plan makes an image and a video at the same time, but not two of the same kind. That's why
  each kind has its own queue with one running slot (`max_running` in `service.json`). Anything else that generates
  on the same account takes that slot too, such as Dreamina's CLI or a job you start on the website by hand. When
  Dreamina refuses for that reason, the job goes back to its place in its queue and waits. Nothing fails.
- Before some video jobs, Dreamina asks you to agree that you hold the rights to what you upload. By default the job
  stops there and saves a screenshot of the question. The service will only click Agree for you if you set
  `accept_upload_acknowledgment` to `true` in `config/local.json`.
- A slow job doesn't fail just because it is taking long. While Dreamina still shows it as generating, the service
  keeps waiting. It gives up only when the job has disappeared from its session page for 10 minutes.
- Every job shows up in your Dreamina history, like one you started by hand.
- Dreamina's content filter still applies. A refused output fails the job and `result.json` says why.

## For coding agents

If an agent is going to run this for you, point it at [AGENTS.md](AGENTS.md).

## Licence

MIT. See [LICENSE](LICENSE).
