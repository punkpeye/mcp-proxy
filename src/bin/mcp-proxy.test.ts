import { getRandomPort } from "get-port-please";
import { type ChildProcess, spawn } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";

/**
 * Each case boots the CLI with `tsx`, which then spawns the stdio fixture, so
 * the wall clock is dominated by TypeScript transpilation. The explicit
 * timeouts give that room under parallel load.
 */
describe("mcp-proxy CLI endpoint options", () => {
  let proc: ChildProcess | undefined;

  afterEach(() => {
    proc?.kill();
    proc = undefined;
  });

  const startCli = async (options: string[]) => {
    const port = await getRandomPort("127.0.0.1");

    // Keep MCP_PROXY_* from the environment out of yargs' `.env()` lookup.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !key.startsWith("MCP_PROXY"),
      ),
    );

    proc = spawn(
      "tsx",
      [
        "src/bin/mcp-proxy.ts",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        ...options,
        "--",
        "tsx",
        "src/fixtures/simple-stdio-server.ts",
      ],
      { env, stdio: "pipe" },
    );

    const baseUrl = `http://127.0.0.1:${port}`;

    // The server listens a moment after it logs that it is starting.
    for (let attempt = 0; attempt < 200; attempt++) {
      try {
        await fetch(`${baseUrl}/`);

        return baseUrl;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }

    throw new Error("mcp-proxy did not start listening");
  };

  const initialize = (url: string) =>
    fetch(url, {
      body: JSON.stringify({
        id: 1,
        jsonrpc: "2.0",
        method: "initialize",
        params: {
          capabilities: {},
          clientInfo: { name: "test", version: "1.0.0" },
          protocolVersion: "2025-06-18",
        },
      }),
      headers: {
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
      },
      method: "POST",
    });

  const openSseStream = async (url: string) => {
    const controller = new AbortController();
    const response = await fetch(url, {
      headers: { Accept: "text/event-stream" },
      signal: controller.signal,
    });

    controller.abort();

    return response.status;
  };

  it("serves the stream transport on --endpoint with --server stream", async () => {
    const baseUrl = await startCli([
      "--server",
      "stream",
      "--endpoint",
      "/custom",
    ]);

    expect((await initialize(`${baseUrl}/custom`)).status).toBe(200);
    expect((await initialize(`${baseUrl}/mcp`)).status).toBe(404);
  }, 30000);

  it("serves the SSE transport on --endpoint with --server sse", async () => {
    const baseUrl = await startCli([
      "--server",
      "sse",
      "--endpoint",
      "/custom",
    ]);

    expect(await openSseStream(`${baseUrl}/custom`)).toBe(200);
    expect(await openSseStream(`${baseUrl}/sse`)).toBe(404);
  }, 30000);

  it("lets --streamEndpoint override --endpoint", async () => {
    const baseUrl = await startCli([
      "--server",
      "stream",
      "--endpoint",
      "/ignored",
      "--streamEndpoint",
      "/chosen",
    ]);

    expect((await initialize(`${baseUrl}/chosen`)).status).toBe(200);
    expect((await initialize(`${baseUrl}/ignored`)).status).toBe(404);
  }, 30000);

  it("adds every repeated --corsAddAllowedHeader to the allowed headers", async () => {
    const baseUrl = await startCli([
      "--corsAddAllowedHeader",
      "X-API-Key",
      "--corsAddAllowedHeader",
      "X-Trace-Id",
    ]);

    const response = await fetch(`${baseUrl}/mcp`, {
      headers: { Origin: "https://example.com" },
      method: "OPTIONS",
    });

    const allowedHeaders = response.headers.get("Access-Control-Allow-Headers");
    expect(allowedHeaders).toContain("X-API-Key");
    expect(allowedHeaders).toContain("X-Trace-Id");
  }, 30000);

  it("ignores --endpoint and keeps both defaults without --server", async () => {
    const baseUrl = await startCli(["--endpoint", "/custom"]);

    expect((await initialize(`${baseUrl}/mcp`)).status).toBe(200);
    expect(await openSseStream(`${baseUrl}/sse`)).toBe(200);
    expect((await initialize(`${baseUrl}/custom`)).status).toBe(404);
  }, 30000);
});

describe("mcp-proxy CLI command arguments", () => {
  /**
   * Run the CLI, and return the arguments the spawned command received. The
   * fixture prints them to stderr, which mcp-proxy passes through, and exits.
   */
  const spawnedArgs = async (cliArgs: string[]) => {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !key.startsWith("MCP_PROXY"),
      ),
    );

    const proc = spawn("tsx", ["src/bin/mcp-proxy.ts", ...cliArgs], {
      env,
      stdio: "pipe",
    });

    let stderr = "";

    proc.stderr.on("data", (chunk) => {
      stderr += chunk;
    });

    try {
      for (let attempt = 0; attempt < 200; attempt++) {
        const match = /^argv: (.*)$/m.exec(stderr);

        if (match) {
          return JSON.parse(match[1]) as string[];
        }

        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    } finally {
      proc.kill();
    }

    throw new Error(`the command never reported its arguments:\n${stderr}`);
  };

  it("passes the command's own flags through without --", async () => {
    expect(
      await spawnedArgs([
        "--port",
        "0",
        "tsx",
        "src/fixtures/print-argv.ts",
        "-y",
        "@scope/pkg",
        "--port",
        "3000",
        "1e3",
      ]),
    ).toEqual(["-y", "@scope/pkg", "--port", "3000", "1e3"]);
  }, 30000);

  it("takes one value per --corsAddAllowedHeader without --", async () => {
    expect(
      await spawnedArgs([
        "--port",
        "0",
        "--corsAddAllowedHeader",
        "X-API-Key",
        "tsx",
        "src/fixtures/print-argv.ts",
        "-y",
        "@scope/pkg",
      ]),
    ).toEqual(["-y", "@scope/pkg"]);
  }, 30000);

  it("passes everything after -- to the command as written", async () => {
    expect(
      await spawnedArgs([
        "--port",
        "0",
        "--",
        "tsx",
        "src/fixtures/print-argv.ts",
        "-y",
        "@scope/pkg",
        "1.0",
      ]),
    ).toEqual(["-y", "@scope/pkg", "1.0"]);
  }, 30000);
});

describe("mcp-proxy CLI option checks", () => {
  /**
   * Run the CLI until it exits, or until it starts serving, which means it
   * accepted the options; it is stopped there.
   */
  const runCli = (cliArgs: string[]) =>
    new Promise<{ exitCode: null | number; stderr: string }>((resolve) => {
      const env = Object.fromEntries(
        Object.entries(process.env).filter(
          ([key]) => !key.startsWith("MCP_PROXY"),
        ),
      );

      const proc = spawn(
        "tsx",
        [
          "src/bin/mcp-proxy.ts",
          ...cliArgs,
          "--",
          "tsx",
          "src/fixtures/simple-stdio-server.ts",
        ],
        { env, stdio: "pipe" },
      );

      let stderr = "";
      let stdout = "";

      proc.stderr.on("data", (chunk) => {
        stderr += chunk;
      });

      proc.stdout.on("data", (chunk) => {
        stdout += chunk;

        if (stdout.includes("starting server on port")) {
          proc.kill();
        }
      });

      proc.on("exit", (exitCode) => {
        resolve({ exitCode, stderr });
      });
    });

  const sslCa = ["--sslCa", "src/fixtures/certs/ca-cert.pem"];
  const sslCert = ["--sslCert", "src/fixtures/certs/server-cert.pem"];
  const sslKey = ["--sslKey", "src/fixtures/certs/server-key.pem"];

  it.each([
    { cliArgs: sslCert },
    { cliArgs: sslKey },
    { cliArgs: sslCa },
  ])("refuses HTTPS without a certificate and its key: $cliArgs", async ({
    cliArgs,
  }) => {
    expect(
      await runCli(["--host", "127.0.0.1", "--port", "0", ...cliArgs]),
    ).toEqual({
      exitCode: 1,
      stderr: expect.stringContaining(
        "Error: HTTPS needs both --sslCert and --sslKey.",
      ),
    });
  }, 30000);

  it("does not refuse a certificate with its key", async () => {
    const { stderr } = await runCli([
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      ...sslCert,
      ...sslKey,
    ]);

    expect(stderr).not.toContain("Error:");
  }, 30000);

  it.each([
    "connectionTimeout",
    "gracefulShutdownTimeout",
    "keepAliveTimeout",
    "port",
    "requestTimeout",
  ])("refuses a --%s that is not a number", async (option) => {
    const portArgs = option === "port" ? [] : ["--port", "0"];

    expect(
      await runCli(["--host", "127.0.0.1", ...portArgs, `--${option}`, "5m"]),
    ).toEqual({
      exitCode: 1,
      stderr: expect.stringContaining(
        `Error: --${option} must be a number >= 0 (got NaN).`,
      ),
    });
  }, 30000);
});

describe("mcp-proxy CLI MCP_PROXY_PORT", () => {
  /**
   * Run the CLI until it logs the port it is about to listen on, and return
   * that port, or until it exits, and return its stderr.
   */
  const runCli = (
    port: string,
    cliArgs: string[] = [],
    command = ["tsx", "src/fixtures/simple-stdio-server.ts"],
  ) =>
    new Promise<string>((resolve) => {
      const proc = spawn(
        "tsx",
        [
          "src/bin/mcp-proxy.ts",
          "--host",
          "127.0.0.1",
          ...cliArgs,
          "--",
          ...command,
        ],
        { env: { ...process.env, MCP_PROXY_PORT: port }, stdio: "pipe" },
      );

      let stderr = "";
      let stdout = "";

      proc.stderr.on("data", (chunk) => {
        stderr += chunk;
      });

      proc.stdout.on("data", (chunk) => {
        stdout += chunk;

        const match = /starting server on port (\d+)/.exec(stdout);

        if (match) {
          proc.kill();
          resolve(match[1]);
        }
      });

      proc.on("close", () => {
        resolve(stderr);
      });
    });

  it("listens on the default port when Kubernetes set MCP_PROXY_PORT for a Service", async () => {
    expect(await runCli("tcp://10.0.0.11:9000")).toBe("8080");
  }, 30000);

  it("listens on --port when Kubernetes set MCP_PROXY_PORT for a Service", async () => {
    expect(await runCli("tcp://10.0.0.11:9000", ["--port", "0"])).toBe("0");
  }, 30000);

  it("passes the MCP_PROXY_PORT that Kubernetes set on to the command", async () => {
    const printPort = "console.error(`got ${process.env.MCP_PROXY_PORT}`)";

    expect(
      await runCli("tcp://10.0.0.11:9000", [], ["node", "-e", printPort]),
    ).toContain("got tcp://10.0.0.11:9000");
  }, 30000);

  it("listens on the port in MCP_PROXY_PORT", async () => {
    expect(await runCli("0")).toBe("0");
  }, 30000);

  it("refuses an MCP_PROXY_PORT that is not a number", async () => {
    expect(await runCli("5m")).toContain(
      "Error: --port must be a number >= 0 (got NaN).",
    );
  }, 30000);
});
