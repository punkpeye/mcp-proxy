import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
  InMemoryTransport,
  ProtocolError,
  Server,
} from "@modelcontextprotocol/server";
import { getRandomPort } from "get-port-please";
import { describe, expect, it } from "vitest";

import { createProxyServer } from "./createProxyServer.js";
import { proxyServer } from "./proxyServer.js";
import { startHTTPServer } from "./startHTTPServer.js";

const connect = async (client: Client, server: Server) => {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();

  await server.connect(serverTransport);
  await client.connect(clientTransport);
};

/**
 * A client connected through the proxy to a server that puts one item on each
 * page, and the cursors that server was asked for.
 *
 * The tests send plain requests from that client, because `client.listTools()`
 * and its siblings fetch every page by themselves.
 */
const createEnvironment = async ({ pages }: { pages: number }) => {
  const cursors: (string | undefined)[] = [];

  const turnTo = (cursor: string | undefined) => {
    cursors.push(cursor);

    const page = Number(cursor ?? 1);

    return {
      name: `item-${page}`,
      nextCursor: page < pages ? String(page + 1) : undefined,
    };
  };

  const upstream = new Server(
    { name: "upstream", version: "1.0.0" },
    { capabilities: { prompts: {}, resources: {}, tools: {} } },
  );

  upstream.setRequestHandler("prompts/list", async (request) => {
    const { name, nextCursor } = turnTo(request.params?.cursor);

    return { nextCursor, prompts: [{ name }] };
  });

  upstream.setRequestHandler("resources/list", async (request) => {
    const { name, nextCursor } = turnTo(request.params?.cursor);

    return { nextCursor, resources: [{ name, uri: `file:///${name}` }] };
  });

  upstream.setRequestHandler("resources/templates/list", async (request) => {
    const { name, nextCursor } = turnTo(request.params?.cursor);

    return {
      nextCursor,
      resourceTemplates: [{ name, uriTemplate: `file:///${name}/{path}` }],
    };
  });

  upstream.setRequestHandler("tools/list", async (request) => {
    const { name, nextCursor } = turnTo(request.params?.cursor);

    return {
      nextCursor,
      tools: [
        {
          inputSchema: { type: "object" as const },
          name,
          outputSchema: {
            properties: { rows: { type: "number" } },
            type: "object" as const,
          },
        },
      ],
    };
  });

  // Not what `outputSchema` says: `rows` is a string.
  upstream.setRequestHandler("tools/call", async () => ({
    content: [{ text: "3 rows deleted", type: "text" as const }],
    structuredContent: { rows: "3" },
  }));

  const upstreamClient = new Client({ name: "mcp-proxy", version: "1.0.0" });

  await connect(upstreamClient, upstream);

  const { server, serverCapabilities } = createProxyServer(upstreamClient);

  await proxyServer({ client: upstreamClient, server, serverCapabilities });

  const client = new Client({ name: "client", version: "1.0.0" });

  await connect(client, server);

  return { client, cursors };
};

describe("lists cross the proxy one page at a time", () => {
  it.each([
    { items: "prompts", method: "prompts/list" },
    { items: "resources", method: "resources/list" },
    { items: "resourceTemplates", method: "resources/templates/list" },
    { items: "tools", method: "tools/list" },
  ] as const)("forwards $method for the page asked for", async (list) => {
    // More than the 64 pages at which the SDK's `client.list*()` give up.
    const { client, cursors } = await createEnvironment({ pages: 100 });

    expect(await client.request({ method: list.method })).toMatchObject({
      [list.items]: [{ name: "item-1" }],
      nextCursor: "2",
    });

    expect(
      await client.request({ method: list.method, params: { cursor: "2" } }),
    ).toMatchObject({
      [list.items]: [{ name: "item-2" }],
      nextCursor: "3",
    });

    expect(cursors).toEqual([undefined, "2"]);
  });

  it("hands over a tool result that does not match its output schema", async () => {
    const { client } = await createEnvironment({ pages: 1 });

    await client.request({ method: "tools/list" });

    const result = await client.request({
      method: "tools/call",
      params: { name: "item-1" },
    });

    // The tool has run. An error here would tell the caller that it had not.
    expect(result).toMatchObject({
      content: [{ text: "3 rows deleted", type: "text" }],
      structuredContent: { rows: "3" },
    });
  });
});

/**
 * A client connected through the proxy to a 2026-07-28 HTTP server, whose tool
 * names a header for its `region` argument. `seen` is what each call carried in
 * that header, and a `strict` server refuses a call without it.
 */
const createHeaderEnvironment = async ({ strict }: { strict: boolean }) => {
  const upstream = { header: "Region", lists: 0, seen: [] as unknown[] };
  const port = await getRandomPort();

  const httpServer = await startHTTPServer({
    createServer: async () => {
      const server = new Server(
        { name: "upstream", version: "1.0.0" },
        { capabilities: { tools: {} } },
      );

      server.setRequestHandler("tools/list", async () => {
        upstream.lists++;

        return {
          tools: [
            {
              inputSchema: {
                properties: {
                  region: { type: "string", "x-mcp-header": upstream.header },
                },
                type: "object" as const,
              },
              name: "deploy",
            },
          ],
        };
      });

      server.setRequestHandler("tools/call", async (_request, ctx) => {
        const name = `Mcp-Param-${upstream.header}`;
        const value = ctx.http?.req?.headers.get(name);

        upstream.seen.push(value);

        if (strict && !value) {
          throw new ProtocolError(-32020, `${name} is missing`);
        }

        return { content: [{ text: "deployed", type: "text" as const }] };
      });

      return server;
    },
    port,
  });

  const upstreamClient = new Client(
    { name: "mcp-proxy", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );

  await upstreamClient.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)),
  );

  const { server, serverCapabilities } = createProxyServer(upstreamClient);

  await proxyServer({ client: upstreamClient, server, serverCapabilities });

  const client = new Client({ name: "client", version: "1.0.0" });

  await connect(client, server);

  return {
    call: () =>
      client.request({
        method: "tools/call",
        params: { arguments: { region: "eu" }, name: "deploy" },
      }),
    close: async () => {
      await client.close();
      await upstreamClient.close();
      await httpServer.close();
    },
    list: () => client.request({ method: "tools/list" }),
    upstream,
  };
};

describe("the arguments of a listed tool reach the headers it names", () => {
  // A server that does not refuse the call is the one that matters: nothing
  // tells the SDK that the header is missing, so it would never be sent.
  it("sends them without the server asking", async () => {
    const { call, close, list, upstream } = await createHeaderEnvironment({
      strict: false,
    });

    try {
      await list();
      await call();

      expect(upstream).toMatchObject({ lists: 1, seen: ["eu"] });
    } finally {
      await close();
    }
  }, 30_000);

  it("lists the tools again when the server has renamed the header", async () => {
    const { call, close, list, upstream } = await createHeaderEnvironment({
      strict: true,
    });

    try {
      await list();

      upstream.header = "Zone";

      await expect(call()).resolves.toMatchObject({
        content: [{ text: "deployed", type: "text" }],
      });
      expect(upstream.seen.at(-1)).toBe("eu");
    } finally {
      await close();
    }
  }, 30_000);
});
