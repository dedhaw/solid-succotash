import { createReadStream, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { Plugin } from "vite";

/** URL prefix the Diagrams feature points Excalidraw at (`EXCALIDRAW_ASSET_PATH`). */
const PREFIX = "/excalidraw-assets/fonts/";

function fontFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return fontFiles(path);
    return name.endsWith(".woff2") ? [path] : [];
  });
}

/**
 * Serves Excalidraw's fonts from this app. Left alone, Excalidraw downloads
 * them from a public CDN, which fails offline and tells a third party that
 * the app is open.
 */
export function excalidrawAssets(): Plugin {
  const entry = createRequire(import.meta.url).resolve("@excalidraw/excalidraw");
  const fonts = join(dirname(entry), "fonts");

  return {
    name: "workspace:excalidraw-assets",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const path = decodeURIComponent((request.url ?? "").split("?")[0] ?? "");
        if (!path.startsWith(PREFIX) || !path.endsWith(".woff2")) return next();
        const file = resolve(fonts, path.slice(PREFIX.length));
        if (!file.startsWith(fonts + sep) || !statSync(file, { throwIfNoEntry: false })?.isFile()) {
          return next();
        }
        response.setHeader("Content-Type", "font/woff2");
        response.setHeader("Cache-Control", "max-age=31536000, immutable");
        createReadStream(file).pipe(response);
      });
    },
    generateBundle() {
      for (const file of fontFiles(fonts)) {
        this.emitFile({
          type: "asset",
          fileName: `${PREFIX.slice(1)}${relative(fonts, file).split(sep).join("/")}`,
          source: readFileSync(file),
        });
      }
    },
  };
}
