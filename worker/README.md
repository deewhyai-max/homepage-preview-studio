# Deewhy HQ Preview Recorder

Self-hosted worker that turns queued Studio jobs into real MP4s (Playwright Chromium + FFmpeg).
It talks only to the app's `/api/public/worker/*` endpoints using `WORKER_TOKEN` — no database keys.

## Google Cloud Run: on-demand (default)

The app calls authenticated `POST /render` for one saved job. The worker keeps that
request open through capture, retries, encoding and upload, then responds. It does
not poll while idle. Only the app server knows the worker token; the browser never
sends it to Google. Repeated requests cannot claim a job already being rendered.

Build from the project root. After syncing the latest source in Cloud Shell:

```bash
cp worker/Dockerfile Dockerfile
read -rsp 'Worker token (same value as the app secret): ' WORKER_TOKEN; echo
gcloud run deploy deewhy-recorder \
  --source . --clear-base-image --region us-central1 \
  --allow-unauthenticated --ingress all \
  --cpu 2 --memory 2Gi --concurrency 1 --timeout 1800 \
  --min-instances 0 --max-instances 1 --cpu-throttling \
  --no-cpu-boost \
  --set-env-vars "APP_URL=https://scroll-to-scene.lovable.app,WORKER_MODE=on-demand,WORKER_CONCURRENCY=1,WORKER_TOKEN=$WORKER_TOKEN"
unset WORKER_TOKEN
```

The public Google endpoint is necessary for the app's server to reach it; `/render`
still requires the shared token. Store the resulting HTTPS `.run.app` service URL
as the app's `WORKER_URL` secret and publish the app. Retain the existing
`WORKER_TOKEN` in the app. Do not use the previous inactive service URL unless that
service is redeployed successfully.

Use **request-based billing**, minimum instances **0**, maximum instances **1**,
and concurrency **1**. No background CPU or always-on instance is needed. Google
can still charge for rendering, builds, container images, network and storage;
scale-to-zero is not a guarantee of free usage or a hard monetary spending cap.
Check Billing budgets/alerts and delete unused older always-on services separately.

The app dispatch request remains open while rendering. Interrupted connections
can leave a saved job queued; reopen Studio or use its Start button to dispatch
again. A completed/running job is not captured twice. This is not a durable task
queue: a future Cloud Tasks integration would be needed for guaranteed dispatch
independent of browser/proxy connection lifetime.

## Always-on hosts (Railway / Render / Fly.io / local laptop)
1. Build from the **project root**: `docker build -f worker/Dockerfile -t deewhy-recorder .`
2. Environment variables:
   - `APP_URL` — your published app address, e.g. `https://yourapp.lovable.app`
   - `WORKER_TOKEN` — same value as the app's `WORKER_TOKEN` secret
   - `WORKER_MODE=poll` — explicitly enable background polling on these hosts
   - optional: `WORKER_CONCURRENCY` (1 per ~2 vCPU / 2 GB RAM), `RECORDER_GPU=1` on GPU machines
3. Health check: `GET /` on `PORT` (8080).
Recommended size: 2 vCPU, 2–4 GB RAM.

## Local test (no app needed)
```
cd worker && npm install
npm run record -- https://stripe.com out.mp4 --speed normal
```
`npm install` also downloads a private copy of FFmpeg, so nothing has to be
installed system-wide. The recorder looks for the encoder in this order:
`FFMPEG_PATH` → the copy bundled by `ffmpeg-static` → `ffmpeg` on `PATH`.

**Windows:** if `npx playwright install chromium` fails on your network, point
the recorder at the browser you already have instead:

```cmd
set CHROMIUM_PATH=C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe
npm run record -- https://example.com out.mp4 --speed normal
```

The video lands in the `worker` folder as `out.mp4`.
