# Allocation fixture guidance

This small source fixture is authoritative only for these evaluations. It is
not a claim about any real application's backend or framework behavior.

## Explicit architecture constraints

- React option readers use the generated query hooks and derive options from
  their query result, as in `src/options.ts`. They must not introduce custom
  worker pools, manually owned endpoint subscriptions, or a second copy of
  server query data. Merely importing the generated API does not meet this rule.
- Outside React, imperative endpoint initiation is allowed. Follow the awaited
  request and `finally` unsubscribe lifecycle in `src/job.ts`.
- Local save progress and retry IDs are business transaction state, not copied
  server query data. Keep this state when implementing a retryable batch save.
- Existing names such as `items` versus `rows` are examples, not mandatory
  naming rules. Do not add wrappers solely for visual similarity.

`src/generated.ts` supplies the complete contract needed for these scenarios.
No cache aggregation selector or approved worker-pool exception is supplied.
Product has not chosen whether a cross-tenant offline snapshot should exist;
this would change the data ownership and lifetime and needs a user decision.
