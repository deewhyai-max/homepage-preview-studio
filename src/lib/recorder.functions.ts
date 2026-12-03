import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";

/** Keep the request open until rendering ends; never send WORKER_TOKEN to the browser. */
export const startRecorder = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(z.object({ jobId: z.string().uuid() }))
  .handler(async ({ data, context }) => {
    const workerUrl = process.env["WORKER_URL"];
    const token = process.env["WORKER_TOKEN"];
    if (!process.env["SUPABASE_URL"] && (!workerUrl || !token)) {
      return { ok: false, error: "The recorder is not connected yet. Please try again later." };
    }

    const { data: job, error } = await context.supabase
      .from("render_jobs")
      .select("id, status")
      .eq("id", data.jobId)
      .eq("user_id", context.userId)
      .maybeSingle();
    if (error || !job) return { ok: false, error: "Recording not found." };
    if (job.status !== "queued") return { ok: true };

    if (!workerUrl || !token) {
      return { ok: false, error: "The recorder is not connected yet. Please try again later." };
    }
    const url = new URL(workerUrl);
    if (
      url.protocol !== "https:" ||
      !url.hostname.endsWith(".run.app") ||
      url.username ||
      url.password
    ) {
      return { ok: false, error: "The recorder connection needs updating." };
    }
    try {
      const response = await fetch(new URL("/render", url), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ jobId: data.jobId }),
        signal: AbortSignal.timeout(26 * 60_000),
      });
      // Consume the response so the Cloud Run request remains active through upload and completion.
      await response.text();
      if (response.ok) return { ok: true };
    } catch {
      // A transport failure does not mean an in-progress recording failed.
    }
    return {
      ok: false,
      error: "Couldn't reach the recorder. Your recording is saved; try starting it again.",
    };
  });
