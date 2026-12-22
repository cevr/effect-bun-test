// @effect-diagnostics unstableApiUsage:off
// Property tests that fail, each in its own way, and one that times out.
// prop.test.ts reads the report. With PROP_REPLAY set, "replays" reruns that
// token's case; every input it evaluates goes to stderr.
import { Data, Effect, Layer, Schema } from "effect";
import { describe, expect, it } from "../../src/index.js";

class TooBig extends Data.TaggedError("effect-bun-test/test/fixtures/prop/TooBig")<{
  readonly message: string;
}> {}

const seeded = { arbitrary: { seed: 1 } };
const replay = process.env["PROP_REPLAY"];

describe("prop", () => {
  it.prop("returns false", { n: Schema.Int }, ({ n }) => n <= 5, seeded);

  it.prop("throws", [Schema.Int], ([n]) => expect(n).toBeLessThan(6), seeded);

  // @ts-expect-error -- an Effect is not a result it.prop takes
  it.prop("returns an effect", [Schema.Int], () => Effect.void, seeded);

  it.prop(
    "replays",
    { n: Schema.Int },
    ({ n }) => {
      console.error(`evaluated ${n}`);
      return n <= 5;
    },
    { arbitrary: replay === undefined ? { seed: 1 } : { replay } },
  );
});

describe("effect.prop", () => {
  it.effect.prop("succeeds with false", [Schema.Int], ([n]) => Effect.succeed(n <= 5), seeded);

  it.effect.prop(
    "typed error",
    [Schema.Int],
    ([n]) => (n > 5 ? Effect.fail(new TooBig({ message: `${n} is too big` })) : Effect.void),
    seeded,
  );

  it.effect.prop(
    "defect",
    [Schema.Int],
    ([n]) => (n > 5 ? Effect.die(new Error(`${n} is a defect`)) : Effect.void),
    seeded,
  );

  it.effect.prop(
    "interruption",
    [Schema.Int],
    ([n]) => (n > 5 ? Effect.interrupt : Effect.void),
    seeded,
  );

  it.scoped.prop(
    "times out",
    [Schema.Int],
    () =>
      Effect.acquireRelease(Effect.void, () =>
        Effect.sync(() => console.error("released on timeout")),
      ).pipe(Effect.andThen(Effect.never)),
    { timeout: 50 },
  );

  it.effect
    .layer(Layer.effectDiscard(Effect.fail(new TooBig({ message: "no layer" }))))
    .prop("layer fails", [Schema.Int], () => Effect.void);
});
