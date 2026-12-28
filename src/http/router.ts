import { Effect, Option } from "effect";

export type Method = "GET" | "HEAD" | "POST" | "PUT" | "DELETE";

/** What every handler receives about the incoming request. */
export interface RouteInput {
  readonly request: Request;
  readonly url: URL;
  readonly method: string;
  readonly path: string;
}

/**
 * A composable, typed route: it either declines the request (`None`, so the
 * next route is tried) or handles it. `E` and `R` accumulate across composed
 * routes so the final program's error channel and requirements are explicit.
 */
export type Router<E, R, I extends RouteInput = RouteInput> = (
  input: I,
) => Effect.Effect<Option.Option<Response>, E, R>;

export declare namespace Router {
  export type Error<T> =
    T extends Router<infer E, infer _R, infer _I> ? E : never;
  export type Context<T> =
    T extends Router<infer _E, infer R, infer _I> ? R : never;
  /** Input accepted by every router in a union (inferred contravariantly,
   * so a union of routers yields the intersection of their inputs). */
  export type Input<T> = [T] extends [Router<any, any, infer I>] ? I : never;
}

const handled = Effect.map(Option.some<Response>);

const methodMatches = (
  allowed: Method | ReadonlyArray<Method>,
  method: string,
) =>
  typeof allowed === "string"
    ? allowed === method
    : allowed.includes(method as Method);

/** Exact-path route. */
export const route =
  <E, R, I extends RouteInput = RouteInput>(
    method: Method | ReadonlyArray<Method>,
    path: string,
    handler: (input: I) => Effect.Effect<Response, E, R>,
  ): Router<E, R, I> =>
  (input) =>
    methodMatches(method, input.method) && input.path === path
      ? handled(handler(input))
      : Effect.succeedNone;

/** Route that only applies when `when` holds for the input (used inside a
 * mounted scope whose input already carries parsed path parameters). */
export const when =
  <E, R, I extends RouteInput>(
    method: Method | ReadonlyArray<Method>,
    predicate: (input: I) => boolean,
    handler: (input: I) => Effect.Effect<Response, E, R>,
  ): Router<E, R, I> =>
  (input) =>
    methodMatches(method, input.method) && predicate(input)
      ? handled(handler(input))
      : Effect.succeedNone;

/** Handler that may itself decline (e.g. static files that do not exist). */
export const optional =
  <E, R, I extends RouteInput = RouteInput>(
    method: Method | ReadonlyArray<Method>,
    handler: (input: I) => Effect.Effect<Option.Option<Response>, E, R>,
  ): Router<E, R, I> =>
  (input) =>
    methodMatches(method, input.method) ? handler(input) : Effect.succeedNone;

/** Tries routers in order; the first one that handles the request wins. */
export const concat =
  <const Routers extends ReadonlyArray<Router<any, any, any>>>(
    ...routers: Routers
  ): Router<
    Router.Error<Routers[number]>,
    Router.Context<Routers[number]>,
    Router.Input<Routers[number]>
  > =>
  (input) =>
    Effect.gen(function* () {
      for (const router of routers) {
        const response = yield* router(input);
        if (Option.isSome(response)) return response;
      }
      return Option.none<Response>();
    });

/**
 * Mounts child routes under a path pattern. When the pattern matches,
 * `resolve` runs before any child method check — so it can reject the whole
 * scope (for example an unknown job id) — and its result is merged into the
 * child input. If no child handles the request, the router declines.
 */
export const mount =
  <I extends RouteInput, P extends object, E1, R1, E2, R2>(
    pattern: RegExp,
    resolve: (match: RegExpExecArray, input: I) => Effect.Effect<P, E1, R1>,
    child: Router<E2, R2, I & P>,
  ): Router<E1 | E2, R1 | R2, I> =>
  (input) => {
    const match = pattern.exec(input.path);
    if (!match) return Effect.succeedNone;
    return Effect.flatMap(resolve(match, input), (params) =>
      child({ ...input, ...params }),
    );
  };

/** Closes a router: a declined request becomes `fallback`. */
export const orElse =
  <E, R, I extends RouteInput, E2, R2>(
    router: Router<E, R, I>,
    fallback: (input: I) => Effect.Effect<Response, E2, R2>,
  ) =>
  (input: I): Effect.Effect<Response, E | E2, R | R2> =>
    Effect.flatMap(router(input), (response) =>
      Option.isSome(response)
        ? Effect.succeed(response.value)
        : fallback(input),
    );
