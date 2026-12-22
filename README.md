# effect-bun-test

Effect testing utilities for Bun.

## Install

```bash
bun add -d effect-bun-test
```

## Usage

```ts
import { Effect, TestClock } from "effect";
import { describe, it, expect, yieldFibers } from "effect-bun-test";

describe("my feature", () => {
  // Run with TestContext (includes TestClock)
  it.effect("handles time-based logic", () =>
    Effect.gen(function* () {
      yield* TestClock.adjust("1 second");
      expect(true).toBe(true);
    }),
  );

  // Run scoped effect with TestContext
  it.scoped("cleans up resources", () =>
    Effect.gen(function* () {
      const resource = yield* Effect.acquireRelease(Effect.succeed("handle"), () =>
        Effect.log("released"),
      );
      // resource auto-released after test
    }),
  );

  // Run with real clock (no TestContext)
  it.live("uses actual delays", () =>
    Effect.gen(function* () {
      yield* Effect.sleep("10 millis");
    }),
  );

  // Yield to forked fibers
  it.effect("waits for async work", () =>
    Effect.gen(function* () {
      let done = false;
      yield* Effect.fork(
        Effect.sync(() => {
          done = true;
        }),
      );
      yield* yieldFibers;
      expect(done).toBe(true);
    }),
  );
});
```

## API

### Test Runners

| Method          | TestContext | Scope | Use Case                      |
| --------------- | ----------- | ----- | ----------------------------- |
| `it.effect`     | ✓           |       | Time-controlled tests         |
| `it.scoped`     | ✓           | ✓     | Tests with resource cleanup   |
| `it.live`       |             |       | Real clock tests              |
| `it.scopedLive` |             | ✓     | Real clock + resource cleanup |

Each runner takes an optional `timeout` (milliseconds) after the test, has a
`.layer(layer)` form that provides `layer` to every test it registers, and a
`.serial` form (`it.live.serial(...)`) that registers the test with
`test.serial`, so it runs alone even in a concurrent file.

### Property tests

`it.prop` checks a synchronous property over generated inputs, and
`it.effect.prop` an effectful one, with the signatures of `@effect/vitest`.
The inputs are a tuple or a record of Schemas and `effect/Arbitrary` values:

```ts
import { Arbitrary, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect, it } from "effect-bun-test";

it.prop("reversing twice is the identity", [Schema.Array(Schema.Int)], ([values]) => {
  expect(values.toReversed().toReversed()).toEqual(values);
});

const even = Arbitrary.map(Arbitrary.schema(Schema.Int), (n) => n * 2);

it.effect.prop(
  "sleeps on the TestClock",
  { n: even, name: Schema.String },
  ({ n }) =>
    Effect.gen(function* () {
      yield* TestClock.adjust("1 hour");
      return n % 2 === 0;
    }),
  { timeout: 10_000, arbitrary: { runs: 500 } },
);
```

Returning `false`, throwing (a failed `expect`), a typed error and a defect all
falsify the property. The failure prints the smallest input found, what
failed, and a token that reruns that case:

```
error: Property falsified after 33 run(s) and 2 shrink(s)
Shrunk input: {"n":6}
Failure: returned false
Replay: [0,"1",32,3,[2,0],"ReturnedFalse"]
```

To rerun it, pass the token as it is printed, in a string:
`{ arbitrary: { replay: '[0,"1",32,3,[2,0],"ReturnedFalse"]' } }`. A token holds
for the same property and the same `effect` version. A property that interrupts
itself fails the test with the input at hand, not shrunk and with no token.

- The last argument is a timeout in milliseconds, or bun's test options
  (`timeout`, `retry`, `repeats`) with Effect's `CheckOptions` under
  `arbitrary`: `runs`, `seed`, `size`, `maxShrinks`, `concurrency`, `replay`.
  The timeout covers the whole test: every run, and the shrinking.
- Every runner has `.prop`, and so do its `.serial` and `.layer(layer)` forms;
  `it.prop.serial` is the serial form of `it.prop`.
- Each run has a `TestClock` (and a scope) of its own, starting at zero. As in
  any `it.effect` test, a sleep ends when the test adjusts the clock.
- `it.effect.layer(layer).prop` builds `layer` once for the test, and all its
  runs share it: state a run leaves in a service is there for the next one.
- Property tests need Effect 4; `effect-bun-test/v3` has none.
  `effect/Arbitrary` is marked unstable, so a minor release of Effect can change it.

### Timeouts

Every runner runs the test's effect on a fiber of its own and interrupts it
when the test times out, so the test closes its scope (its servers, browsers,
child processes) instead of running on beside the tests after it. Deadlines
are in real time: the `TestClock` an `it.effect` test runs on never moves
them. How the fiber is interrupted depends on how bun runs the test:

| The test                                                                                                                                                                                        | Interrupted                                                                                                                            | Its finalizers                                                                                                              |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Runs alone: a plain file, `test.serial`, a runner's `.serial` form                                                                                                                              | When bun ends it, by the test's `onTestFinished` hook; the deadline is bun's, however it was set                                       | Run before the next test starts, for up to the test's own timeout (bun's default when it has none); past that, bun moves on |
| Concurrent (`concurrentTestGlob`, `describe.concurrent`, `--concurrent`), with a deadline the runner holds: its `timeout`, or `setDefaultTimeout` below                                         | At that deadline, by the runner's own timer, counted from when bun enters the test (bun refuses `onTestFinished` in a concurrent test) | Run beside the tests still running; bun does not wait for them                                                              |
| Concurrent, under any deadline the runner does not hold: bun's 5 s default, `bun:test`'s own `setDefaultTimeout`, `--timeout` alone; or a timeout past 2³¹−1 ms, which `setTimeout` cannot hold | Not interrupted by its timeout: a test cannot read bun's deadline, so the fiber runs on, as before 0.5.0                               | Run when the fiber ends on its own                                                                                          |

A timeout under 1 ms (or `NaN`) is no deadline, to bun and to the runner
alike. Once a test has ended its promise never settles: bun has reported the
timeout, and a late failure of the interrupted fiber is not reported again.
Requires bun 1.3.2 or later.

So in a concurrent file, set the default timeout with this package's
`setDefaultTimeout`, in a preload, and pass bun `--timeout` of the same
milliseconds:

```ts
// preload.ts, named in bunfig.toml's [test] preload
import { setDefaultTimeout } from "effect-bun-test";

setDefaultTimeout(20_000);
```

```sh
bun test --timeout 20000
```

The call sets two things, which last differently:

- **The runners' deadline** lasts for the rest of the process. The runners
  hand bun that same number for each test they register, so for a runner
  test bun's deadline and the runner's are one.
- **Bun's default** (`setDefaultTimeout` from `bun:test`) lasts for the
  current file only. Where bun runs several files in one process (its
  default, or `--no-isolate`), it resets its default after each file, so
  plain `test(...)` calls and hooks in the later files fall back to
  `--timeout`, else 5 s. A `--timeout` of the same milliseconds keeps them
  on it.

For the same reason a call at the top of a file outlives that file for the
runners: in a shared process, every runner test in the files after it gets
its deadline too. The preload is the place for it.

### Utilities

- `setDefaultTimeout(ms)` - The default timeout of the tests registered after it: the deadline the runners hold, for the process, and bun's, for the current file (pair it with `--timeout <ms>`)
- `yieldFibers` - Yield to allow forked fibers to process (use after `fork` or `send`)
- `describe`, `test`, `expect` - Re-exported from `bun:test`

## License

MIT
