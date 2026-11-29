# Roadmap

- [x] Real render jobs saved in the database (studio queue reads/writes them live)
- [x] Worker API endpoints the recorder calls (claim, progress, upload, complete, fail)
- [x] Self-hosted recorder worker (Playwright + FFmpeg, Docker) in `worker/`
- [x] Download + in-app playback of finished MP4s
- [x] Shared worker token secret
- [x] Deploy worker to Google Cloud Run (user completed deployment)
- [x] Native 1920×1200 desktop 16:10 capture, exports, and matching laptop frames
- [x] Public Terms of Service and Privacy Policy pages with navigation links
- [ ] Redeploy updated worker on Google Cloud Run (user's hosting account)
- [x] On-demand authenticated recording requests instead of idle background polling
- [ ] Connect WORKER_URL and redeploy with request billing, minimum 0 and maximum 1 instance (user's Google account)
- [ ] Ads (later — user will decide network)
