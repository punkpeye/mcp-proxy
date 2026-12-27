import type {
  ClientOptions,
  SSEClientTransportOptions,
  StreamableHTTPClientTransportOptions,
} from "@modelcontextprotocol/client";
import type { Server, ServerCapabilities } from "@modelcontextprotocol/server";

import {
  Client,
  SSEClientTransport,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

import { createProxyServer } from "./createProxyServer.js";
import { proxyServer } from "./proxyServer.js";

export enum ServerType {
  HTTPStream = "HTTPStream",
  SSE = "SSE",
}

/**
 * How the upstream connection picks a protocol revision.
 *
 * - `legacy` (default) - the 2025 `initialize` handshake, no probe. Unchanged
 *   behavior, and the right default: it is one fewer round trip and every
 *   deployed server still answers it.
 * - `auto` - probe with `server/discover` first and fall back to `initialize`
 *   against a 2025-only server. Needed to reach a 2026-07-28 server.
 * - `modern` - 2026-07-28 or nothing; `connect()` rejects against a 2025-only
 *   server rather than silently downgrading.
 */
export type UpstreamProtocol = "auto" | "legacy" | "modern";

export const resolveVersionNegotiation = (
  upstreamProtocol: UpstreamProtocol = "legacy",
): ClientOptions["versionNegotiation"] => {
  if (upstreamProtocol === "auto") {
    return { mode: "auto" };
  }

  if (upstreamProtocol === "modern") {
    return { mode: { pin: "2026-07-28" } };
  }

  return undefined;
};

export const startStdioServer = async ({
  initStdioServer,
  initStreamClient,
  requestTimeout,
  serverType,
  transportOptions = {},
  upstreamProtocol = "legacy",
  url,
}: {
  initStdioServer?: () => Promise<Server>;
  /**
   * Bring your own upstream client. `upstreamProtocol` does not apply to it -
   * configure `versionNegotiation` on the client you construct.
   */
  initStreamClient?: () => Promise<Client>;
  /**
   * Timeout in milliseconds applied to every forwarded request. Left out, the
   * SDK's default of 60 seconds applies, however long the caller is willing to
   * wait.
   */
  requestTimeout?: number;
  serverType: ServerType;
  transportOptions?:
    | SSEClientTransportOptions
    | StreamableHTTPClientTransportOptions;
  upstreamProtocol?: UpstreamProtocol;
  url: string;
}): Promise<Server> => {
  let transport: SSEClientTransport | StreamableHTTPClientTransport;
  switch (serverType) {
    case ServerType.SSE:
      transport = new SSEClientTransport(new URL(url), transportOptions);
      break;
    default:
      transport = new StreamableHTTPClientTransport(
        new URL(url),
        transportOptions,
      );
  }
  const streamClient = initStreamClient
    ? await initStreamClient()
    : new Client(
        {
          name: "mcp-proxy",
          version: "1.0.0",
        },
        {
          capabilities: {},
          versionNegotiation: resolveVersionNegotiation(upstreamProtocol),
        },
      );

  await streamClient.connect(transport);

  try {
    const serverCapabilities =
      streamClient.getServerCapabilities() as ServerCapabilities;

    const stdioServer = initStdioServer
      ? await initStdioServer()
      : createProxyServer(streamClient).server;

    await proxyServer({
      client: streamClient,
      requestTimeout,
      server: stdioServer,
      serverCapabilities,
    });

    // A client created here has no other owner after the stdio server closes.
    // Caller-supplied clients keep their existing lifetime policy.
    if (!initStreamClient) {
      let upstreamClose: Promise<void> | undefined;
      const closeUpstream = () => (upstreamClose ??= streamClient.close());
      const previousOnClose = stdioServer.onclose;
      const originalClose = stdioServer.close.bind(stdioServer);

      stdioServer.onclose = () => {
        try {
          previousOnClose?.();
        } finally {
          void closeUpstream().catch((error: unknown) => {
            console.error("[mcp-proxy] error closing upstream client", error);
          });
        }
      };
      stdioServer.close = async () => {
        try {
          await originalClose();
        } catch (error) {
          await closeUpstream().catch(() => {});
          throw error;
        }
        await closeUpstream();
      };
    }
    // A bare `connect(new StdioServerTransport())`, which binds the connection to
    // the 2025 era at `initialize`. Serving 2026-07-28 here needs `serveStdio`,
    // and that entry wants a factory it can call more than once - it builds a
    // separate instance for a `server/discover` probe and closes it again. Handing
    // it this one instance instead lets the probe pin its version and then close
    // it, which leaves the connection answering neither era; and because the entry
    // connects a transport only when the first message arrives, the `Server` this
    // function returns would no longer be connected when it returns.
    //
    // Both are fixable, but not by reusing one instance, so this stays on the
    // 2025-era path until the return contract is reworked to hand back the
    // entry's own handle.
    await stdioServer.connect(new StdioServerTransport());

    return stdioServer;
  } catch (error) {
    try {
      await streamClient.close();
    } catch {
      // Preserve the startup error; cleanup failure is secondary here.
    }
    throw error;
  }
};
