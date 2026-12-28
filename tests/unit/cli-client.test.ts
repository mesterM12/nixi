import { Effect } from "effect";
import { afterEach, expect, test, vi } from "vitest";
import { status } from "../../src/cli/client";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test.each([
  [undefined, "43210"],
  ["43211", "43211"],
])("CLI honors GRABBY_PORT with NIXI_PORT=%s", async (current, expected) => {
  vi.stubEnv("GRABBY_PORT", "43210");
  vi.stubEnv("NIXI_PORT", current);
  // Never contact a real default-port service, even if fallback regresses.
  const request = vi.fn(async () =>
    Response.json({ system: { ready: true, active: 0, queued: 0, progress: 0 } }),
  );
  vi.stubGlobal("fetch", request);
  await Effect.runPromise(status());
  const origin = `http://127.0.0.1:${expected}`;
  expect(request).toHaveBeenCalledWith(
    `${origin}/api/library?limit=1`,
    expect.objectContaining({
      headers: expect.objectContaining({ Origin: origin }),
    }),
  );
});
