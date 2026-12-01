import { Server } from "@modelcontextprotocol/server";
import { getRandomPort } from "get-port-please";
import { expect, it, vi } from "vitest";

import { type Logger, startHTTPServer } from "./startHTTPServer.js";

// Regression: Node never awaits a request listener, so a throw that no handler
// caught surfaced as an unhandled rejection - killing the process under Node's
// default - and left the request hanging. A logger that throws stands in for
// anything a handler does not expect: a DELETE logs before it does anything
// else, outside every local guard.
it("answers a throw that escapes the handlers with a 500 instead of an unhandled rejection", async () => {
  const port = await getRandomPort();

  const unhandledRejections: unknown[] = [];
  const onUnhandledRejection = (reason: unknown) => {
    unhandledRejections.push(reason);
  };
  process.on("unhandledRejection", onUnhandledRejection);

  const logger = {
    error: vi.fn(),
    info: vi.fn(() => {
      throw new Error("logger unavailable");
    }),
  } satisfies Logger;

  const httpServer = await startHTTPServer({
    createServer: async () =>
      new Server({ name: "test", version: "1.0.0" }, { capabilities: {} }),
    logger,
    port,
  });

  try {
    const response = await fetch(`http://localhost:${port}/mcp`, {
      method: "DELETE",
      signal: AbortSignal.timeout(2_000),
    });

    expect(response.status).toBe(500);
    expect(await response.text()).toBe("Internal Server Error");

    expect(logger.error).toHaveBeenCalledWith(
      "[mcp-proxy] error handling request",
      expect.objectContaining({ message: "logger unavailable" }),
    );

    // Still serving: the failure ended one request, not the server.
    const ping = await fetch(`http://localhost:${port}/ping`);

    expect(await ping.text()).toBe("pong");

    expect(unhandledRejections).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandledRejection);
    await httpServer.close();
  }
});
