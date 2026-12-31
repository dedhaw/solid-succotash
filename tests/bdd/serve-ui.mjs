// Serves the built UI for a run: `vite preview`, except that it keeps idle
// connections open. scripts/bdd.sh starts it from apps/desktop.
//
//   node serve-ui.mjs <port> <folder>
//
// A microVM's network refuses some new connections when several are opened at
// once. The app asks the daemon again, but a browser asks for a script once,
// and one that is loaded late (the terminal's) then never comes. Node closes a
// connection after 5 idle seconds; kept open, it is used again instead.
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [port, outDir] = process.argv.slice(2);
const vite = createRequire(join(process.cwd(), "package.json")).resolve("vite");
const { preview } = await import(pathToFileURL(vite).href);
const server = await preview({
	build: { outDir },
	preview: { host: "0.0.0.0", port: Number(port), strictPort: true },
});
server.httpServer.keepAliveTimeout = 10 * 60_000;
