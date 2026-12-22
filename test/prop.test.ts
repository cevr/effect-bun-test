// @effect-diagnostics unstableApiUsage:off
import { Arbitrary, Clock, Context, Effect, Fiber, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { beforeAll, expectTypeOf } from "bun:test";
import { describe, expect, it, test } from "../src/index.js";

/** Run the failing fixture; answer each test's part of bun's report. */
const report = async (replay?: string) => {
  const child = Bun.spawn(["bun", "test", "./prop.ts"], {
    cwd: `${import.meta.dir}/fixtures`,
    env: { ...process.env, ...(replay === undefined ? {} : { PROP_REPLAY: replay }) },
    stdout: "ignore",
    stderr: "pipe",
  });
  const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  // oxlint-disable-next-line no-control-regex -- bun colours its report
  const text = stderr.replace(/\u001b\[[0-9;]*m/g, "");
  // bun prints a test's errors, then its `(fail)` line.
  const errorByName = new Map<string, string>();
  let from = 0;
  for (const match of text.matchAll(/^\(fail\) (.*?)(?: \[[\d.]+m?s\])?$/gm)) {
    errorByName.set(match[1] ?? "", text.slice(from, match.index));
    from = match.index + match[0].length;
  }
  return { exitCode, of: (name: string) => errorByName.get(name) ?? `no failure of ${name}` };
};

const replayToken = (error: string) => error.match(/^\s*(?:error: )?Replay: (.*)$/m)?.[1];
const evaluated = (error: string) =>
  [...error.matchAll(/^evaluated (.*)$/gm)].map((match) => Number(match[1]));

describe("a property that holds", () => {
  let runs = 0;
  it.prop(
    "it.prop evaluates it `runs` times",
    [Schema.Int],
    ([n]) => {
      runs++;
      return Number.isInteger(n);
    },
    { arbitrary: { runs: 37 } },
  );

  let effectRuns = 0;
  it.effect.prop(
    "it.effect.prop evaluates it `runs` times",
    [Schema.Int],
    () => Effect.sync(() => void effectRuns++),
    { arbitrary: { runs: 37 } },
  );

  test("both did", () => {
    expect([runs, effectRuns]).toEqual([37, 37]);
  });
});

describe("the clock", () => {
  it.effect.prop(
    "it.effect.prop sleeps an hour of TestClock, from zero in every run",
    [Schema.Int],
    () =>
      Effect.gen(function* () {
        expect(yield* Clock.currentTimeMillis).toBe(0);
        const sleeper = yield* Effect.forkChild(Effect.sleep("1 hour"));
        yield* TestClock.adjust("1 hour");
        yield* Fiber.join(sleeper);
        expect(yield* Clock.currentTimeMillis).toBe(3_600_000);
      }),
    1000,
  );

  it.live.prop(
    "it.live.prop runs on the real clock",
    [Schema.Int],
    () =>
      Effect.gen(function* () {
        expect(yield* Clock.currentTimeMillis).toBeGreaterThan(0);
      }),
    { arbitrary: { runs: 3 } },
  );
});

class Shared extends Context.Service<Shared, { readonly id: number }>()(
  "effect-bun-test/test/prop.test/Shared",
) {}

describe("a layer", () => {
  const events: Array<string> = [];
  let built = 0;
  const layer = Layer.effect(
    Shared,
    Effect.acquireRelease(
      Effect.sync(() => {
        events.push("built");
        return { id: ++built };
      }),
      () => Effect.sync(() => void events.push("released")),
    ),
  );

  it.effect.layer(layer).prop(
    "is shared by the runs, each with its own clock",
    { n: Schema.Int },
    ({ n }) =>
      Effect.gen(function* () {
        expect((yield* Shared).id).toBe(1);
        expect(yield* Clock.currentTimeMillis).toBe(0);
        yield* TestClock.adjust("1 hour");
        events.push("ran");
        return Number.isInteger(n);
      }),
    { arbitrary: { runs: 5 } },
  );

  test("was built once, before the runs, and released after them", () => {
    expect(events).toEqual(["built", "ran", "ran", "ran", "ran", "ran", "released"]);
  });
});

describe("a scope", () => {
  let open = 0;
  let released = 0;
  it.scoped.prop(
    "it.scoped.prop closes one in every run",
    [Schema.Int],
    () =>
      Effect.gen(function* () {
        yield* Effect.acquireRelease(
          Effect.sync(() => ++open),
          () =>
            Effect.sync(() => {
              open--;
              released++;
            }),
        );
        expect(open).toBe(1);
      }),
    { arbitrary: { runs: 4 } },
  );

  test("it did", () => {
    expect([open, released]).toEqual([0, 4]);
  });
});

describe("a property that fails", () => {
  let first: Awaited<ReturnType<typeof report>>;
  beforeAll(async () => {
    first = await report();
  });

  test("it.prop reports the shrunk input of a false result and of a throw", () => {
    expect(first.exitCode).toBe(1);
    const returned = first.of("prop > returns false");
    expect(returned).toContain("Property falsified after");
    expect(returned).toContain('Shrunk input: {"n":6}');
    expect(returned).toContain("Failure: returned false");
    const thrown = first.of("prop > throws");
    expect(thrown).toContain("Shrunk input: [6]");
    expect(thrown).toContain("Failure: defect: Error: expect(received).toBeLessThan(expected)");
    expect(thrown).toContain("Received: 6");
  });

  test("it.prop refuses an Effect", () => {
    expect(first.of("prop > returns an effect")).toContain("Use it.effect.prop");
  });

  test("it.effect.prop tells a false result, a typed error, a defect and an interruption apart", () => {
    const falsified = first.of("effect.prop > succeeds with false");
    expect(falsified).toContain("Shrunk input: [6]");
    expect(falsified).toContain("Failure: returned false");
    const typed = first.of("effect.prop > typed error");
    expect(typed).toContain("Shrunk input: [6]");
    expect(typed).toContain(
      "Failure: typed error: effect-bun-test/test/fixtures/prop/TooBig: 6 is too big",
    );
    const defect = first.of("effect.prop > defect");
    expect(defect).toContain("Shrunk input: [6]");
    expect(defect).toContain("Failure: defect: Error: 6 is a defect");
    const interrupted = first.of("effect.prop > interruption");
    expect(interrupted).toMatch(/Property interrupted, not shrunk\nInput: \[\d+\]/);
    expect(interrupted).not.toContain("Shrunk input");
  });

  test("a timeout interrupts the property and runs its finalizers", () => {
    const error = first.of("effect.prop > times out");
    expect(error).toContain("released on timeout");
    expect(error).not.toContain("Property");
  });

  test("a layer that does not build fails the test, not the property", () => {
    const error = first.of("effect.prop > layer fails");
    expect(error).toContain("no layer");
    expect(error).not.toContain("Property");
  });

  test("the Replay token reruns that case alone", async () => {
    const error = first.of("prop > replays");
    const token = replayToken(error);
    expect(token).toBeDefined();
    expect(evaluated(error).length).toBeGreaterThan(10);

    const second = (await report(token)).of("prop > replays");
    expect(second).toContain("Property falsified after 1 run(s)");
    expect(second).toContain('Shrunk input: {"n":6}');
    expect(replayToken(second)).toBe(token);
    // The generated case and its recorded shrinks, ending at the counterexample.
    expect(evaluated(second).length).toBeLessThan(5);
    expect(evaluated(second).every((n) => n > 5)).toBe(true);
    expect(evaluated(second).at(-1)).toBe(6);
  });
});

describe("types", () => {
  const Person = Schema.Struct({ name: Schema.String, age: Schema.Int });
  const small = Arbitrary.map(Arbitrary.schema(Schema.Int), (n) => `#${n}` as const);
  const runs = { arbitrary: { runs: 2 } };

  it.prop(
    "a tuple of schemas and arbitraries",
    [Person, small, Schema.FiniteFromString],
    (values) => {
      expectTypeOf(values).toEqualTypeOf<
        [{ readonly name: string; readonly age: number }, `#${number}`, number]
      >();
    },
    runs,
  );

  it.prop(
    "a record of schemas and arbitraries",
    { person: Person, small },
    (values) => {
      expectTypeOf(values.person.age).toEqualTypeOf<number>();
      expectTypeOf(values.small).toEqualTypeOf<`#${number}`>();
      // @ts-expect-error -- a key the record does not have
      return values.other === undefined;
    },
    runs,
  );

  it.effect.prop(
    "the effect form, tuple",
    [Person, small],
    ([person, label]) => {
      expectTypeOf(person.name).toEqualTypeOf<string>();
      expectTypeOf(label).toEqualTypeOf<`#${number}`>();
      return Effect.void;
    },
    runs,
  );

  it.effect.prop(
    "the effect form, record",
    { small },
    (values) => {
      expectTypeOf(values.small).toEqualTypeOf<`#${number}`>();
      return Effect.void;
    },
    { ...runs, retry: 1 },
  );

  test("refuses what it cannot run", () => {
    const refused = () => {
      // @ts-expect-error -- neither a schema nor an arbitrary
      it.prop("a number", [1], () => true);
      // @ts-expect-error -- Shared is not provided
      // @effect-diagnostics-next-line missingEffectContext:off
      it.effect.prop("a service", [Schema.Int], () => Effect.asVoid(Shared));
      // @ts-expect-error -- not an option of CheckOptions
      it.prop("an option", [Schema.Int], () => true, { arbitrary: { numRuns: 1 } });
    };
    expect(refused).toBeFunction();
  });
});
