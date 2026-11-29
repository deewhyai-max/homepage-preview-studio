import { timingSafeEqual, createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

export interface HttpRecorderOptions {
  token: string;
  concurrency: number;
  render: (jobId: string) => Promise<void>;
  healthy: () => boolean;
}

/** A render stays inside its HTTP request, so request-based Cloud Run grants CPU until it finishes. */
export function recorderHandler(options: HttpRecorderOptions) {
  let active = 0;
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "GET" && req.url === "/") {
      const ok = options.healthy();
      reply(ok ? 200 : 503, { ok, running: active });
      return;
    }
    if (req.method !== "POST" || req.url !== "/render") {
      reply(404, { error: "Not found" });
      return;
    }
    const digest = (value: string) => createHash("sha256").update(value).digest();
    if (!options.token || !timingSafeEqual(digest(req.headers.authorization ?? ""), digest(`Bearer ${options.token}`))) {
      reply(401, { error: "Unauthorized" });
      return;
    }
    let bytes = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      const buffer = Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > 4096) {
        reply(413, { error: "Body too large" });
        return;
      }
      chunks.push(buffer);
    }
    let jobId: unknown;
    try {
      const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (body && typeof body === "object" && "jobId" in body) jobId = body.jobId;
    } catch {
      reply(400, { error: "Invalid JSON" });
      return;
    }
    if (typeof jobId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(jobId)) {
      reply(400, { error: "Invalid job ID" });
      return;
    }
    if (active >= options.concurrency) {
      reply(503, { error: "Recorder busy" });
      return;
    }
    active++;
    try {
      await options.render(jobId);
      reply(200, { ok: true });
    } catch {
      reply(500, { error: "Recording request failed" });
    } finally {
      active--;
    }
  };
}