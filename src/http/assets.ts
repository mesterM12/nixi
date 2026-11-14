import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, isAbsolute, join, relative } from "node:path";
import { Context, Effect, Layer, Option } from "effect";
import { badRequest, securityHeaders } from "./errors";
import type { RouteInput } from "./router";
import type { BadRequest } from "./errors";

const contentTypes: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
  ".txt": "text/plain",
};

type Asset = { data: Uint8Array; etag: string; csp: string };

/**
 * The exported Next.js web panel. Files are read once and cached with a
 * content ETag; HTML gets a CSP that allows exactly its inline hydration
 * scripts by hash. Paths that escape `webDir` are never served.
 */
export class StaticAssets extends Context.Service<
  StaticAssets,
  {
    /** `None` when no file exists at the request path. */
    readonly serve: (
      input: RouteInput,
    ) => Effect.Effect<Option.Option<Response>, BadRequest>;
  }
>()("nixi/http/StaticAssets") {
  static readonly layer = (webDir: string): Layer.Layer<StaticAssets> =>
    Layer.sync(StaticAssets, () => {
      const cache = new Map<string, Asset>();
      const load = (candidate: string, isHtml: boolean): Asset => {
        const cached = cache.get(candidate);
        if (cached) return cached;
        const data = new Uint8Array(readFileSync(candidate));
        const hashes = isHtml
          ? [
              ...new TextDecoder()
                .decode(data)
                .matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi),
            ].map(
              (match) =>
                `'sha256-${createHash("sha256").update(match[1]).digest("base64")}'`,
            )
          : [];
        const csp = securityHeaders["Content-Security-Policy"]
          .replace("script-src 'self'", `script-src 'self' ${hashes.join(" ")}`)
          .replace("style-src 'self'", "style-src 'self' 'unsafe-inline'");
        const asset = {
          data,
          etag: `"${createHash("sha256").update(data).digest("base64url")}"`,
          csp,
        };
        cache.set(candidate, asset);
        return asset;
      };
      const serve = ({ request, method, path }: RouteInput) =>
        Effect.try({
          try: (): Option.Option<Response> => {
            const decoded = decodeURIComponent(path);
            const candidate = join(
              webDir,
              decoded === "/" ? "index.html" : decoded,
            );
            const rel = relative(webDir, candidate);
            if (
              rel.startsWith("..") ||
              isAbsolute(rel) ||
              !existsSync(candidate) ||
              !statSync(candidate).isFile()
            )
              return Option.none();
            const isHtml = extname(candidate) === ".html";
            const asset = load(candidate, isHtml);
            const headers = {
              ...securityHeaders,
              "Content-Security-Policy": asset.csp,
              "Content-Type":
                contentTypes[extname(candidate)] || "application/octet-stream",
              "Cache-Control": decoded.startsWith("/_next/static/")
                ? "public, max-age=31536000, immutable"
                : isHtml
                  ? "no-cache"
                  : "public, max-age=3600",
              ETag: asset.etag,
            };
            if (request.headers.get("if-none-match") === asset.etag)
              return Option.some(new Response(null, { status: 304, headers }));
            return Option.some(
              new Response(
                method === "HEAD" ? null : new Uint8Array(asset.data),
                { headers },
              ),
            );
          },
          catch: badRequest,
        });
      return StaticAssets.of({ serve });
    });
}
