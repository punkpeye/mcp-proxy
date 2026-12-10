// Reports the arguments it was started with, then exits, so a test can see
// what mcp-proxy passed to the command it spawned.
console.error(`argv: ${JSON.stringify(process.argv.slice(2))}`);

process.exit(0);
