import type {
  LoggingLevel,
  RequestOptions,
  ServerCapabilities,
  ServerContext,
  StandardSchemaV1,
  Tool,
} from "@modelcontextprotocol/server";

import { Client } from "@modelcontextprotocol/client";
import { ProtocolError, Server } from "@modelcontextprotocol/server";

import { EVENTS_EXTENSION } from "./eventsExtension.js";
import { getUpstreamBridge } from "./upstreamNotifications.js";

/**
 * The Events methods that are plain request/response - webhook subscriptions
 * and polling - which is all of the extension this proxy forwards.
 */
const EVENTS_METHODS = [
  "events/list",
  "events/poll",
  "events/subscribe",
  "events/unsubscribe",
] as const;

/**
 * SEP-3415's `Unsupported` error code. Provisional, like every code the SEP
 * defines, until the SEP is accepted.
 */
const UNSUPPORTED = -32026;

/**
 * The error a server refuses a call with, before running it, when an
 * `Mcp-Param-*` header is missing or does not match the arguments.
 */
const HEADER_MISMATCH = -32020;

/**
 * Accepts any JSON object and hands it back as it is.
 *
 * The extension's own shapes are deliberately not encoded here. The draft is
 * still moving, and a schema naming today's fields would strip the ones a
 * newer upstream adds - along with the difference between `null` and absent
 * that `cursor` and `ttlMs` depend on. Validating a request is the upstream's
 * job, and the error it answers a bad one with is the error its caller has to
 * see anyway.
 */
const anyObject: StandardSchemaV1<Record<string, unknown>> = {
  "~standard": {
    validate: (value) =>
      typeof value === "object" && value !== null && !Array.isArray(value)
        ? { value: value as Record<string, unknown> }
        : { issues: [{ message: "Expected a JSON object" }] },
    vendor: "mcp-proxy",
    version: 1,
  },
};

/**
 * The first revision of the 2026 era. Revisions are date-stamped, so ordering
 * them as strings is both correct and stable for revisions not yet published.
 */
const FIRST_MODERN_PROTOCOL_VERSION = "2026-07-28";

/**
 * Only a positively identified 2026-07-28-or-later connection is treated as
 * modern. An unknown version means "keep forwarding": unsolicited delivery is
 * the 2025-era behavior and the safe default, and suppressing on a maybe would
 * silently drop notifications a client is entitled to.
 */
/**
 * Ascending severity, matching the order of the spec's `LoggingLevel` enum -
 * which is what the SDK derives its own comparison from.
 */
const LOG_LEVEL_SEVERITY: Record<LoggingLevel, number> = {
  alert: 6,
  critical: 5,
  debug: 0,
  emergency: 7,
  error: 4,
  info: 1,
  notice: 2,
  warning: 3,
};

/**
 * The tools each upstream has listed through the proxy, by name.
 *
 * `client.callTool()` sends the arguments a tool marks with `x-mcp-header` as
 * `Mcp-Param-*` headers too. It finds the marks in the list `client.listTools()`
 * keeps, which the proxy does not call, so it is handed the definition instead.
 *
 * Kept per upstream client, because a stateless or 2026-07-28 downstream gets a
 * `Server` of its own for every request.
 */
const listedTools = new WeakMap<Client, Map<string, Tool>>();

const getListedTools = (client: Client): Map<string, Tool> => {
  const tools = listedTools.get(client) ?? new Map<string, Tool>();

  listedTools.set(client, tools);

  return tools;
};

const isModernEraConnection = (server: Server): boolean => {
  const version = server.getNegotiatedProtocolVersion();

  return version !== undefined && version >= FIRST_MODERN_PROTOCOL_VERSION;
};

/**
 * Wires a downstream `Server` to forward every request it can serve to the
 * upstream `client`.
 *
 * Handlers are registered from `serverCapabilities` rather than blanket-
 * forwarded, so a method the upstream never advertised is answered
 * "method not found" here instead of making a round trip to find out.
 *
 * The 2026-07-28-only methods (`server/discover`, `subscriptions/listen`) are
 * deliberately absent: the serving entry answers those itself from the
 * capabilities and identity this `Server` was constructed with.
 */
export const proxyServer = async ({
  client,
  requestTimeout,
  server,
  serverCapabilities,
}: {
  client: Client;
  requestTimeout?: number;
  server: Server;
  serverCapabilities: ServerCapabilities;
}): Promise<void> => {
  const bridge = getUpstreamBridge({ client, requestTimeout });
  const tools = getListedTools(client);

  /**
   * Per-request options for a forwarded call.
   *
   * A proxied request is not a fresh request: it inherits the caller's
   * lifetime and its side channels. Without `signal` a downstream abort leaves
   * the upstream call running to completion; without `onprogress` the upstream
   * is never asked for progress at all, so neither era sees any.
   */
  const forwardOptions = (ctx: ServerContext): RequestOptions => {
    const progressToken = ctx.mcpReq._meta?.progressToken;

    return {
      // The upstream progress token is the SDK's own; the downstream one has
      // to be restored on the way back or the client cannot match it up.
      ...(progressToken === undefined
        ? {}
        : {
            onprogress: (progress) => {
              void ctx.mcpReq
                .notify({
                  method: "notifications/progress",
                  params: { ...progress, progressToken },
                })
                .catch((error: unknown) => {
                  console.error(
                    "[mcp-proxy] error forwarding progress",
                    error,
                  );
                });
            },
          }),
      signal: ctx.mcpReq.signal,
      ...(requestTimeout ? { timeout: requestTimeout } : {}),
    };
  };

  /**
   * Unsolicited server->client notifications exist only in the 2025 era. A
   * 2026-07-28 connection gets change events from the serving entry's
   * subscription bus (see `startHTTPServer`'s `notify`), and its per-request
   * instance is usually already closed by the time an upstream change arrives -
   * so this forwards only while a 2025-era connection is live, and never lets a
   * send that loses the race reach the process as an unhandled rejection.
   */
  const forward = (send: () => Promise<void>) => {
    if (server.transport === undefined || isModernEraConnection(server)) {
      return;
    }

    send().catch((error) => {
      console.error("[mcp-proxy] error forwarding upstream notification", error);
    });
  };

  /**
   * The level this connection last asked for, or `undefined` while it has not
   * asked. Owned here rather than read back off the `Server`: the SDK's
   * built-in handler files the level under the transport's session id and only
   * `sendLoggingMessage` consults it, which means honoring it through that API
   * would mean recovering the same session id on every forwarded message.
   */
  let logLevel: LoggingLevel | undefined;

  const lease = bridge.subscribe({
    loggingMessage: (params) => {
      // `logging/setLevel` is answered per connection and never forwarded - one
      // upstream connection carries one level for every downstream client, so
      // forwarding would let one of them silence another's logs. Honoring it
      // is therefore this side's job, and skipping it would leave the method
      // acknowledged and inert.
      if (
        logLevel !== undefined &&
        LOG_LEVEL_SEVERITY[params.level] < LOG_LEVEL_SEVERITY[logLevel]
      ) {
        return;
      }

      forward(() =>
        server.notification({ method: "notifications/message", params }),
      );
    },
    promptsListChanged: () => {
      forward(() =>
        server.notification({ method: "notifications/prompts/list_changed" }),
      );
    },
    resourcesListChanged: () => {
      forward(() =>
        server.notification({ method: "notifications/resources/list_changed" }),
      );
    },
    resourceUpdated: (params) => {
      // The upstream reports a change once, for every downstream connection
      // sharing this client. Only the ones that subscribed to the URI are
      // entitled to hear about it - forwarding to the rest tells a client which
      // resources someone else is watching, and when they change.
      if (!lease.owns(params.uri)) {
        return;
      }

      forward(() =>
        server.notification({
          method: "notifications/resources/updated",
          params,
        }),
      );
    },
    toolsListChanged: () => {
      tools.clear();

      forward(() =>
        server.notification({ method: "notifications/tools/list_changed" }),
      );
    },
  });

  const previousOnClose = server.onclose;

  // Releases this connection's stake in the shared upstream client: its
  // notification sink and any resource subscriptions it still holds.
  server.onclose = () => {
    lease.release();
    previousOnClose?.();
  };

  if (serverCapabilities?.logging) {
    // Replaces the `Server`'s built-in handler, which files the level under the
    // transport's session id, where only `sendLoggingMessage` and
    // `ctx.mcpReq.log` read it. Same answer on the wire, and the level lands
    // where the sink above can act on it - but the SDK's own copy stays empty
    // from here on, so anything else registered on this `Server` that logs
    // through those APIs is no longer filtered by it.
    server.setRequestHandler("logging/setLevel", async (request) => {
      logLevel = request.params.level;

      return {};
    });
  }

  // Every list below is forwarded with `client.request()`, one page at a time.
  // `client.listPrompts()` and its siblings do more than that: called without a
  // cursor, they fetch every page and answer with the whole list, or throw once
  // there are more than 64. Which pages to fetch is up to the caller.
  if (serverCapabilities?.prompts) {
    server.setRequestHandler("prompts/get", async (request, ctx) =>
      client.getPrompt(request.params, forwardOptions(ctx)),
    );

    server.setRequestHandler("prompts/list", async (request, ctx) => {
      return client.request(
        { method: "prompts/list", params: request.params },
        forwardOptions(ctx),
      );
    });
  }

  if (serverCapabilities?.resources) {
    server.setRequestHandler("resources/list", async (request, ctx) => {
      return client.request(
        { method: "resources/list", params: request.params },
        forwardOptions(ctx),
      );
    });

    server.setRequestHandler(
      "resources/templates/list",
      async (request, ctx) => {
        return client.request(
          { method: "resources/templates/list", params: request.params },
          forwardOptions(ctx),
        );
      },
    );

    server.setRequestHandler("resources/read", async (request, ctx) =>
      client.readResource(request.params, forwardOptions(ctx)),
    );

    if (serverCapabilities.resources.subscribe) {
      // Routed through the bridge because `resources/subscribe` does not exist
      // on a 2026-07-28 upstream - there the same intent is expressed by the
      // `resourceSubscriptions` field of a `subscriptions/listen` filter.
      server.setRequestHandler("resources/subscribe", async (request) => {
        await lease.addResourceSubscription(request.params.uri);

        return {};
      });

      server.setRequestHandler("resources/unsubscribe", async (request) => {
        await lease.removeResourceSubscription(request.params.uri);

        return {};
      });
    }
  }

  if (serverCapabilities?.tools) {
    server.setRequestHandler("tools/call", async (request, ctx) => {
      const options = forwardOptions(ctx);
      const toolDefinition = tools.get(request.params.name);

      try {
        return await client.callTool(request.params, {
          ...options,
          toolDefinition,
        });
      } catch (error) {
        if (
          toolDefinition === undefined ||
          !(error instanceof ProtocolError) ||
          error.code !== HEADER_MISMATCH
        ) {
          throw error;
        }

        // The definition is out of date. Without one, `callTool()` answers this
        // error by listing the tools itself and sending the call again.
        tools.delete(request.params.name);

        return client.callTool(request.params, options);
      }
    });

    server.setRequestHandler("tools/list", async (request, ctx) => {
      const result = await client.request(
        { method: "tools/list", params: request.params },
        forwardOptions(ctx),
      );

      // Kept without `outputSchema`, which `callTool()` would check every result
      // against. That check belongs to the caller: a result it fails is one the
      // tool has already run for.
      for (const { inputSchema, name } of result.tools) {
        tools.set(name, { inputSchema, name });
      }

      return result;
    });
  }

  if (serverCapabilities?.completions) {
    server.setRequestHandler("completion/complete", async (request, ctx) => {
      return client.complete(request.params, forwardOptions(ctx));
    });
  }

  // An empty settings object is support too - only an absent key is not.
  if (serverCapabilities?.extensions?.[EVENTS_EXTENSION] !== undefined) {
    for (const method of EVENTS_METHODS) {
      // Params and results cross as they are (see `anyObject`). The SDK lifts
      // the 2026-07-28 envelope off `_meta` before this runs, and the upstream
      // client adds its own, so every other `_meta` key goes through intact -
      // bar `progressToken`, which `forwardOptions` swaps for the client's own.
      //
      // Nothing about a subscription is kept here. The upstream POSTs webhooks
      // straight to the caller's URL, and a subscription lasts as long as the
      // upstream granted - so a downstream connection going away must not
      // unsubscribe anything.
      server.setRequestHandler(
        method,
        { params: anyObject, result: anyObject },
        (params, ctx) =>
          client.request({ method, params }, anyObject, forwardOptions(ctx)),
      );
    }

    // Push is not forwarded. Its events arrive as notifications tagged with the
    // stream's request id, on the one upstream connection every caller shares,
    // so serving it means routing each one back to the caller that opened the
    // stream; forwarded like the methods above, it would hang and deliver
    // nothing. It is refused here as an unsupported delivery mode: a client
    // reads "method not found" as "no Events at all", where this lets it fall
    // back to poll or webhook.
    server.setRequestHandler(
      "events/stream",
      { params: anyObject },
      async () => {
        throw new ProtocolError(
          UNSUPPORTED,
          "Push delivery is not available through mcp-proxy; use poll or webhook",
          { feature: "deliveryMode", value: "push" },
        );
      },
    );
  }
};
