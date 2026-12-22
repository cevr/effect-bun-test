---
"effect-bun-test": minor
---

Property tests: `it.prop` checks a synchronous property, and `it.effect.prop` an effectful one on the TestClock, with the signatures of `@effect/vitest` 4.2.0. Inputs are a tuple or a record of Schemas and `effect/Arbitrary` values; the last argument is a timeout, or bun's test options with Effect's `CheckOptions` under `arbitrary`. A failure prints the shrunk input, whether a `false` result, a typed error or a defect falsified the property, and a `Replay` token that reruns that case. A property that interrupts itself fails with its input, unshrunk.

Every runner has `.prop` (`it.scoped.prop`, `it.live.prop`, `it.scopedLive.prop`), as do their `.serial` and `.layer(layer)` forms; `it.effect.layer(layer).prop` builds the layer once and shares it between the runs, each with a TestClock of its own. The callback gets no test context, since bun has none.

Effect 4 entry only; the peer range is unchanged. Tested against Effect 4.2.0.
