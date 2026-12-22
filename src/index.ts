// @effect-diagnostics strictEffectProvide:off
/**
 * Effect testing utilities for Bun.
 *
 * @example
 * ```ts
 * import { describe, it, expect } from "effect-bun-test";
 *
 * describe("my test", () => {
 *   it.effect("runs with TestContext", () =>
 *     Effect.gen(function* () {
 *       yield* TestClock.adjust("1 second");
 *       expect(true).toBe(true);
 *     })
 *   );
 *
 *   it.scoped("runs scoped effect", () =>
 *     Effect.gen(function* () {
 *       const resource = yield* Effect.acquireRelease(...);
 *       // auto-released after test
 *     })
 *   );
 *
 *   it.live("runs with real clock", () =>
 *     Effect.gen(function* () {
 *       yield* Effect.sleep("10 millis");
 *     })
 *   );
 *
 *   // Layer variants — pre-provide a layer to all tests
 *   const test = it.live.layer(MyService.Test());
 *   test("creates something", () =>
 *     Effect.gen(function* () {
 *       const svc = yield* MyService;
 *       // layer is automatically provided
 *     })
 *   );
 * });
 * ```
 *
 * @module
 */
import type { Context, Scope } from "effect";
import { Effect, Fiber, Layer } from "effect";
import type { TestClock } from "effect/testing";
import { TestClock as TestClockImpl } from "effect/testing";
import {
  describe as bunDescribe,
  expect,
  onTestFinished,
  setDefaultTimeout as bunSetDefaultTimeout,
  test as bunTest,
  type TestOptions,
} from "bun:test";
import { type Arbitraries, type ArbitraryValues, check, type PropertyOptions } from "./property.js";

export type { Arbitraries, PropertyOptions } from "./property.js";

type TestEnv = TestClock.TestClock;

/** The deadline the runners hold for a test with no `timeout` of its own. */
let defaultTimeout: number | undefined;

/**
 * Set the default timeout, in milliseconds, of the tests registered after it.
 * It sets two things that last differently:
 *
 * - the deadline the runners hold, at which they interrupt a concurrent test,
 *   for the rest of the process;
 * - bun's own default (`setDefaultTimeout` from `bun:test`), which bun keeps
 *   for the current file only, then resets.
 *
 * So call it in a preload, and pass bun `--timeout` of the same milliseconds,
 * so that plain tests and hooks in the later files of a process keep it too.
 * A call at the top of a file outlives that file for the runners wherever
 * bun runs several files in one process.
 */
export const setDefaultTimeout = (milliseconds: number): void => {
  defaultTimeout = milliseconds;
  bunSetDefaultTimeout(milliseconds);
};

// Real time: a test's fake timers never move the runner's deadline.
const { setTimeout: startTimer, clearTimeout: stopTimer } = globalThis;

/** The longest delay `setTimeout` holds; it fires a longer one at once. */
const LONGEST_TIMER = 2_147_483_647;

const U32_MAX = 4_294_967_295;

/**
 * The milliseconds the runner's timer waits for a test bun gives `timeout`,
 * or none. Bun casts a timeout to a u32, saturating: NaN and anything under
 * 1 become 0, which is no deadline, and anything past `U32_MAX` becomes it.
 * Past `LONGEST_TIMER` the runner starts no timer, and the test runs on as
 * it did before 0.5.0.
 */
const timerMilliseconds = (timeout: number | undefined): number | undefined => {
  if (timeout === undefined || Number.isNaN(timeout)) return undefined;
  const milliseconds = Math.min(Math.max(Math.trunc(timeout), 0), U32_MAX);
  return milliseconds > 0 && milliseconds <= LONGEST_TIMER ? milliseconds : undefined;
};

const never = new Promise<void>(() => {});

/**
 * Run a test's effect on a fiber of its own, and interrupt it when bun ends
 * the test, its timeout included, so the test closes its scope (its servers,
 * browsers, child processes) instead of running on beside later tests.
 *
 * - A test bun runs alone: the test's `onTestFinished` hook interrupts the
 *   fiber, and bun waits for its finalizers before the next test starts, for
 *   up to the test's own `deadline` (bun's default when it has none).
 * - A concurrent test, where bun refuses the hook (it cannot tell which test
 *   is running): the runner races the fiber against `deadline` in real time,
 *   the test's own timeout, which it handed bun, and interrupts it there. Its
 *   clock starts when bun enters the test, as bun's does: before the effect
 *   is made and before its synchronous start runs. Bun does not wait for
 *   those finalizers; they run beside the tests still running. With no
 *   deadline the runner can time (bun's `--timeout` alone, or a timeout
 *   `setTimeout` cannot hold), the fiber runs on, as it did before 0.5.0.
 *
 * Once the test has ended, its promise never settles: bun reports the
 * timeout, and whatever the interrupted fiber does after is not a result.
 */
const run = <E>(
  effect: () => Effect.Effect<void, E>,
  deadline: number | undefined,
): Promise<void> => {
  let ended = false;
  let fiber: Fiber.Fiber<void, E> | undefined;
  const end = () => {
    ended = true;
    return fiber === undefined ? undefined : Effect.runPromise(Fiber.interrupt(fiber));
  };
  let hooked = true;
  try {
    onTestFinished(() => end(), deadline);
  } catch {
    hooked = false;
  }
  const milliseconds = hooked ? undefined : timerMilliseconds(deadline);
  const timer = milliseconds === undefined ? undefined : startTimer(end, milliseconds);
  try {
    fiber = Effect.runFork(effect());
  } finally {
    if (fiber === undefined) stopTimer(timer);
  }
  return Effect.runPromise(Fiber.join(fiber)).then(
    () => {
      stopTimer(timer);
      return ended ? never : undefined;
    },
    (error: unknown) => {
      stopTimer(timer);
      if (ended) return never;
      throw error;
    },
  );
};

/**
 * Register a test that runs `effect` (`test` or `test.serial`), its deadline
 * its own `timeout`, else `setDefaultTimeout`'s, which bun is handed too.
 */
const register =
  (test: typeof bunTest) =>
  <E>(
    name: string,
    effect: () => Effect.Effect<void, E>,
    options: number | TestOptions | undefined,
  ): void => {
    const own = typeof options === "number" ? { timeout: options } : options;
    const deadline = own?.timeout ?? defaultTimeout;
    const body = () => run(effect, deadline);
    if (own?.retry === undefined && own?.repeats === undefined) test(name, body, deadline);
    else test(name, body, { ...own, timeout: deadline });
  };

const asTest = register(bunTest);
const asSerial = register(bunTest.serial);

/** Give an effect what its runner provides. */
type Prepare<R> = <A, E>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E>;

/**
 * Register an effectful property test: `self` runs once for each generated
 * input, and again for each shrunk one. Returning `false`, a typed error or a
 * defect (a failed `expect`) falsifies it.
 */
type PropertyTest<R> = <const Arbs extends Arbitraries, A, E>(
  name: string,
  arbitraries: Arbs,
  self: (values: ArbitraryValues<Arbs>) => Effect.Effect<A, E, R>,
  options?: PropertyOptions,
) => void;

/**
 * A property test over `prepare`, which is made once for the test (a layer is
 * built there) and then prepares every run.
 */
const property =
  (as: typeof asTest) =>
  <R, EL>(prepare: Effect.Effect<Prepare<R>, EL, Scope.Scope>): PropertyTest<R> =>
  (name, arbitraries, self, options) =>
    as(
      name,
      () =>
        prepare.pipe(
          Effect.flatMap((each) => check(arbitraries, (values) => each(self(values)), options)),
          Effect.scoped,
        ),
      options,
    );

/** A runner, and its `.serial` form, over `prepare`. */
const runner = <R>(prepare: Prepare<R>) => {
  const on = (as: typeof asTest) =>
    Object.assign(
      <E>(name: string, fn: () => Effect.Effect<void, E, R>, timeout?: number) =>
        as(name, () => prepare(fn()), timeout),
      { prop: property(as)(Effect.succeed(prepare)) },
    );
  return { test: on(asTest), serial: on(asSerial) };
};

const syncProperty =
  (as: typeof asTest) =>
  <const Arbs extends Arbitraries>(
    name: string,
    arbitraries: Arbs,
    self: (values: ArbitraryValues<Arbs>) => boolean | void,
    options?: PropertyOptions,
  ): void =>
    as(
      name,
      () =>
        check(
          arbitraries,
          (values) => {
            const result: unknown = self(values);
            if (result !== undefined && typeof result !== "boolean") {
              throw new TypeError(
                "it.prop callbacks must return boolean or void. Use it.effect.prop for Effect callbacks.",
              );
            }
            return Effect.succeed(result);
          },
          options,
        ),
      options,
    );

/**
 * Yield to allow forked fibers to process.
 * Use after `send()` or when waiting for async effects.
 * Multiple yields handle delay timer registration.
 */
export const yieldFibers = Effect.yieldNow.pipe(Effect.repeat({ times: 9 }));

/** Test function returned by `.layer()` */
interface LayeredTest<R> {
  <E>(name: string, fn: () => Effect.Effect<void, E, R>, timeout?: number): void;
  /** A property test whose runs share one build of the layer. */
  readonly prop: PropertyTest<R>;
}

/** The runner `.layer(layer)` returns: `test`, and its `.prop` over one build of `layer`. */
const layered = <R, ROut, EL>(
  layer: Layer.Layer<ROut, EL>,
  test: <E>(name: string, fn: () => Effect.Effect<void, E, R>, timeout?: number) => void,
  prepare: (context: Context.Context<ROut>) => Prepare<R>,
): LayeredTest<R> =>
  Object.assign(test, { prop: property(asTest)(Effect.map(Layer.build(layer), prepare)) });

const effect = runner(<A, E>(self: Effect.Effect<A, E, TestEnv>) =>
  self.pipe(Effect.scoped, Effect.provide(TestClockImpl.layer())),
);
const scoped = runner(<A, E>(self: Effect.Effect<A, E, TestEnv | Scope.Scope>) =>
  self.pipe(Effect.scoped, Effect.provide(TestClockImpl.layer())),
);
const live = runner(<A, E>(self: Effect.Effect<A, E>) => self);
const scopedLive = runner(<A, E>(self: Effect.Effect<A, E, Scope.Scope>) =>
  self.pipe(Effect.scoped),
);

/**
 * Effect-aware test helpers.
 *
 * Each variant has a `.layer(layer)` method that returns a test function
 * with the layer pre-provided — eliminating per-test `.pipe(Effect.provide(layer))`,
 * a `.serial` form that runs the test alone, as `test.serial` does, and a
 * `.prop` form that checks a property over generated inputs, as do its
 * `.layer(layer)` and `.serial` forms.
 *
 * - `it.effect` - Run with TestClock
 * - `it.scoped` - Run scoped effect with TestClock
 * - `it.live` - Run with real clock (no TestClock)
 * - `it.scopedLive` - Run scoped effect with real clock
 */
export const it = {
  /**
   * Check a synchronous property over generated inputs, given as a tuple or a
   * record of Schemas and Arbitraries. Returning `false` or throwing falsifies
   * it; the failure prints the shrunk input and a `Replay` token.
   */
  prop: Object.assign(syncProperty(asTest), { serial: syncProperty(asSerial) }),

  /**
   * Run effect with TestClock.
   * Use for tests that need time control.
   */
  effect: Object.assign(effect.test, {
    serial: effect.serial,
    layer: <ROut, EL>(layer: Layer.Layer<ROut, EL>): LayeredTest<ROut | TestEnv> =>
      layered(
        layer,
        (name, fn, timeout) =>
          asTest(
            name,
            () =>
              fn().pipe(Effect.scoped, Effect.provide(Layer.merge(TestClockImpl.layer(), layer))),
            timeout,
          ),
        (context) => (self) =>
          self.pipe(Effect.provide(context), Effect.scoped, Effect.provide(TestClockImpl.layer())),
      ),
  }),

  /**
   * Run scoped effect with TestClock.
   * Use for tests with resources that need cleanup.
   */
  scoped: Object.assign(scoped.test, {
    serial: scoped.serial,
    layer: <ROut, EL>(layer: Layer.Layer<ROut, EL>): LayeredTest<ROut | TestEnv | Scope.Scope> =>
      layered(
        layer,
        (name, fn, timeout) =>
          asTest(
            name,
            () =>
              fn().pipe(Effect.scoped, Effect.provide(Layer.merge(TestClockImpl.layer(), layer))),
            timeout,
          ),
        (context) => (self) =>
          self.pipe(Effect.provide(context), Effect.scoped, Effect.provide(TestClockImpl.layer())),
      ),
  }),

  /**
   * Run effect with real clock (no TestClock).
   * Use for tests that need actual time delays.
   */
  live: Object.assign(live.test, {
    serial: live.serial,
    layer: <ROut, EL>(layer: Layer.Layer<ROut, EL>): LayeredTest<ROut> =>
      layered(
        layer,
        (name, fn, timeout) => asTest(name, () => fn().pipe(Effect.provide(layer)), timeout),
        (context) => (self) => self.pipe(Effect.provide(context)),
      ),
  }),

  /**
   * Run scoped effect with real clock.
   * Use for tests with resources that need real time.
   */
  scopedLive: Object.assign(scopedLive.test, {
    serial: scopedLive.serial,
    layer: <ROut, EL>(layer: Layer.Layer<ROut, EL>): LayeredTest<ROut | Scope.Scope> =>
      layered(
        layer,
        (name, fn, timeout) =>
          asTest(name, () => fn().pipe(Effect.scoped, Effect.provide(layer)), timeout),
        (context) => (self) => self.pipe(Effect.provide(context), Effect.scoped),
      ),
  }),
};

/** Re-export bun:test primitives */
export const test = bunTest;
export const describe = bunDescribe;
export { expect };
