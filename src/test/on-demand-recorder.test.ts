// @vitest-environment node
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recorderHandler } from "../../worker/src/http";

const jobId = "11111111-1111-4111-8111-111111111111";
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  })));
});

async function setup(render = vi.fn(async (_jobId: string) => {})) {
  const server = createServer(recorderHandler({ token: "test-token", concurrency: 1, render, healthy: () => true }));
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No test server address");
  const url = `http://127.0.0.1:${address.port}`;
  const post = (body: unknown, token = "test-token") => fetch(`${url}/render`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { url, post, render };
}

describe("on-demand recording", () => {
  it("performs no recording on startup or health checks", async () => {
    const { url, render } = await setup();
    expect(await (await fetch(url)).json()).toEqual({ ok: true, running: 0 });
    expect(render).not.toHaveBeenCalled();
  });
  it("rejects unauthorized triggers without starting a recording", async () => {
    const { post, render } = await setup();
    expect((await post({ jobId }, "wrong-token")).status).toBe(401);
    expect(render).not.toHaveBeenCalled();
  });
  it("validates the job ID before rendering", async () => {
    const { post, render } = await setup();
    expect((await post({ jobId: "not-a-job" })).status).toBe(400);
    expect(render).not.toHaveBeenCalled();
  });
  it("records only the requested job and ends the HTTP request after completion", async () => {
    let finish: (() => void) | undefined;
    const render = vi.fn((_id: string) => new Promise<void>((resolve) => { finish = resolve; }));
    const { post, url } = await setup(render);
    let responded = false;
    const pending = post({ jobId }).then((response) => { responded = true; return response; });
    await vi.waitFor(() => expect(render).toHaveBeenCalledWith(jobId));
    expect(responded).toBe(false);
    expect(await (await fetch(url)).json()).toEqual({ ok: true, running: 1 });
    if (!finish) throw new Error("Render did not start");
    finish();
    expect(await (await pending).json()).toEqual({ ok: true });
    expect(await (await fetch(url)).json()).toEqual({ ok: true, running: 0 });
    expect(render).toHaveBeenCalledTimes(1);
  });
  it("rejects a concurrent render instead of exceeding the configured capacity", async () => {
    let finish: (() => void) | undefined;
    const render = vi.fn((_id: string) => new Promise<void>((resolve) => { finish = resolve; }));
    const { post } = await setup(render);
    const pending = post({ jobId });
    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1));
    expect((await post({ jobId })).status).toBe(503);
    if (!finish) throw new Error("Render did not start");
    finish();
    await pending;
    expect(render).toHaveBeenCalledTimes(1);
  });
});