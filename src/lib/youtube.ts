import type { Options } from "../types";

const hosts = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be",
  "www.youtu.be",
  "youtube-nocookie.com",
  "www.youtube-nocookie.com",
]);

function isYouTubeLink(value: string) {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "https:" || url.protocol === "http:") &&
      hosts.has(url.hostname)
    );
  } catch {
    return false;
  }
}

// Resolve before deduplication so mixed batches use each link's actual browser.
export function optionsForUrl(url: string, options: Options): Options {
  if (options.cookiesBrowser !== "zen-youtube") return options;
  return { ...options, cookiesBrowser: isYouTubeLink(url) ? "zen" : "none" };
}

export function canRetryWithZen(job: {
  status: string;
  url: string;
  options: { cookiesBrowser: string };
}) {
  return (
    job.status === "failed" &&
    job.options.cookiesBrowser === "none" &&
    isYouTubeLink(job.url)
  );
}
