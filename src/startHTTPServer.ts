import { JSONRPCMessageSchema } from "@modelcontextprotocol/core";
import {
  NodeStreamableHTTPServerTransport,
  toNodeHandler,
  toWebRequest,
} from "@modelcontextprotocol/node";
import {
  createMcpHandler,
  EventStore,
  isInitializeRequest,
  isLegacyRequest,
  McpHttpHandler,
  McpServer,
  Server,
  ServerNotifier,
} from "@modelcontextprotocol/server";
// The v2 SDK removed the HTTP+SSE transport; `server-legacy` is a frozen copy
// of the v1 one, published deprecated and receiving no new features. It is the
// only way to keep serving `/sse`, which 2025-era clients still use. The
// transport is deprecated as of 2026-07-28 with a twelve-month window - when
// that closes, this import and the SSE endpoint go with it.
import { SSEServerTransport } from "@modelcontextprotocol/server-legacy/sse";
import fs from "fs";
import http from "http";
import https from "https";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";

import {
  AuthConfig,
  AuthenticationMiddleware,
  escapeAuthParamValue,
  getProtectedResourceMetadataUrl,
} from "./authentication.js";
import { InMemoryEventStore } from "./InMemoryEventStore.js";

const DEFAULT_KEEP_ALIVE_TIMEOUT = 300_000;

/**
 * Adds an explicit UTF-8 charset to text-based MCP response media types.
 *
 * JSON and SSE default to UTF-8 in their respective specifications, but some
 * HTTP clients (notably Python's urllib) decode an unqualified response as
 * Latin-1. Normalising at the Node response boundary also covers responses
 * produced by the MCP SDK transports, not only the error responses built in
 * this module.
 */
const addUtf8Charset = (contentType: string): string => {
  if (
    /;\s*charset=/i.test(contentType) ||
    !/^(application\/json|text\/event-stream)(?:\s*;|$)/i.test(contentType)
  ) {
    return contentType;
  }

  return `${contentType}; charset=utf-8`;
};

const normalizeResponseHeaders = (
  headers: http.OutgoingHttpHeader[] | http.OutgoingHttpHeaders,
): http.OutgoingHttpHeader[] | http.OutgoingHttpHeaders => {
  if (Array.isArray(headers)) {
    return headers.map((value, index) => {
      const headerName = headers[index - 1];
      if (
        index % 2 === 1 &&
        typeof headerName === "string" &&
        headerName.toLowerCase() === "content-type" &&
        typeof value === "string"
      ) {
        return addUtf8Charset(value);
      }

      return value;
    });
  }

  const normalizedHeaders = { ...headers };
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === "content-type" && typeof value === "string") {
      normalizedHeaders[name] = addUtf8Charset(value);
    }
  }

  return normalizedHeaders;
};

/**
 * Normalise Content-Type immediately before Node sends the headers. This is
 * deliberately installed per response: the MCP SDK can call writeHead itself,
 * bypassing the response construction paths in this package.
 */
const ensureUtf8ResponseCharset = (res: http.ServerResponse): void => {
  const originalWriteHead = res.writeHead.bind(res) as (
    statusCode: number,
    statusMessage?: http.OutgoingHttpHeader[] | http.OutgoingHttpHeaders | string,
    headers?: http.OutgoingHttpHeader[] | http.OutgoingHttpHeaders,
  ) => http.ServerResponse;

  res.writeHead = ((statusCode, statusMessageOrHeaders, headers) => {
    const currentContentType = res.getHeader("Content-Type");
    if (typeof currentContentType === "string") {
      res.setHeader("Content-Type", addUtf8Charset(currentContentType));
    }

    const responseHeaders =
      typeof statusMessageOrHeaders === "string" ? headers : statusMessageOrHeaders;
    if (responseHeaders) {
      const normalizedHeaders = normalizeResponseHeaders(responseHeaders);

      if (typeof statusMessageOrHeaders === "string") {
        return originalWriteHead(statusCode, statusMessageOrHeaders, normalizedHeaders);
      }

      return originalWriteHead(statusCode, normalizedHeaders);
    }

    return originalWriteHead(statusCode, statusMessageOrHeaders, headers);
  }) as http.ServerResponse["writeHead"];
};

/**
 * How long a 2025-era stream session with nothing attached to it is kept before
 * the reaper closes it.
 *
 * Generous on purpose. The only thing a session with no attached stream can
 * still do is serve a `Last-Event-ID` resumption, and the default event store
 * is per-session, in-memory and capped, so a client returning half an hour
 * later has little to come back to. Weighed against that, sessions that are
 * never reclaimed accumulate for the life of the process.
 */
const DEFAULT_SESSION_IDLE_TIMEOUT = 1_800_000;

/**
 * How often the reaper looks. Independent of the timeout, so the sweep stays
 * cheap when the timeout is long; clamped to the timeout when it is short.
 */
const SESSION_SWEEP_INTERVAL = 60_000;

/**
 * How long `close()` waits for still-running requests before destroying what is
 * left. Well under the CLI's 5s graceful-shutdown budget, so a forced close
 * still leaves room for the process to exit cleanly.
 */
const FORCE_CLOSE_GRACE_PERIOD = 1_000;

/**
 * `false` disables the resumability event store entirely (no replay-on-
 * reconnect, no retained state). Omitted/`undefined` creates a fresh,
 * bounded `InMemoryEventStore` per session - see `eventStoreMaxEvents`.
 * Pass an `EventStore` instance to use a shared or custom-backed store.
 */
export type EventStoreOption = EventStore | false;

const resolveEventStore = (
  eventStore: EventStoreOption | undefined,
  maxEvents: number | undefined,
): EventStore | undefined => {
  if (eventStore === false) {
    return undefined;
  }

  return eventStore ?? new InMemoryEventStore({ maxEvents });
};

export interface CorsOptions {
  allowedHeaders?: string | string[]; // Allow string[] or '*' for wildcard
  credentials?: boolean;
  exposedHeaders?: string[];
  maxAge?: number;
  methods?: string[];
  origin?: ((origin: string) => boolean) | string | string[];
}

export type SSEServer = {
  close: () => Promise<void>;
  /**
   * Publishes a change event to every open 2026-07-28 `subscriptions/listen`
   * stream. That revision delivers `list_changed` and `resources/updated` only
   * on a stream the client asked for, so there is no per-connection `Server` to
   * send them through - they are published here instead.
   *
   * A no-op when the modern leg is disabled.
   */
  notify: ServerNotifier;
};

/** Stand-in for `notify` when no modern leg exists to publish to. */
const NO_MODERN_SUBSCRIBERS: ServerNotifier = {
  promptsChanged: () => {},
  resourcesChanged: () => {},
  resourceUpdated: () => {},
  toolsChanged: () => {},
};

type ServerLike = {
  close: Server["close"];
  connect: Server["connect"];
};

/**
 * `Access-Control-Allow-Headers` when CORS is left at its defaults.
 *
 * `Mcp-Method`/`Mcp-Name` are required on 2026-07-28 Streamable HTTP POSTs
 * (SEP-2243); without them a browser client's preflight fails before the
 * request is ever classified. The revision's `Mcp-Param-*` headers are a
 * prefix, which `Access-Control-Allow-Headers` cannot express - a deployment
 * whose tools declare `x-mcp-header` params adds those names explicitly
 * (`--corsAddAllowedHeader` / `cors.allowedHeaders`).
 */
export const DEFAULT_ALLOWED_HEADERS = [
  "Content-Type",
  "Authorization",
  "Accept",
  "Mcp-Session-Id",
  "Mcp-Protocol-Version",
  "Last-Event-Id",
  "Mcp-Method",
  "Mcp-Name",
];

const DEFAULT_MAX_BODY_SIZE = 10_485_760; // 10 MiB

/**
 * Where `startHTTPServer` writes its own diagnostics. Defaults to `console`.
 * FastMCP's `Logger` fits as it is.
 */
export interface Logger {
  error(...args: unknown[]): void;
  info(...args: unknown[]): void;
}

/**
 * Caps how many bytes of a request body the stream endpoint and the SSE
 * endpoint's `POST /messages` buffer before giving up. `false` (or `0` from
 * the CLI) disables the cap entirely, restoring unbounded buffering - only do
 * that behind a gateway that already limits body size. Omitted/`undefined`
 * uses `DEFAULT_MAX_BODY_SIZE`.
 */
export type MaxBodySizeOption = false | number;

/**
 * Names a session in a log line without giving its id away. The id addresses a
 * live session, so it stays out of logs; a short hash still lets the lines
 * about one session be matched up.
 */
const sessionLogId = (sessionId: string): string =>
  createHash("sha256").update(sessionId).digest("hex").slice(0, 8);

/**
 * "Too large" is kept distinct from the `null` that every other unusable body
 * resolves to, so the caller can answer 413 rather than let it fall through to
 * the generic 400. The limit travels with the signal so the response can name
 * it.
 */
type BodyResult =
  | { readonly body: unknown; readonly tooLarge?: never }
  | { readonly limit: number; readonly tooLarge: true };

export const getBody = (
  request: http.IncomingMessage,
  maxBodySize: MaxBodySizeOption = DEFAULT_MAX_BODY_SIZE,
  logger: Logger = console,
) => {
  return new Promise<BodyResult>((resolve) => {
    if (maxBodySize !== false) {
      // A client that declares its size up front can be rejected before a
      // single byte of body is read. The streaming check below is still
      // needed for chunked bodies and for clients that under-declare.
      const declaredSize = Number(request.headers["content-length"]);

      if (Number.isFinite(declaredSize) && declaredSize > maxBodySize) {
        resolve({ limit: maxBodySize, tooLarge: true });

        return;
      }
    }

    const bodyParts: Buffer[] = [];
    let body: string;
    let size = 0;
    request
      .on("data", (chunk) => {
        if (maxBodySize !== false) {
          size += chunk.length;
          if (size > maxBodySize) {
            // Stop reading immediately so the socket applies TCP backpressure
            // instead of this process buffering an unbounded oversize body.
            // Without this the stream stays in flowing mode and keeps
            // emitting "data" after the promise settles, racing the 413
            // teardown in sendPayloadTooLarge.
            request.pause();
            resolve({ limit: maxBodySize, tooLarge: true });
            return;
          }
        }
        bodyParts.push(chunk);
      })
      .on("end", () => {
        body = Buffer.concat(bodyParts).toString();
        try {
          resolve({ body: JSON.parse(body) });
        } catch (error) {
          logger.error("[mcp-proxy] error parsing body", error);
          resolve({ body: null });
        }
      })
      .on("error", (error) => {
        logger.error("[mcp-proxy] error reading body", error);
        resolve({ body: null });
      })
      .on("close", () => {
        resolve({ body: null });
      });
  });
};

// Helper function to create JSON RPC error responses
const createJsonRpcErrorResponse = (code: number, message: string) => {
  return JSON.stringify({
    error: { code, message },
    id: null,
    jsonrpc: "2.0",
  });
};

/**
 * Answers an over-sized request with a 413 and only then tears the connection
 * down. Destroying the socket outright - which is all the size check can do on
 * its own - leaves the client with a bare ECONNRESET and no way to tell a size
 * limit from a crash.
 */
const sendPayloadTooLarge = ({
  logger,
  maxBodySize,
  req,
  res,
}: {
  readonly logger: Logger;
  readonly maxBodySize: number;
  readonly req: http.IncomingMessage;
  readonly res: http.ServerResponse;
}) => {
  logger.error(
    `[mcp-proxy] request body too large (exceeds ${maxBodySize} bytes)`,
  );

  // Stop consuming immediately so a client that keeps sending applies TCP
  // backpressure instead of growing this process's buffers.
  req.pause();

  if (res.headersSent) {
    req.destroy();

    return;
  }

  res.setHeader("Connection", "close");
  res.setHeader("Content-Type", "application/json");

  // Destroy only once the response has flushed, otherwise the socket can go
  // away before the client ever sees the 413.
  res.writeHead(413).end(
    createJsonRpcErrorResponse(
      -32600,
      `Payload Too Large: request body exceeds ${maxBodySize} bytes`,
    ),
    () => {
      req.destroy();
    },
  );
};

type SessionUnauthorizedResponseOptions = {
  readonly body?: unknown;
  readonly oauth?: AuthConfig["oauth"];
  readonly res: http.ServerResponse;
};

const getRequestId = (body: unknown): unknown => {
  if (
    typeof body !== "object" ||
    body === null ||
    Array.isArray(body) ||
    !("id" in body)
  ) {
    return null;
  }

  return body.id;
};

const isJsonRpcMessage = (message: unknown): boolean => {
  return JSONRPCMessageSchema.safeParse(message).success;
};

const isJsonRpcBody = (body: unknown): boolean => {
  return Array.isArray(body)
    ? body.every(isJsonRpcMessage)
    : isJsonRpcMessage(body);
};

/** `[].every` is vacuously true, so an empty batch passes `isJsonRpcBody`. */
const isEmptyBatch = (body: unknown): boolean =>
  Array.isArray(body) && body.length === 0;

/**
 * The resource URIs a `subscriptions/listen` asked to be notified about, or an
 * empty list for any other request.
 */
const readListenSubscriptions = (body: unknown): string[] => {
  if (
    typeof body !== "object" ||
    body === null ||
    (body as { method?: unknown }).method !== "subscriptions/listen"
  ) {
    return [];
  }

  // The filter travels as `params.notifications`, not `params.filter` - the
  // latter is the name of the argument `client.listen()` takes, not the wire
  // field it becomes.
  const uris = (
    body as {
      params?: { notifications?: { resourceSubscriptions?: unknown } };
    }
  ).params?.notifications?.resourceSubscriptions;

  return Array.isArray(uris)
    ? uris.filter((uri): uri is string => typeof uri === "string")
    : [];
};

// Helper function to get WWW-Authenticate header value.
//
// RFC 7235 requires every 401 to carry at least one challenge, so this always
// returns a `Bearer` challenge; OAuth config only enriches it with the optional
// auth-params. Do not use this for a 403, which has no such requirement.
const getWWWAuthenticateHeader = (
  oauth?: AuthConfig["oauth"],
  options?: {
    error?: string;
    error_description?: string;
    error_uri?: string;
    scope?: string;
  },
): string => {
  const params: string[] = [];

  // Add realm if configured
  if (oauth?.realm) {
    params.push(`realm="${escapeAuthParamValue(oauth.realm)}"`);
  }

  // Add resource_metadata if configured
  if (oauth?.protectedResource?.resource) {
    params.push(
      `resource_metadata="${escapeAuthParamValue(getProtectedResourceMetadataUrl(oauth.protectedResource.resource))}"`,
    );
  }

  // Add error from options or config (options takes precedence)
  const error = options?.error || oauth?.error;
  if (error) {
    params.push(`error="${escapeAuthParamValue(error)}"`);
  }

  // Add error_description from options or config (options takes precedence)
  const error_description =
    options?.error_description || oauth?.error_description;
  if (error_description) {
    params.push(
      `error_description="${escapeAuthParamValue(error_description)}"`,
    );
  }

  // Add error_uri from options or config (options takes precedence)
  const error_uri = options?.error_uri || oauth?.error_uri;
  if (error_uri) {
    params.push(`error_uri="${escapeAuthParamValue(error_uri)}"`);
  }

  // Add scope from options or config (options takes precedence)
  const scope = options?.scope || oauth?.scope;
  if (scope) {
    params.push(`scope="${escapeAuthParamValue(scope)}"`);
  }

  // A bare `Bearer` is a valid challenge (RFC 7235); auth-params are optional.
  if (params.length === 0) {
    return "Bearer";
  }

  return `Bearer ${params.join(", ")}`;
};

/**
 * Answers a request carrying an `Mcp-Session-Id` this process does not hold:
 * one it never issued, reaped, or lost to a restart or another replica. The
 * spec requires a 404 for these whatever the verb, and it has to stay a 404
 * when `authenticate` is set - it is the status that tells a client to start a
 * new session, where a 401 sends it to re-authorize instead.
 */
const sendSessionNotFoundResponse = (res: http.ServerResponse): void => {
  res.setHeader("Content-Type", "application/json");

  res
    .writeHead(404)
    .end(createJsonRpcErrorResponse(-32001, "Session not found"));
};

const sendSessionUnauthorizedResponse = ({
  body,
  oauth,
  res,
}: SessionUnauthorizedResponseOptions): void => {
  const message = "Unauthorized: No valid session ID provided";

  res.setHeader("Content-Type", "application/json");

  const wwwAuthHeader = getWWWAuthenticateHeader(oauth, {
    error: "invalid_token",
    error_description: message,
  });
  res.setHeader("WWW-Authenticate", wwwAuthHeader);

  res.writeHead(401).end(
    JSON.stringify({
      error: {
        code: -32000,
        message,
      },
      id: getRequestId(body),
      jsonrpc: "2.0",
    }),
  );
};

type ScopeChallengeError = {
  data: {
    error: string;
    errorDescription?: string;
    requiredScopes: string[];
  };
  name: string;
};

// Helper function to detect scope challenge errors
const isScopeChallengeError = (
  error: unknown,
): error is ScopeChallengeError => {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    error.name === "InsufficientScopeError" &&
    "data" in error &&
    typeof error.data === "object" &&
    error.data !== null &&
    "error" in error.data &&
    error.data.error === "insufficient_scope" &&
    // Read unchecked when the challenge is built, so an error claimed here
    // without it would fail there instead.
    "requiredScopes" in error.data &&
    Array.isArray(error.data.requiredScopes)
  );
};

/**
 * Answers an `InsufficientScopeError` with MCP's 403 `insufficient_scope`
 * challenge, which tells the client which scopes to re-authorize for.
 */
const sendScopeChallenge = ({
  authMiddleware,
  error,
  requestId,
  res,
}: {
  readonly authMiddleware: AuthenticationMiddleware;
  readonly error: ScopeChallengeError;
  readonly requestId: unknown;
  readonly res: http.ServerResponse;
}): void => {
  const response = authMiddleware.getScopeChallengeResponse(
    error.data.requiredScopes,
    error.data.errorDescription,
    requestId,
  );

  res.writeHead(response.statusCode, response.headers);
  res.end(response.body);
};

// Helper function to handle Response errors and send appropriate HTTP response.
// `challenge` is what a 401 without a `WWW-Authenticate` of its own is given.
const handleResponseError = async (
  error: unknown,
  res: http.ServerResponse,
  challenge?: string,
): Promise<boolean> => {
  // Check if it's a Response-like object (duck typing)
  // The instanceof check may fail due to different Response implementations across module boundaries
  const isResponseLike =
    error &&
    typeof error === "object" &&
    "status" in error &&
    "headers" in error &&
    "statusText" in error;

  if (isResponseLike || error instanceof Response) {
    const responseError = error as Response;

    // Once the response is committed its status and headers are already on the
    // wire, so ending it is the only thing left to do. Reporting this back as
    // unhandled would send the caller into its own writeHead, which throws
    // ERR_HTTP_HEADERS_SENT - the very crash this guard exists to prevent.
    if (res.headersSent) {
      res.end();

      return true;
    }

    // Convert Headers to http.OutgoingHttpHeaders format
    const fixedHeaders: http.OutgoingHttpHeaders = {};
    responseError.headers.forEach((value, key) => {
      if (fixedHeaders[key]) {
        if (Array.isArray(fixedHeaders[key])) {
          (fixedHeaders[key] as string[]).push(value);
        } else {
          fixedHeaders[key] = [fixedHeaders[key] as string, value];
        }
      } else {
        fixedHeaders[key] = value;
      }
    });

    if (
      challenge &&
      responseError.status === 401 &&
      !responseError.headers.has("WWW-Authenticate")
    ) {
      fixedHeaders["WWW-Authenticate"] = challenge;
    }

    // Read the body from the Response object
    const body = await responseError.text();

    res.writeHead(responseError.status, responseError.statusText, fixedHeaders);
    res.end(body);

    return true;
  }

  return false;
};

/**
 * Answers a `createServer` failure. A thrown `Response` is passed through
 * verbatim (the convention consumers use to reject a request with their own
 * status and headers), plus the challenge if it is a 401 without one; otherwise
 * an auth-shaped message becomes a 401 and anything else a 500.
 *
 * Shared by both eras so a consumer's rejection means the same thing on either
 * leg - on the 2026-07-28 leg this must run outside the SDK's request handler,
 * which would otherwise turn any throw into an opaque 500.
 */
const handleCreateServerError = async ({
  body,
  error,
  oauth,
  res,
}: {
  body: unknown;
  error: unknown;
  oauth?: AuthConfig["oauth"];
  res: http.ServerResponse;
}): Promise<void> => {
  if (await handleResponseError(error, res, getWWWAuthenticateHeader(oauth))) {
    return;
  }

  const errorMessage = error instanceof Error ? error.message : String(error);
  const isAuthError =
    errorMessage.includes("Authentication") ||
    errorMessage.includes("Invalid JWT") ||
    errorMessage.includes("Token") ||
    errorMessage.includes("Unauthorized");

  if (isAuthError) {
    res.setHeader("Content-Type", "application/json");

    const wwwAuthHeader = getWWWAuthenticateHeader(oauth, {
      error: "invalid_token",
      error_description: errorMessage,
    });

    res.setHeader("WWW-Authenticate", wwwAuthHeader);

    res.writeHead(401).end(
      JSON.stringify({
        error: {
          code: -32000,
          message: errorMessage,
        },
        id: getRequestId(body),
        jsonrpc: "2.0",
      }),
    );

    return;
  }

  res.writeHead(500).end("Error creating server");
};

type AuthenticationOutcome =
  | { readonly authResult: unknown; readonly rejected?: never }
  | { readonly rejected: true };

/**
 * Runs the consumer's `authenticate` callback, when there is one, and answers a
 * rejection itself: a thrown `Response` verbatim, plus the challenge if it is a
 * 401 without one, and anything else as a 401.
 *
 * Both endpoints run this before they look a session up or create one. That
 * ordering is what lets a caller whose credentials pass but whose session is
 * gone be told so (a 404 on the stream endpoint), while a caller whose
 * credentials fail gets its 401 challenge whether or not the session exists.
 */
const authenticateRequest = async ({
  authenticate,
  body,
  logger,
  oauth,
  req,
  res,
}: {
  readonly authenticate?: (request: http.IncomingMessage) => Promise<unknown>;
  readonly body?: unknown;
  readonly logger: Logger;
  readonly oauth?: AuthConfig["oauth"];
  readonly req: http.IncomingMessage;
  readonly res: http.ServerResponse;
}): Promise<AuthenticationOutcome> => {
  if (!authenticate) {
    return { authResult: undefined };
  }

  try {
    const authResult = await authenticate(req);

    // Check for both falsy AND { authenticated: false } pattern
    if (
      !authResult ||
      (typeof authResult === "object" &&
        "authenticated" in authResult &&
        !authResult.authenticated)
    ) {
      // Extract error message if available
      const errorMessage =
        authResult &&
        typeof authResult === "object" &&
        "error" in authResult &&
        typeof authResult.error === "string"
          ? authResult.error
          : "Unauthorized: Authentication failed";

      res.setHeader("Content-Type", "application/json");

      // RFC 7235: a 401 always carries a challenge, OAuth config or not
      const wwwAuthHeader = getWWWAuthenticateHeader(oauth, {
        error: "invalid_token",
        error_description: errorMessage,
      });
      res.setHeader("WWW-Authenticate", wwwAuthHeader);

      res.writeHead(401).end(
        JSON.stringify({
          error: {
            code: -32000,
            message: errorMessage,
          },
          id: (body as { id?: unknown })?.id ?? null,
          jsonrpc: "2.0",
        }),
      );

      return { rejected: true };
    }

    return { authResult };
  } catch (error) {
    // Check if error is a Response object with headers already set
    if (
      await handleResponseError(error, res, getWWWAuthenticateHeader(oauth))
    ) {
      return { rejected: true };
    }

    // Extract error details from thrown errors
    const errorMessage =
      error instanceof Error
        ? error.message
        : "Unauthorized: Authentication error";
    logger.error("Authentication error:", error);
    res.setHeader("Content-Type", "application/json");

    // RFC 7235: a 401 always carries a challenge, OAuth config or not
    const wwwAuthHeader = getWWWAuthenticateHeader(oauth, {
      error: "invalid_token",
      error_description: errorMessage,
    });
    res.setHeader("WWW-Authenticate", wwwAuthHeader);

    res.writeHead(401).end(
      JSON.stringify({
        error: {
          code: -32000,
          message: errorMessage,
        },
        id: (body as { id?: unknown })?.id ?? null,
        jsonrpc: "2.0",
      }),
    );

    return { rejected: true };
  }
};

/**
 * Hands a request's `authenticate` result to the server that will handle it,
 * when that server keeps an auth context (`updateAuth`, as FastMCP sessions
 * do). This is what makes a long-lived session act on the credentials of each
 * request rather than those of the request that opened it. `authResult` is the
 * consumer's own value, not an SDK `AuthInfo`.
 */
const updateServerAuth = (server: unknown, authResult: unknown): void => {
  if (
    authResult &&
    typeof server === "object" &&
    server !== null &&
    "updateAuth" in server &&
    typeof (server as { updateAuth?: unknown }).updateAuth === "function"
  ) {
    (server as { updateAuth: (auth: unknown) => void }).updateAuth(authResult);
  }
};

/**
 * Called with each JSON-RPC message a client POSTs, once `authenticate` has
 * passed and before mcp-proxy hands the message to the transport. Return (or
 * resolve with) a `Response` to answer the HTTP request with it instead - none
 * of that request's messages is then dispatched. Return nothing to let the
 * message through.
 *
 * This is the last point at which the server can still choose the status a
 * request is answered with. Once a message is dispatched the SDK owns the
 * response: it runs the handler afterwards and turns anything it throws into a
 * JSON-RPC error on a 200, whose headers an SSE-mode response has already
 * sent. MCP's 403 `insufficient_scope` challenge has to come from here, not
 * from the tool.
 *
 * A thrown `Response` is sent as if it had been returned. A thrown
 * `InsufficientScopeError` - `{ name: "InsufficientScopeError", data: { error:
 * "insufficient_scope", requiredScopes } }` - is answered with that challenge,
 * to which `oauth` adds `resource_metadata` and `realm` when configured.
 * Anything else thrown is answered with a 500.
 */
export type BeforeDispatchHandler<T> = (context: {
  /** What `authenticate` resolved to for this request, if it is configured. */
  readonly authResult: unknown;
  /**
   * One message as the client sent it, not yet validated. A batch is offered
   * one message at a time.
   */
  readonly message: unknown;
  readonly request: http.IncomingMessage;
  /** The instance the message would be dispatched to. */
  readonly server: T;
}) => Promise<Response | void> | Response | void;

/**
 * Answers a `beforeDispatch` throw: a `Response` verbatim, an
 * `InsufficientScopeError` as the scope challenge, anything else as a 500.
 */
const sendBeforeDispatchError = async ({
  authMiddleware,
  error,
  logger,
  message,
  res,
}: {
  readonly authMiddleware: AuthenticationMiddleware;
  readonly error: unknown;
  readonly logger: Logger;
  readonly message: unknown;
  readonly res: http.ServerResponse;
}): Promise<void> => {
  try {
    if (await handleResponseError(error, res)) {
      return;
    }

    if (isScopeChallengeError(error)) {
      sendScopeChallenge({
        authMiddleware,
        error,
        requestId: getRequestId(message),
        res,
      });

      return;
    }
  } catch (answerError) {
    // A `Response` whose body was already read, say. Falls through to the 500.
    logger.error(
      "[mcp-proxy] error answering from beforeDispatch",
      answerError,
    );
  }

  logger.error("[mcp-proxy] error in beforeDispatch", error);

  if (res.headersSent) {
    res.end();

    return;
  }

  res.setHeader("Content-Type", "application/json");

  res
    .writeHead(500)
    .end(createJsonRpcErrorResponse(-32603, "Internal Server Error"));
};

/**
 * Offers each message a POST carries to `beforeDispatch`, and answers the
 * request when that asks to. Resolves to whether it did - if so, none of the
 * request's messages may be dispatched.
 *
 * Never rejects. A caller that built a server for this request relies on the
 * result to know whether it has to release that server itself.
 */
const answerBeforeDispatch = async <T>({
  authMiddleware,
  authResult,
  beforeDispatch,
  body,
  logger,
  req,
  res,
  server,
}: {
  readonly authMiddleware: AuthenticationMiddleware;
  readonly authResult: unknown;
  readonly beforeDispatch?: BeforeDispatchHandler<T>;
  readonly body: unknown;
  readonly logger: Logger;
  readonly req: http.IncomingMessage;
  readonly res: http.ServerResponse;
  readonly server: T;
}): Promise<boolean> => {
  if (!beforeDispatch) {
    return false;
  }

  // A batch is offered a message at a time, so that a call cannot get past a
  // check written for single messages by arriving inside an array. Only an
  // object can be a message; the transport rejects anything else.
  const messages = (Array.isArray(body) ? body : [body]).filter(
    (message) => typeof message === "object" && message !== null,
  );

  for (const message of messages) {
    try {
      const answer = await beforeDispatch({
        authResult,
        message,
        request: req,
        server,
      });

      // Written by the same code that passes a thrown `Response` through.
      if (await handleResponseError(answer, res)) {
        return true;
      }
    } catch (error) {
      await sendBeforeDispatchError({
        authMiddleware,
        error,
        logger,
        message,
        res,
      });

      return true;
    }
  }

  return false;
};

// Helper function to clean up server resources
const cleanupServer = async <T extends ServerLike>(
  server: T,
  logger: Logger,
  onClose?: (server: T) => Promise<void>,
) => {
  if (onClose) {
    // Contained, because the caller is `transport.onclose`, which the SDK
    // invokes without awaiting: a rejection here would surface as an unhandled
    // rejection - fatal under Node's default - and would abandon the rest of
    // teardown, leaving the session in `activeTransports` with its cleanup
    // flag already set, so nothing would ever retry it. The 2026-07-28 leg
    // contains its `onClose` for the same reason.
    try {
      await onClose(server);
    } catch (error) {
      logger.error("[mcp-proxy] error in onClose", error);
    }
  }

  try {
    await server.close();
  } catch (error) {
    logger.error("[mcp-proxy] error closing server", error);
  }
};

// Helper function to apply CORS headers
const applyCorsHeaders = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  corsOptions: boolean | CorsOptions | undefined,
  logger: Logger,
) => {
  if (!req.headers.origin) {
    return;
  }

  // Default CORS configuration for backward compatibility
  const defaultCorsOptions: CorsOptions = {
    allowedHeaders: DEFAULT_ALLOWED_HEADERS.join(", "),
    credentials: true,
    // A browser hides `WWW-Authenticate` from the client unless it is exposed,
    // and the challenge is where a client finds the resource metadata and the
    // scopes to re-authorize for.
    exposedHeaders: ["Mcp-Session-Id", "WWW-Authenticate"],
    methods: ["GET", "POST", "DELETE", "OPTIONS"],
    origin: "*",
  };

  let finalCorsOptions: CorsOptions;

  if (corsOptions === false) {
    // CORS disabled
    return;
  } else if (corsOptions === true || corsOptions === undefined) {
    // Use default CORS settings
    finalCorsOptions = defaultCorsOptions;
  } else {
    // Merge user options with defaults
    finalCorsOptions = {
      ...defaultCorsOptions,
      ...corsOptions,
    };
  }

  try {
    // The header is already a serialized origin, compared as sent. Parsing it
    // as a URL throws on `null` (file:// pages, sandboxed frames) and turns
    // the origin of any scheme other than http(s), such as chrome-extension:
    // or tauri:, into "null".
    const origin = req.headers.origin;

    // Handle origin
    let allowedOrigin = "*";
    if (finalCorsOptions.origin) {
      if (typeof finalCorsOptions.origin === "string") {
        allowedOrigin = finalCorsOptions.origin;
      } else if (Array.isArray(finalCorsOptions.origin)) {
        allowedOrigin = finalCorsOptions.origin.includes(origin)
          ? origin
          : "false";
      } else if (typeof finalCorsOptions.origin === "function") {
        allowedOrigin = finalCorsOptions.origin(origin) ? origin : "false";
      }
    }

    // An array or function origin resolves per request, so the response is
    // origin-dependent whether or not this one was allowed - a shared cache
    // that missed that would hand one origin's answer to another.
    res.setHeader("Vary", "Origin");

    if (allowedOrigin !== "false") {
      res.setHeader("Access-Control-Allow-Origin", allowedOrigin);
    }

    // Handle credentials
    // The Fetch Standard forbids pairing `Access-Control-Allow-Credentials`
    // with a wildcard origin
    // (https://fetch.spec.whatwg.org/#http-access-control-allow-credentials):
    // a browser rejects the entire CORS response when it sees both, so the
    // header grants nothing and only breaks callers that would otherwise be
    // fine. Reflecting the request origin instead would "fix" it by handing
    // every origin a working credentialed grant, which is not something a
    // wildcard default should imply - configure an explicit `origin` to use
    // credentials.
    if (finalCorsOptions.credentials !== undefined && allowedOrigin !== "*") {
      res.setHeader(
        "Access-Control-Allow-Credentials",
        finalCorsOptions.credentials.toString(),
      );
    }

    // Handle methods
    if (finalCorsOptions.methods) {
      res.setHeader(
        "Access-Control-Allow-Methods",
        finalCorsOptions.methods.join(", "),
      );
    }

    // Handle allowed headers
    if (finalCorsOptions.allowedHeaders) {
      const allowedHeaders =
        typeof finalCorsOptions.allowedHeaders === "string"
          ? finalCorsOptions.allowedHeaders
          : finalCorsOptions.allowedHeaders.join(", ");
      res.setHeader("Access-Control-Allow-Headers", allowedHeaders);
    }

    // Handle exposed headers
    if (finalCorsOptions.exposedHeaders) {
      res.setHeader(
        "Access-Control-Expose-Headers",
        finalCorsOptions.exposedHeaders.join(", "),
      );
    }

    // Handle max age
    if (finalCorsOptions.maxAge !== undefined) {
      res.setHeader(
        "Access-Control-Max-Age",
        finalCorsOptions.maxAge.toString(),
      );
    }
  } catch (error) {
    logger.error("[mcp-proxy] error applying CORS headers", error);
  }
};

/**
 * The 2026-07-28 leg. Kept behind the same endpoint as the 2025-era leg so a
 * single URL serves both: `handleStreamRequest` classifies each POST and only
 * reaches `handle` for requests carrying the modern `_meta` envelope.
 */
/**
 * Called with the resource URIs an incoming `subscriptions/listen` asked to be
 * notified about, and returns a function that releases them.
 *
 * The 2026-07-28 revision has no `resources/subscribe`: a client expresses the
 * same intent through the `resourceSubscriptions` field of its listen filter,
 * which the serving entry answers itself. A proxy still has to act on it -
 * otherwise the filter is acknowledged and nothing upstream is ever subscribed,
 * so the client waits for updates that cannot arrive. The release runs when the
 * stream ends.
 */
export type ListenSubscriptionsHandler = (
  uris: string[],
) => Promise<() => void>;

/**
 * The instance serving one modern request, plus the teardown that releases it.
 *
 * `createServer` runs before the handler rather than inside its factory for two
 * reasons. It lets a throw reach the caller, which answers it exactly as the
 * 2025-era legs do (a thrown `Response` is honored, an auth-shaped error becomes
 * a 401) instead of becoming an opaque 500 from inside the SDK. And it puts the
 * instance's lifetime in our hands: the `subscriptions/listen` path builds an
 * instance the SDK closes without ever attaching a transport, and `close()` on a
 * transport-less instance is a no-op that never fires `onclose` - so hanging
 * teardown off `onclose` alone leaks the instance and everything registered on
 * it, once per opened stream, forever.
 */
type ModernInstance<T> = {
  server: T;
  teardown: () => void;
};

type ModernLeg<T> = {
  close: () => Promise<void>;
  /** Throws whatever `createServer` throws, for the caller to answer. */
  createInstance: (context: {
    authResult: unknown;
    body: unknown;
    req: http.IncomingMessage;
  }) => Promise<ModernInstance<T>>;
  handle: (
    instance: ModernInstance<T>,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: unknown,
  ) => Promise<void>;
  notify: ServerNotifier;
  /**
   * Ends an instance's exchange. `handle` does this itself; call it only for an
   * instance that never reached `handle`.
   */
  release: (instance: ModernInstance<T>) => Promise<void>;
};

/**
 * Whether a freshly built server instance can serve the 2026-07-28 modern
 * route.
 *
 * The first thing the modern SDK handler does when it starts serving a modern
 * request is dereference `server._supportedProtocolVersions` (an array) inside
 * `installDiscoverHandler`. A server built by the 1.x MCP SDK - which is what
 * fastmcp <=4.x hands mcp-proxy through its `^6.4.6` range - never sets that
 * property, so the dereference throws `Cannot read properties of undefined
 * (reading 'includes')` before the session is usable, and the failure surfaces
 * only against real 2026-07-28 traffic while legacy-handshake tests stay green
 * (issue #96).
 *
 * Duck-typing the exact property the SDK reads is the narrowest predicate that
 * predicts the crash, because it does not depend on the instance being any
 * particular class - only on the dereference the SDK is about to perform.
 *
 * The one thing that must be mirrored is *which* object gets dereferenced:
 * `serveModern` unwraps an `McpServer` to its inner `.server` first, so a
 * high-level instance has to be judged by that inner server. The wrapper itself
 * never declares the property, so checking it directly would refuse every
 * consumer using the SDK's high-level API. `instanceof` is the right test here
 * despite class identity being fragile in general: `McpServer` is imported from
 * the same module instance that provides `createMcpHandler`, so this comparison
 * is the very one `serveModern` makes - when it does not unwrap (a duplicated
 * SDK copy), neither do we, and the predicate still names the object that
 * actually crashes.
 */
const canServeModernRoute = (server: unknown): boolean => {
  const target = server instanceof McpServer ? server.server : server;

  return Array.isArray(
    (target as { _supportedProtocolVersions?: unknown })
      ._supportedProtocolVersions,
  );
};

/**
 * `createMcpHandler`'s factory is handed an era, not the underlying Node
 * request, but `createServer` is defined in terms of that request (consumers
 * derive per-request auth and context from it). `AsyncLocalStorage` carries the
 * already-built instance across the boundary; the store is established for the
 * whole `fetch` call, so every async continuation inside the factory sees it.
 */
const createModernLeg = <T extends ServerLike>({
  createServer,
  logger,
  onClose,
  onConnect,
  onListenSubscriptions,
}: {
  createServer: (request: http.IncomingMessage) => Promise<T>;
  logger: Logger;
  onClose?: (server: T) => Promise<void>;
  onConnect?: (server: T) => Promise<void>;
  onListenSubscriptions?: ListenSubscriptionsHandler;
}): ModernLeg<T> => {
  const requestContext = new AsyncLocalStorage<ModernInstance<T>>();

  const createInstance = async ({
    authResult,
    body,
    req,
  }: {
    authResult: unknown;
    body: unknown;
    req: http.IncomingMessage;
  }): Promise<ModernInstance<T>> => {
    const server = await createServer(req);

    // Everything below can throw, and by then `createServer` has already
    // registered whatever it registers - `proxyServer` adds an upstream
    // notification sink here. Teardown is therefore defined before the first
    // thing that can fail, so the catch can release the instance instead of
    // stranding it: nothing else will, because a failed `createInstance` never
    // reaches `handle`, and `close()` on an instance the SDK never attached a
    // transport to does not fire `onclose`.
    const target = server as unknown as Server;
    const previousOnClose = target.onclose;

    let releaseSubscriptions: (() => void) | undefined;
    let toreDown = false;

    // Idempotent, because it runs both from the instance's own `onclose` (when
    // a transport was attached and closed it) and from `handle`'s teardown.
    const teardown = () => {
      if (toreDown) {
        return;
      }

      toreDown = true;

      releaseSubscriptions?.();

      // Whatever the consumer's `createServer` registered - `proxyServer` uses
      // this to release its upstream notification sink.
      previousOnClose?.();

      if (onClose) {
        void onClose(server).catch((error: unknown) => {
          logger.error("[mcp-proxy] error in onClose", error);
        });
      }
    };

    target.onclose = teardown;

    try {
      // Refuse the modern route cleanly when `createServer` handed us an
      // instance the 2026-07-28 SDK handler cannot serve (a 1.x-SDK server -
      // see `canServeModernRoute`). Throwing here rather than routing to
      // `handle` turns what would be an opaque 500 from a TypeError deep inside
      // the SDK into a proper "unsupported protocol version" JSON-RPC error:
      // the throw runs the same teardown as any other `createInstance` failure
      // and reaches `handleCreateServerError`, which honors a thrown `Response`
      // verbatim. The check lives inside the try so the just-built instance is
      // torn down (its upstream sink released) exactly as on any other failure.
      if (!canServeModernRoute(server)) {
        throw new Response(
          JSON.stringify({
            error: {
              code: -32000,
              data: { reason: "server_missing_modern_protocol_support" },
              message:
                "Unsupported protocol version: the server instance cannot serve the 2026-07-28 protocol revision. It was built by the 1.x MCP SDK (e.g. fastmcp <=4.x pulling mcp-proxy through its `^6.4.6` range), which does not declare `_supportedProtocolVersions`. Upgrade the framework that builds it, or serve only 2025-era clients (`modern: false`).",
            },
            id: getRequestId(body),
            jsonrpc: "2.0",
          }),
          {
            headers: { "content-type": "application/json" },
            status: 400,
          },
        );
      }

      if (onListenSubscriptions) {
        const listenUris = readListenSubscriptions(body);

        if (listenUris.length > 0) {
          releaseSubscriptions = await onListenSubscriptions(listenUris);
        }
      }

      // Same convention the 2025-era legs use for a session's auth context.
      updateServerAuth(server, authResult);

      if (onConnect) {
        await onConnect(server);
      }
    } catch (error) {
      await server.close().catch(() => undefined);

      teardown();

      throw error;
    }

    return { server, teardown };
  };

  const handler: McpHttpHandler = createMcpHandler(
    () => {
      const instance = requestContext.getStore();

      if (!instance) {
        throw new Error(
          "[mcp-proxy] modern handler invoked outside of a request context",
        );
      }

      // `ServerLike` is structural; the factory contract wants the real class,
      // which is what every caller actually passes.
      return instance.server as unknown as Server;
    },
    {
      // The 2025-era leg below is sessionful, so the entry must not also serve
      // legacy traffic - `handleStreamRequest` routes it there instead.
      legacy: "reject",
      onerror: (error) => {
        logger.error("[mcp-proxy] modern handler error", error);
      },
    },
  );

  const nodeHandler = toNodeHandler({
    fetch: (request, options) => handler.fetch(request, options),
  });

  const release = async (instance: ModernInstance<T>) => {
    try {
      await instance.server.close();
    } catch (error) {
      logger.error("[mcp-proxy] error closing modern instance", error);
    }

    instance.teardown();
  };

  return {
    close: () => handler.close(),
    createInstance,
    handle: async (instance, req, res, body) => {
      try {
        await requestContext.run(instance, () => nodeHandler(req, res, body));
      } finally {
        // Resolves only once the response - including a streamed one - is
        // fully written, so this is the end of the exchange, not the middle.
        await release(instance);
      }
    },
    notify: handler.notify,
    release,
  };
};

/**
 * One 2025-era stream session, plus the two signals the reaper reads to decide
 * whether the client behind it still exists.
 *
 * A session deliberately outlives the connection that created it - that is what
 * makes replay-on-reconnect possible - so a dropped socket is not by itself the
 * end of a session, and the SDK does not treat it as one. What is missing is
 * anything that ever decides the client is not coming back, and deciding that
 * takes both fields: `openStreams` alone would reap a client that is mid-
 * request, and `lastActivityAt` alone would reap a client parked on an open
 * notification stream making no requests, which is an ordinary thing for a
 * stateful client to do and exactly what `keepAliveTimeout` exists to protect.
 */
type StreamSession<T> = {
  /**
   * Set once the reaper has closed this session. The entry outlives that call -
   * the SDK's `close()` does not await the `onclose` that removes it - so
   * without this a slow teardown would be re-selected and re-closed by every
   * sweep it spans.
   */
  closing: boolean;
  /**
   * When this session last received a request or finished a response. Only
   * consulted while `openStreams` is 0; an attached stream keeps the session
   * alive however stale this is.
   */
  lastActivityAt: number;
  /** Responses currently attached to this session, streaming or not. */
  openStreams: number;
  server: T;
  transport: NodeStreamableHTTPServerTransport;
};

/**
 * Marks a session busy for as long as `res` is attached, and stamps the idle
 * clock at both ends.
 *
 * The stamp on close is the one that matters. A dropped connection ends the
 * response, so it starts the countdown at the moment the client actually went
 * away rather than at its last request - without which a client that sat on a
 * quiet stream for an hour would be counted an hour stale the instant it drops,
 * and reaped before it could resume.
 */
const trackSessionStream = <T>(
  session: StreamSession<T>,
  res: http.ServerResponse,
  options?: {
    /**
     * Defer updating `lastActivityAt` until `commitActivity()` is called.
     * Keeps `openStreams` incremented so a slow legitimate upload or auth
     * callback is not reaped mid-flight, while rejected (401/413) requests
     * never extend the session's idle deadline.
     */
    deferActivity?: boolean;
  },
): { commitActivity: () => void } => {
  let recordActivity = !options?.deferActivity;

  if (recordActivity) {
    session.lastActivityAt = Date.now();
  }

  // A connection already gone by the time we get here has emitted `close`
  // as well, so subscribing now would hold the count above zero forever and
  // make the session immortal - the leak this is here to prevent.
  if (res.closed) {
    return {
      commitActivity: () => {
        session.lastActivityAt = Date.now();
      },
    };
  }

  session.openStreams += 1;

  // Fires for a completed response and an aborted one alike, so the count
  // cannot be stranded by a client vanishing mid-stream.
  res.once("close", () => {
    if (recordActivity) {
      session.lastActivityAt = Date.now();
    }
    session.openStreams -= 1;
  });

  return {
    commitActivity: () => {
      recordActivity = true;
      session.lastActivityAt = Date.now();
    },
  };
};

/**
 * Closes sessions whose client is gone.
 *
 * Teardown runs through `transport.close()` rather than dropping the entry, so
 * a reaped session takes the same path a `DELETE` takes: the transport's
 * `onclose` is what invokes `onClose`, closes the `Server` - which is where
 * `proxyServer` releases its upstream subscription lease - and removes the
 * entry. Nothing here has to know about any of that.
 */
const reapIdleSessions = async <T>(
  sessions: Record<string, StreamSession<T>>,
  idleTimeout: number,
  logger: Logger,
) => {
  const now = Date.now();

  for (const [sessionId, session] of Object.entries(sessions)) {
    if (
      session.closing ||
      session.openStreams > 0 ||
      now - session.lastActivityAt <= idleTimeout
    ) {
      continue;
    }

    logger.info(
      `[mcp-proxy] closing session ${sessionLogId(sessionId)}, idle for over ${idleTimeout}ms`,
    );

    // Marked before rather than after, because `close()` returns as soon as it
    // has handed off to `onclose` - the entry is still here at that point, and
    // stays until teardown finishes.
    session.closing = true;

    await session.transport.close();
  }
};

/**
 * A stateless request owns its `Server` and transport for exactly one exchange,
 * and the SDK never closes a stateless transport on its own. Closing it once the
 * response is done is what runs the transport's `onclose`, and so `onClose`.
 */
const closeWhenResponseEnds = (
  transport: NodeStreamableHTTPServerTransport,
  res: http.ServerResponse,
  logger: Logger,
) => {
  const close = () => {
    transport.close().catch((error: unknown) => {
      logger.error("[mcp-proxy] error closing stateless transport", error);
    });
  };

  // `createServer` is awaited before this runs, so the client can already be
  // gone - `close` has then fired and never will again, which would leave this
  // server resident for the life of the process.
  if (res.closed) {
    close();

    return;
  }

  res.once("close", close);
};

const handleStreamRequest = async <T extends ServerLike>({
  activeTransports,
  authenticate,
  authMiddleware,
  beforeDispatch,
  createServer,
  enableJsonResponse,
  endpoint,
  eventStore,
  eventStoreMaxEvents,
  logger,
  maxBodySize,
  modernHandler,
  oauth,
  onClose,
  onConnect,
  req,
  res,
  stateless,
}: {
  activeTransports: Record<string, StreamSession<T>>;
  authenticate?: (request: http.IncomingMessage) => Promise<unknown>;
  authMiddleware: AuthenticationMiddleware;
  beforeDispatch?: BeforeDispatchHandler<T>;
  createServer: (request: http.IncomingMessage) => Promise<T>;
  enableJsonResponse?: boolean;
  endpoint: string;
  eventStore?: EventStoreOption;
  eventStoreMaxEvents?: number;
  logger: Logger;
  maxBodySize?: MaxBodySizeOption;
  modernHandler?: ModernLeg<T>;
  oauth?: AuthConfig["oauth"];
  onClose?: (server: T) => Promise<void>;
  onConnect?: (server: T) => Promise<void>;
  req: http.IncomingMessage;
  res: http.ServerResponse;
  stateless?: boolean;
}) => {
  if (
    req.method === "POST" &&
    new URL(req.url!, "http://localhost").pathname === endpoint
  ) {
    let body: unknown;
    try {
      // In stateless mode, ignore session ID header entirely (like Python MCP SDK)
      const sessionId = stateless
        ? undefined
        : Array.isArray(req.headers["mcp-session-id"])
          ? req.headers["mcp-session-id"][0]
          : req.headers["mcp-session-id"];

      // Claimed here rather than at the session lookup below, because
      // everything in between can wait: reading a slow or large body,
      // `authenticate`, the modern leg's classification. A request that has
      // been on the wire longer than the idle timeout would otherwise be
      // answered with `Session not found` after uploading successfully,
      // its session reaped out from under it.
      const pendingSession = sessionId
        ? activeTransports[sessionId]
        : undefined;

      const pendingStream = pendingSession
        ? trackSessionStream(pendingSession, res, { deferActivity: true })
        : undefined;

      let transport: NodeStreamableHTTPServerTransport;

      let server: T;

      const bodyResult = await getBody(req, maxBodySize, logger);

      if (bodyResult.tooLarge) {
        sendPayloadTooLarge({
          logger,
          maxBodySize: bodyResult.limit,
          req,
          res,
        });

        return true;
      }

      body = bodyResult.body;

      // Per-request authentication for all requests
      // Store authResult to update existing sessions with fresh auth context
      const authentication = await authenticateRequest({
        authenticate,
        body,
        logger,
        oauth,
        req,
        res,
      });

      if (authentication.rejected) {
        return true;
      }

      pendingStream?.commitActivity();

      const { authResult } = authentication;

      // Era classification, once, at the entry boundary. `isLegacyRequest` is
      // the SDK's own routing predicate rather than a re-implementation, so
      // this branch cannot disagree with what the modern handler would do.
      // Non-POST verbs never reach here; they have no envelope and belong to
      // the 2025-era session machinery below either way.
      //
      // `isLegacyRequest` is false for anything it cannot positively call
      // legacy, which includes a body that is not a JSON-RPC message at all.
      // Those are not 2026-07-28 traffic and must keep the answer they have
      // always had, so only well-formed messages are offered to the modern
      // leg - a valid message carrying a malformed envelope still goes there,
      // which is where the spec says it should be diagnosed.
      // An empty batch is neither era's traffic; excluding it here keeps the
      // answer a 2025 client already gets rather than handing it to a leg that
      // classifies it as a rejection.
      if (modernHandler && isJsonRpcBody(body) && !isEmptyBatch(body)) {
        // The parsed body is passed to both calls: `toWebRequest` would
        // otherwise re-serialize it and `isLegacyRequest` would clone, read and
        // re-parse it, on every request of either era.
        const webRequest = await toWebRequest(req, body);

        if (!(await isLegacyRequest(webRequest, body))) {
          let instance;

          try {
            instance = await modernHandler.createInstance({
              authResult,
              body,
              req,
            });
          } catch (error) {
            await handleCreateServerError({ body, error, oauth, res });

            return true;
          }

          if (
            await answerBeforeDispatch({
              authMiddleware,
              authResult,
              beforeDispatch,
              body,
              logger,
              req,
              res,
              server: instance.server,
            })
          ) {
            await modernHandler.release(instance);

            return true;
          }

          await modernHandler.handle(instance, req, res, body);

          return true;
        }
      }

      if (sessionId) {
        const activeTransport = activeTransports[sessionId];
        if (!activeTransport) {
          sendSessionNotFoundResponse(res);

          return true;
        }

        transport = activeTransport.transport;
        server = activeTransport.server;

        // Already claimed above, before the first await.

        // Update session's auth context with fresh authentication result
        updateServerAuth(server, authResult);

        if (
          await answerBeforeDispatch({
            authMiddleware,
            authResult,
            beforeDispatch,
            body,
            logger,
            req,
            res,
            server,
          })
        ) {
          return true;
        }
      } else if (!sessionId && isInitializeRequest(body)) {
        // Create a new transport for the session
        transport = new NodeStreamableHTTPServerTransport({
          enableJsonResponse,
          eventStore: resolveEventStore(eventStore, eventStoreMaxEvents),
          onsessioninitialized: (_sessionId) => {
            // add only when the id Session id is generated (skip in stateless mode)
            if (!stateless && _sessionId) {
              const session: StreamSession<T> = {
                closing: false,
                lastActivityAt: Date.now(),
                openStreams: 0,
                server,
                transport,
              };

              activeTransports[_sessionId] = session;

              // The `initialize` response is this session's first attached
              // stream. Counting it here rather than at the shared
              // `handleRequest` below is what keeps a session created and then
              // immediately abandoned from starting life at zero activity.
              trackSessionStream(session, res);
            }
          },
          sessionIdGenerator: stateless ? undefined : randomUUID,
        });

        // Handle the server close event
        let isCleaningUp = false;

        transport.onclose = async () => {
          const sid = transport.sessionId;

          if (isCleaningUp) {
            return;
          }

          isCleaningUp = true;

          if (!stateless && sid && activeTransports[sid]) {
            await cleanupServer(server, logger, onClose);
            delete activeTransports[sid];
          } else if (stateless) {
            // In stateless mode, always call onClose when transport closes
            await cleanupServer(server, logger, onClose);
          }
        };

        try {
          server = await createServer(req);
        } catch (error) {
          await handleCreateServerError({ body, error, oauth, res });

          return true;
        }

        try {
          await server.connect(transport);

          if (onConnect) {
            await onConnect(server);
          }
        } catch (error) {
          // `cleanupServer` closes the server, which closes the transport it
          // just attached, which re-enters the `onclose` handler above - and
          // that leg cleans up unconditionally in stateless mode. Claim the
          // flag first so it bails instead of running `onClose` a second time.
          if (!isCleaningUp) {
            isCleaningUp = true;

            await cleanupServer(server, logger, onClose);
          }

          throw error;
        }

        if (
          await answerBeforeDispatch({
            authMiddleware,
            authResult,
            beforeDispatch,
            body,
            logger,
            req,
            res,
            server,
          })
        ) {
          // Never initialized, so never registered: nothing else would ever
          // release this server.
          if (!isCleaningUp) {
            isCleaningUp = true;

            await cleanupServer(server, logger, onClose);
          }

          return true;
        }

        if (stateless) {
          closeWhenResponseEnds(transport, res, logger);
        }

        await transport.handleRequest(req, res, body);

        // The transport can turn the `initialize` away itself (406, 415) before
        // it assigns a session id. Never registered, so nothing else would ever
        // release this server.
        if (!stateless && !transport.sessionId && !isCleaningUp) {
          isCleaningUp = true;

          await cleanupServer(server, logger, onClose);
        }

        return true;
      } else if (stateless && !sessionId && !isInitializeRequest(body)) {
        // In stateless mode, handle non-initialize requests by creating a new transport
        transport = new NodeStreamableHTTPServerTransport({
          enableJsonResponse,
          eventStore: resolveEventStore(eventStore, eventStoreMaxEvents),
          onsessioninitialized: () => {
            // No session tracking in stateless mode
          },
          sessionIdGenerator: undefined,
        });

        // Same exactly-once teardown as the initialize branch above: nothing
        // else ever closes this per-request server, so without it `onClose`
        // never fires and whatever `createServer` registered stays resident.
        let isCleaningUp = false;

        transport.onclose = async () => {
          if (isCleaningUp) {
            return;
          }

          isCleaningUp = true;

          await cleanupServer(server, logger, onClose);
        };

        try {
          server = await createServer(req);
        } catch (error) {
          await handleCreateServerError({ body, error, oauth, res });

          return true;
        }

        try {
          await server.connect(transport);

          if (onConnect) {
            await onConnect(server);
          }
        } catch (error) {
          if (!isCleaningUp) {
            isCleaningUp = true;

            await cleanupServer(server, logger, onClose);
          }

          throw error;
        }

        if (
          await answerBeforeDispatch({
            authMiddleware,
            authResult,
            beforeDispatch,
            body,
            logger,
            req,
            res,
            server,
          })
        ) {
          if (!isCleaningUp) {
            isCleaningUp = true;

            await cleanupServer(server, logger, onClose);
          }

          return true;
        }

        closeWhenResponseEnds(transport, res, logger);

        await transport.handleRequest(req, res, body);

        return true;
      } else {
        if (authenticate && isJsonRpcBody(body)) {
          sendSessionUnauthorizedResponse({ body, oauth, res });

          return true;
        }

        // Error if the server is not created but the request is not an initialize request
        res.setHeader("Content-Type", "application/json");

        res
          .writeHead(400)
          .end(
            createJsonRpcErrorResponse(
              -32000,
              "Bad Request: No valid session ID provided",
            ),
          );

        return true;
      }

      // Handle the request if the server is already created
      await transport.handleRequest(req, res, body);

      return true;
    } catch (error) {
      // The streaming transport may have already flushed response headers before
      // throwing (e.g. mid-stream). Writing status/headers again would throw
      // ERR_HTTP_HEADERS_SENT and crash the request, so bail out once committed —
      // mirroring the DELETE and SSE catch guards below.
      if (res.headersSent) {
        logger.error("[mcp-proxy] error handling request after headers sent", error);
        res.end();
        return true;
      }

      // Check for scope challenge errors
      if (isScopeChallengeError(error)) {
        sendScopeChallenge({
          authMiddleware,
          error,
          requestId: (body as { id?: unknown })?.id,
          res,
        });

        return true;
      }

      logger.error("[mcp-proxy] error handling request", error);

      res.setHeader("Content-Type", "application/json");

      res
        .writeHead(500)
        .end(createJsonRpcErrorResponse(-32603, "Internal Server Error"));
    }
    return true;
  }

  if (
    req.method === "GET" &&
    new URL(req.url!, "http://localhost").pathname === endpoint
  ) {
    // Return METHOD_NOT_ALLOWED so stateless clients' transport stops
    // reconnecting. Nothing issues session IDs in stateless mode, so that holds
    // for a client still sending one from before the switch as well.
    if (stateless) {
      res.writeHead(405, { Allow: "POST" }).end("Method Not Allowed");

      return true;
    }

    const sessionId = req.headers["mcp-session-id"] as string | undefined;

    if (!sessionId) {
      if (authenticate) {
        sendSessionUnauthorizedResponse({ oauth, res });

        return true;
      }

      res.writeHead(400).end("No sessionId");

      return true;
    }

    // Claimed before `authenticate` for the reason the POST branch claims
    // before its awaits: a slow callback must not let the reaper close the
    // session this stream is about to attach to.
    const pendingSession = activeTransports[sessionId];

    const pendingStream = pendingSession
      ? trackSessionStream(pendingSession, res, { deferActivity: true })
      : undefined;

    const authentication = await authenticateRequest({
      authenticate,
      logger,
      oauth,
      req,
      res,
    });

    if (authentication.rejected) {
      return true;
    }

    pendingStream?.commitActivity();

    const activeTransport = activeTransports[sessionId];

    if (!activeTransport) {
      sendSessionNotFoundResponse(res);

      return true;
    }

    const lastEventId = req.headers["last-event-id"] as string | undefined;

    if (lastEventId) {
      logger.info(
        `[mcp-proxy] client reconnecting with Last-Event-ID ${lastEventId} for session ${sessionLogId(sessionId)}`,
      );
    } else {
      logger.info(
        `[mcp-proxy] establishing new SSE stream for session ${sessionLogId(sessionId)}`,
      );
    }

    // Already claimed above, before `authenticate`.

    try {
      await activeTransport.transport.handleRequest(req, res);
    } catch (error) {
      // The standalone GET stream flushes SSE headers before it starts
      // replaying events (e.g. for a reconnecting client's Last-Event-ID), so a
      // mid-stream failure cannot be reported with a fresh status. The request
      // listener handed to createServer is async and never awaited, so a throw
      // here would reject as an unhandled rejection and leave the response
      // hanging. Settle it instead, mirroring the POST and DELETE catch guards.
      logger.error("[mcp-proxy] error handling stream request", error);

      if (res.headersSent) {
        res.end();
      } else {
        res.writeHead(500).end("Error handling request");
      }
    }

    return true;
  }

  if (
    req.method === "DELETE" &&
    new URL(req.url!, "http://localhost").pathname === endpoint
  ) {
    logger.info("[mcp-proxy] received delete request");

    // Stateless mode holds no sessions, so there is nothing for a DELETE to
    // end. 405 is the spec's answer for a server that does not let clients
    // terminate sessions.
    if (stateless) {
      res.writeHead(405, { Allow: "POST" }).end("Method Not Allowed");

      return true;
    }

    const sessionId = req.headers["mcp-session-id"] as string | undefined;

    if (!sessionId) {
      if (authenticate) {
        sendSessionUnauthorizedResponse({ oauth, res });

        return true;
      }

      res.writeHead(400).end("Invalid or missing sessionId");

      return true;
    }

    logger.info(
      "[mcp-proxy] received delete request for session",
      sessionLogId(sessionId),
    );

    const authentication = await authenticateRequest({
      authenticate,
      logger,
      oauth,
      req,
      res,
    });

    if (authentication.rejected) {
      return true;
    }

    const activeTransport = activeTransports[sessionId];

    if (!activeTransport) {
      sendSessionNotFoundResponse(res);

      return true;
    }

    try {
      // handleRequest for DELETE calls transport.close() internally,
      // which triggers the transport.onclose callback that already
      // handles server cleanup. No need to call cleanupServer again.
      await activeTransport.transport.handleRequest(req, res);
    } catch (error) {
      logger.error("[mcp-proxy] error handling delete request", error);

      if (!res.headersSent) {
        res.writeHead(500).end("Error handling delete request");
      }
    }

    return true;
  }

  return false;
};

/**
 * One legacy SSE session. The server is kept next to its transport because each
 * `POST /messages` is authenticated on its own, and its auth result has to
 * reach the server that will handle the message.
 */
type SSESession<T> = {
  server: T;
  transport: SSEServerTransport;
};

const handleSSERequest = async <T extends ServerLike>({
  activeTransports,
  authenticate,
  authMiddleware,
  beforeDispatch,
  createServer,
  endpoint,
  logger,
  maxBodySize,
  oauth,
  onClose,
  onConnect,
  req,
  res,
}: {
  activeTransports: Record<string, SSESession<T>>;
  authenticate?: (request: http.IncomingMessage) => Promise<unknown>;
  authMiddleware: AuthenticationMiddleware;
  beforeDispatch?: BeforeDispatchHandler<T>;
  createServer: (request: http.IncomingMessage) => Promise<T>;
  endpoint: string;
  logger: Logger;
  maxBodySize?: MaxBodySizeOption;
  oauth?: AuthConfig["oauth"];
  onClose?: (server: T) => Promise<void>;
  onConnect?: (server: T) => Promise<void>;
  req: http.IncomingMessage;
  res: http.ServerResponse;
}) => {
  if (
    req.method === "GET" &&
    new URL(req.url!, "http://localhost").pathname === endpoint
  ) {
    // Checked here rather than left to `createServer`, which need not check
    // credentials at all - one that does not would hand a session to anyone.
    const authentication = await authenticateRequest({
      authenticate,
      logger,
      oauth,
      req,
      res,
    });

    if (authentication.rejected) {
      return true;
    }

    const transport = new SSEServerTransport("/messages", res);

    let server: T;

    try {
      server = await createServer(req);
    } catch (error) {
      if (
        await handleResponseError(error, res, getWWWAuthenticateHeader(oauth))
      ) {
        return true;
      }

      res.writeHead(500).end("Error creating server");

      return true;
    }

    activeTransports[transport.sessionId] = { server, transport };

    let closed = false;
    let isCleaningUp = false;

    const handleResponseClose = async () => {
      closed = true;

      // Prevent recursive cleanup
      if (isCleaningUp) {
        return;
      }

      isCleaningUp = true;
      await cleanupServer(server, logger, onClose);

      delete activeTransports[transport.sessionId];
    };

    res.on("close", handleResponseClose);

    try {
      await server.connect(transport);

      await transport.send({
        jsonrpc: "2.0",
        method: "notifications/message",
        params: { data: "SSE Connection established", level: "info" },
      });

      if (onConnect) {
        await onConnect(server);
      }
    } catch (error) {
      if (!closed) {
        logger.error("[mcp-proxy] error connecting to server", error);

        // This session was published in activeTransports before connect so
        // legacy clients could use the endpoint sent over SSE. A failure here
        // leaves that entry unusable and keeps any server-owned resources
        // alive unless we tear it down explicitly. Claim cleanup before
        // closing: server.close() closes the transport, which re-enters the
        // response close handler above.
        isCleaningUp = true;
        await cleanupServer(server, logger, onClose);
        delete activeTransports[transport.sessionId];

        if (!res.headersSent) {
          res.writeHead(500).end("Error connecting to server");
        } else {
          res.end();
        }
      }
    }

    // `createServer` is awaited above, so the client can be gone before the
    // listener exists - `close` has then already fired and never will again.
    // Left alone the session sits in `activeTransports` and keeps whatever
    // `createServer` registered for the life of the process.
    if (res.closed && !isCleaningUp) {
      await handleResponseClose();
    }

    return true;
  }

  if (req.method === "POST" && req.url?.startsWith("/messages")) {
    const sessionId = new URL(req.url, "https://example.com").searchParams.get(
      "sessionId",
    );

    if (!sessionId) {
      res.writeHead(400).end("No sessionId");

      return true;
    }

    // Read here rather than by the SDK, so that `maxBodySize` bounds this
    // endpoint as it does the stream endpoint.
    const bodyResult = await getBody(req, maxBodySize, logger);

    if (bodyResult.tooLarge) {
      sendPayloadTooLarge({ logger, maxBodySize: bodyResult.limit, req, res });

      return true;
    }

    const { body } = bodyResult;

    // Every message is authenticated on its own, as on the stream endpoint.
    // The session id is not a credential, and a token revoked or downgraded
    // since the stream opened must stop working on the next message, not when
    // the stream closes.
    const authentication = await authenticateRequest({
      authenticate,
      body,
      logger,
      oauth,
      req,
      res,
    });

    if (authentication.rejected) {
      return true;
    }

    // Looked up after the awaits above, during which the stream may have
    // closed.
    const session = activeTransports[sessionId];

    if (!session) {
      res.writeHead(400).end("No active transport");

      return true;
    }

    // Handed `null` (a body that would not parse), the SDK would try to read
    // the body itself from a stream already drained; handed a string, it
    // would decode it a second time.
    if (typeof body !== "object" || body === null) {
      res.writeHead(400).end("Invalid message");

      return true;
    }

    try {
      updateServerAuth(session.server, authentication.authResult);

      if (
        await answerBeforeDispatch({
          authMiddleware,
          authResult: authentication.authResult,
          beforeDispatch,
          body,
          logger,
          req,
          res,
          server: session.server,
        })
      ) {
        return true;
      }

      await session.transport.handlePostMessage(req, res, body);
    } catch (error) {
      // The request listener passed to createServer is async and Node does not
      // observe its returned promise. Settle failures here instead of letting
      // a rejected legacy SSE POST become an unhandled rejection.
      logger.error("[mcp-proxy] error handling SSE message", error);

      if (res.headersSent) {
        res.end();
      } else {
        res.writeHead(500).end("Error handling SSE message");
      }
    }

    return true;
  }

  return false;
};

export const startHTTPServer = async <T extends ServerLike>({
  apiKey,
  authenticate,
  beforeDispatch,
  cors,
  createServer,
  enableJsonResponse,
  eventStore,
  eventStoreMaxEvents,
  host = "::",
  keepAliveTimeout = DEFAULT_KEEP_ALIVE_TIMEOUT,
  logger = console,
  maxBodySize,
  modern = true,
  oauth,
  onClose,
  onConnect,
  onListenSubscriptions,
  onUnhandledRequest,
  port,
  sessionIdleTimeout = DEFAULT_SESSION_IDLE_TIMEOUT,
  sseEndpoint = "/sse",
  sslCa,
  sslCert,
  sslKey,
  stateless,
  streamEndpoint = "/mcp",
}: {
  apiKey?: string;
  authenticate?: (request: http.IncomingMessage) => Promise<unknown>;
  /**
   * Lets the server answer a request with its own HTTP response before
   * mcp-proxy hands it to the transport - how a server sends MCP's 403
   * `insufficient_scope` challenge. Offered every message POSTed to the stream
   * endpoint or the SSE endpoint's `POST /messages`, once `authenticate` has
   * passed. See {@link BeforeDispatchHandler}.
   */
  beforeDispatch?: BeforeDispatchHandler<T>;
  cors?: boolean | CorsOptions;
  createServer: (request: http.IncomingMessage) => Promise<T>;
  enableJsonResponse?: boolean;
  /**
   * Event store for the streamable HTTP transport's resumability support.
   * Pass `false` to disable resumability entirely (recommended for
   * request/response-only deployments that don't need replay-on-reconnect).
   * Omit to get a fresh, bounded `InMemoryEventStore` per session - see
   * `eventStoreMaxEvents`. Pass an `EventStore` instance to bring your own
   * (e.g. a persistent, cross-process store); it will be shared across all
   * sessions handled by this server.
   */
  eventStore?: EventStoreOption;
  /**
   * Caps how many events the auto-created per-session `InMemoryEventStore`
   * retains (oldest evicted first) before it's overridden by an explicit
   * `eventStore`. Bounds memory for long-lived sessions. Default: 1000.
   */
  eventStoreMaxEvents?: number;
  host?: string;
  keepAliveTimeout?: number;
  /**
   * Receives the server's own diagnostics: requests it could not handle,
   * callbacks that threw, sessions opened, closed and reaped. Session ids are
   * logged as a short hash (the first 8 hex characters of their SHA-256), not
   * as the id itself. Default: `console`.
   */
  logger?: Logger;
  /**
   * Caps how many bytes of a request body the stream endpoint and the SSE
   * endpoint's `POST /messages` buffer, bounding the memory a single request
   * can consume. A request over the cap is answered with
   * `413 Payload Too Large` and the connection is closed. Default: 10485760
   * (10 MiB). Pass `false` to disable the cap entirely (unbounded buffering -
   * only safe behind a gateway that already limits body size).
   */
  maxBodySize?: MaxBodySizeOption;
  /**
   * Serve protocol revision 2026-07-28 alongside the 2025-era revisions on
   * `streamEndpoint`. Each POST is classified by whether it carries the
   * revision's per-request `_meta` envelope, so both eras share one URL and
   * neither client needs to know the other exists.
   *
   * Pass `false` to serve only 2025-era clients; 2026-07-28 traffic then falls
   * through to the session machinery, which does not recognise it. The leg
   * lives on `streamEndpoint`, so it is also absent when that is `null`.
   * Default: `true`.
   */
  modern?: boolean;
  oauth?: AuthConfig["oauth"];
  /**
   * Called when a server instance is torn down.
   *
   * The unit of "a server" differs by protocol era: a 2025-era connection holds
   * one instance for the life of its session, while 2026-07-28 builds a fresh
   * one per request - so on that leg this fires once per request. Keep it cheap
   * and idempotent. A rejection is logged and does not stop the rest of
   * teardown.
   */
  onClose?: (server: T) => Promise<void>;
  /**
   * Called when a server instance is created. Fires once per session on the
   * 2025-era legs and once per request on the 2026-07-28 leg - see `onClose`.
   */
  onConnect?: (server: T) => Promise<void>;
  /**
   * Acts on the `resourceSubscriptions` of an incoming 2026-07-28
   * `subscriptions/listen`. A proxy uses this to subscribe upstream; without it
   * the filter is honored locally and the client is never told anything
   * changed. See {@link ListenSubscriptionsHandler}.
   */
  onListenSubscriptions?: ListenSubscriptionsHandler;
  onUnhandledRequest?: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ) => Promise<void>;
  port: number;
  /**
   * How long a stateful stream session survives with no stream attached and no
   * requests before it is closed, in milliseconds. Default: 1800000 (30
   * minutes). Pass `0` to keep every session until its client sends `DELETE`.
   *
   * Ending a session is the client's job, and most 2025-era clients never do
   * it - they close a laptop or lose a network and are simply never heard from
   * again. Each one left behind holds a `Server`, a transport and an event
   * store that goes on buffering notifications it can no longer deliver, for as
   * long as the process runs.
   *
   * A session with a stream attached is never closed however long it has been
   * quiet, so this does not cut off a client parked on the notification stream.
   * What it costs is resumability past the timeout: a client returning later
   * with a `Last-Event-ID` gets a new session instead of its replay.
   */
  sessionIdleTimeout?: number;
  sseEndpoint?: null | string;
  sslCa?: null | string;
  sslCert?: null | string;
  sslKey?: null | string;
  stateless?: boolean;
  streamEndpoint?: null | string;
}): Promise<SSEServer> => {
  // Both registries are keyed by session ids the client sends, so neither may
  // inherit from `Object.prototype`. An id such as `__proto__` or `constructor`
  // would otherwise resolve to a built-in instead of missing, and the stream
  // tracking that runs before `authenticate` would write onto it.
  const activeSSETransports: Record<string, SSESession<T>> =
    Object.create(null);

  const activeStreamTransports: Record<string, StreamSession<T>> =
    Object.create(null);

  const authMiddleware = new AuthenticationMiddleware({ apiKey, oauth });

  // Only built when the stream endpoint exists: 2026-07-28 has no SSE-transport
  // counterpart, so an SSE-only deployment has nowhere to serve it.
  const modernHandler =
    modern && streamEndpoint
      ? createModernLeg({
          createServer,
          logger,
          onClose,
          onConnect,
          onListenSubscriptions,
        })
      : undefined;

  /**
   * @author https://dev.classmethod.jp/articles/mcp-sse/
   */
  const handleRequest = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> => {
    ensureUtf8ResponseCharset(res);

    // Apply CORS headers
    applyCorsHeaders(req, res, cors, logger);

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === "GET" && req.url === `/ping`) {
      res.writeHead(200).end("pong");
      return;
    }

    // Determine whether the request targets an MCP protocol endpoint (SSE
    // or HTTP Stream). For those endpoints, onUnhandledRequest MUST NOT run
    // first — some consumers (e.g. fastmcp) use it as a catch-all 404 handler
    // and would otherwise short-circuit the MCP protocol handlers.
    // Use a fixed base because `host` may be "::" (IPv6 any), which is not a
    // valid URL authority. We only need pathname here.
    // A malformed request target (e.g. "//") makes `new URL` throw, which
    // would crash the process from this listener, so reject it with 400.
    let requestUrl: URL;
    try {
      requestUrl = new URL(req.url || "", "http://localhost");
    } catch {
      res.writeHead(400).end("Bad Request");
      return;
    }
    // The legacy SSE transport tells its client to POST to `/messages`. That
    // request belongs to the protocol handler as much as the endpoints do, but
    // only when it names a session this server holds - a `/messages` route of
    // the consumer's own keeps working.
    const isLegacySSEMessage =
      req.method === "POST" &&
      requestUrl.pathname === "/messages" &&
      Object.hasOwn(
        activeSSETransports,
        requestUrl.searchParams.get("sessionId") ?? "",
      );
    const isMcpEndpoint =
      isLegacySSEMessage ||
      (sseEndpoint && requestUrl.pathname === sseEndpoint) ||
      (streamEndpoint && requestUrl.pathname === streamEndpoint);

    // Let non-MCP routes (e.g. /health, /ready, OAuth metadata) be handled
    // before auth — API key auth protects MCP protocol endpoints, not custom routes.
    if (onUnhandledRequest && !isMcpEndpoint) {
      try {
        await onUnhandledRequest(req, res);
      } catch (error) {
        logger.error("[mcp-proxy] error handling custom route", error);

        if (res.headersSent) {
          res.end();
        } else {
          res.writeHead(500).end("Error handling custom route");
        }

        return;
      }

      if (res.writableEnded) {
        return;
      }
    }

    // Check authentication for MCP protocol endpoints
    if (!authMiddleware.validateRequest(req)) {
      const authResponse = authMiddleware.getUnauthorizedResponse();
      res.writeHead(401, authResponse.headers);
      res.end(authResponse.body);
      return;
    }

    if (
      sseEndpoint &&
      (await handleSSERequest({
        activeTransports: activeSSETransports,
        authenticate,
        authMiddleware,
        beforeDispatch,
        createServer,
        endpoint: sseEndpoint,
        logger,
        maxBodySize,
        oauth,
        onClose,
        onConnect,
        req,
        res,
      }))
    ) {
      return;
    }

    if (
      streamEndpoint &&
      (await handleStreamRequest({
        activeTransports: activeStreamTransports,
        authenticate,
        authMiddleware,
        beforeDispatch,
        createServer,
        enableJsonResponse,
        endpoint: streamEndpoint,
        eventStore,
        eventStoreMaxEvents,
        logger,
        maxBodySize,
        modernHandler,
        oauth,
        onClose,
        onConnect,
        req,
        res,
        stateless,
      }))
    ) {
      return;
    }

    res.writeHead(404).end();
  };

  // Node never awaits a request listener, so a throw that escapes the handlers
  // above would surface as an unhandled rejection - fatal under Node's default
  // - and leave the client waiting on a response that never comes. The
  // handlers settle the failures they expect; this is the backstop for the
  // ones they do not.
  const requestListener: http.RequestListener = (req, res) => {
    void handleRequest(req, res).catch((error: unknown) => {
      logger.error("[mcp-proxy] error handling request", error);

      if (res.headersSent) {
        res.end();
      } else {
        res.writeHead(500).end("Internal Server Error");
      }
    });
  };

  let httpServer: http.Server | https.Server;
  if (sslCa || sslCert || sslKey) {
    const options: https.ServerOptions = {};
    if (sslCa) {
      try {
        options.ca = fs.readFileSync(sslCa);
      } catch (error) {
        throw new Error(
          `Failed to read CA file '${sslCa}': ${(error as Error).message}`,
          { cause: error },
        );
      }
    }
    if (sslCert) {
      try {
        options.cert = fs.readFileSync(sslCert);
      } catch (error) {
        throw new Error(
          `Failed to read certificate file '${sslCert}': ${(error as Error).message}`,
          { cause: error },
        );
      }
    }
    if (sslKey) {
      try {
        options.key = fs.readFileSync(sslKey);
      } catch (error) {
        throw new Error(
          `Failed to read key file '${sslKey}': ${(error as Error).message}`,
          { cause: error },
        );
      }
    }
    httpServer = https.createServer(options, requestListener);
  } else {
    httpServer = http.createServer(requestListener);
  }

  // Keep stateful stream sessions from being torn down when Node closes
  // otherwise-idle HTTP keep-alive sockets after its 5 second default.
  httpServer.keepAliveTimeout = keepAliveTimeout;
  httpServer.headersTimeout = Math.max(
    httpServer.headersTimeout,
    keepAliveTimeout + 1000,
  );

  // Sessions survive the connections that create them, and are meant to be
  // ended by a `DELETE` that most clients never send. Without this sweep, every
  // client that just stops talking leaves its session resident for the life of
  // the process.
  let sweeping = false;

  const sessionReaper =
    sessionIdleTimeout > 0
      ? setInterval(
          () => {
            // A sweep yields on each session it closes, so a large enough
            // backlog can span ticks. Overlapping sweeps would not corrupt
            // anything - `closing` already keeps one session from being closed
            // twice - but they would pile up redundant passes over the map.
            if (sweeping) {
              return;
            }

            sweeping = true;

            void reapIdleSessions(
              activeStreamTransports,
              sessionIdleTimeout,
              logger,
            )
              .catch((error: unknown) => {
                logger.error("[mcp-proxy] error sweeping idle sessions", error);
              })
              .finally(() => {
                sweeping = false;
              });
          },
          Math.min(SESSION_SWEEP_INTERVAL, sessionIdleTimeout),
        )
      : undefined;

  // Reclaiming memory is not a reason to keep a process alive.
  sessionReaper?.unref();

  try {
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        httpServer.off("error", onError);
        httpServer.off("listening", onListening);
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      const onListening = () => {
        cleanup();
        resolve();
      };

      httpServer.once("error", onError);
      httpServer.once("listening", onListening);

      try {
        httpServer.listen(port, host);
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  } catch (error) {
    if (sessionReaper) {
      clearInterval(sessionReaper);
    }

    throw error;
  }

  return {
    close: async () => {
      if (sessionReaper) {
        clearInterval(sessionReaper);
      }

      for (const { transport } of Object.values(activeSSETransports)) {
        await transport.close();
      }

      for (const transport of Object.values(activeStreamTransports)) {
        await transport.transport.close();
      }

      await modernHandler?.close();

      return new Promise((resolve, reject) => {
        // A socket that carried a closed `subscriptions/listen` stream stays
        // counted as in-flight even though the exchange is over, and `close()`
        // waits seconds for it - long enough to eat most of the CLI's
        // graceful-shutdown budget. Anything genuinely still running gets this
        // grace period first; only what outlives it is cut off. Unref'd so it
        // never holds the process open by itself.
        const forceTimer = setTimeout(() => {
          httpServer.closeAllConnections();
        }, FORCE_CLOSE_GRACE_PERIOD);

        forceTimer.unref();

        httpServer.close((error) => {
          clearTimeout(forceTimer);

          if (error) {
            reject(error);

            return;
          }

          resolve();
        });

        // Keep-alive sockets with nothing on them would otherwise hold
        // `close()` open; releasing them costs no in-flight work.
        httpServer.closeIdleConnections();
      });
    },
    notify: modernHandler?.notify ?? NO_MODERN_SUBSCRIBERS,
  };
};
