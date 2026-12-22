// @effect-diagnostics unstableApiUsage:off
/**
 * Property checking for `it.prop` and the runners' `.prop`: `effect/Arbitrary`
 * generates and shrinks, this turns its result into a test's. The types are
 * those of `@effect/vitest`.
 */
import type { Schema } from "effect";
import { Arbitrary, Cause, Effect, Formatter } from "effect";
import type { TestOptions } from "bun:test";

type Input = Schema.Schema<any> | Arbitrary.Arbitrary<any>;

/** Schema or Arbitrary inputs of a property, by position or by key. */
export type Arbitraries = Array<Input> | { [K in string]: Input };

type ArbitraryValue<A> =
  A extends Schema.Schema<infer T> ? T : A extends Arbitrary.Arbitrary<infer T> ? T : never;

/** The values a property is given for its `Arbitraries`. */
export type ArbitraryValues<Arbs extends Arbitraries> = {
  [K in keyof Arbs]: ArbitraryValue<Arbs[K]>;
};

/** A timeout in milliseconds, or bun's test options and Effect's `CheckOptions`. */
export type PropertyOptions =
  | number
  | (TestOptions & { readonly arbitrary?: Arbitrary.CheckOptions | undefined });

const toArbitrary = (
  input: Schema.Schema<any> | Arbitrary.Arbitrary<unknown>,
): Arbitrary.Arbitrary<any> => (Arbitrary.isArbitrary(input) ? input : Arbitrary.schema(input));

const combine = (arbitraries: Arbitraries): Arbitrary.Arbitrary<any> =>
  Arbitrary.all(
    Array.isArray(arbitraries)
      ? arbitraries.map(toArbitrary)
      : Object.fromEntries(
          Object.entries(arbitraries).map(([key, input]) => [key, toArbitrary(input)]),
        ),
  );

/** What failed a property; `formatCheckFailure` prints it by its `toString`. */
class Failure {
  constructor(readonly cause: Cause.Cause<unknown>) {}
  toString(): string {
    const kinds = [
      ...(Cause.hasFails(this.cause) ? ["typed error"] : []),
      ...(Cause.hasDies(this.cause) ? ["defect"] : []),
    ];
    return `${kinds.join(" and ")}: ${Cause.pretty(this.cause)}`;
  }
}

/**
 * Check `property`, and die with the shrunk counterexample and its replay
 * token when it does not hold. A `false` result, a typed error and a defect
 * (a failed `expect`) falsify it. An interruption does not: it ends the check
 * with the input at hand, unshrunk.
 */
export const check = <const Arbs extends Arbitraries, A, E>(
  arbitraries: Arbs,
  property: (values: ArbitraryValues<Arbs>) => Effect.Effect<A, E>,
  options: PropertyOptions | undefined,
): Effect.Effect<void> =>
  Effect.suspend(() =>
    Arbitrary.checkEffect(
      combine(arbitraries),
      (values) =>
        Effect.suspend(() => property(values)).pipe(
          Effect.map((result) => (result as unknown) !== false),
          Effect.catchCause((cause) =>
            Cause.hasInterrupts(cause)
              ? Effect.die(
                  new Error(
                    `Property interrupted, not shrunk\nInput: ${Formatter.format(values, { space: 2 })}\n${Cause.pretty(cause)}`,
                  ),
                )
              : Effect.fail(new Failure(cause)),
          ),
        ),
      typeof options === "number" ? undefined : options?.arbitrary,
    ),
  ).pipe(
    Effect.flatMap((result) => {
      const failure = Arbitrary.formatCheckFailure(result);
      return failure === undefined ? Effect.void : Effect.die(new Error(failure));
    }),
  );
