# Semantics

## Running an action

`execute(spec, store, { action, actor, target, input, now })` is pure and
synchronous. It runs, in order:

1. **Role**: the actor's role is in `by` (System may run anything; internal
   actions only System). A role with an identity entity needs an existing row.
2. **State**: the target exists and is in one of `from` (not for `creates`).
3. **Input**: required fields present, of the right kind and range, valid by
   the field's Schema; references point at rows that exist.
4. **Guards**, in order, once the above hold. Each returns `true`, a sentence
   or a typed refusal it declares in `fails`.
5. **Effect**, on a draft of the world. The target has already moved to `to`.
6. **Ledger**: the whole draft is checked against layers 3 to 5 (shape,
   constraints, invariants). Append-only rows may not have been updated.

Only if every step holds is the new world returned (`ok: true`, with the
changes, the actions that ran, and the outbox). Otherwise nothing changes and
the result lists violations with their layer and rule.

## Two gates

The first gate is the action's own precheck: role, state, input and guards.
The second is the ledger, on the final world. A guard that allows what the
ledger forbids is a hole in the spec; the model checker looks for exactly
that and reports the shortest trace that reaches it.

Cascades (`world.run`) run another action's precheck inside the same draft. A
refused cascade aborts the outer action, even when the effect catches the
exception. An action's `to` licenses that state on its own target; any other
state an effect writes must be declared in `writes`, and every service it
emits to in `emits`. Breaking either is refused as a spec hole.

With Postgres (`ontic/postgres`), the generated DDL enforces the layer 3 and 4
rules SQL can express a third time, independently, at commit.

## Rule names

Every violation says which check refused (`layer`) and under which name
(`rule`). Guards, constraints and invariants refuse under their own names.
The interpreter's own checks use the names below, exported as `BuiltInRule`
(match on `BuiltInRule.by` rather than `"by"`):

| `layer` | `rule` | `BuiltInRule` | Means |
|---|---|---|---|
| `action` | `exists` | `unknownAction` | there is no action of that name |
| `role` | `internal` | `internal` | an internal action, run by someone other than System |
| `role` | `by` | `by` | the actor's role is not in the action's `by` |
| `role` | `identity` | `identity` | the actor's identity row is missing, or not of the role |
| `input` | `target` | `target` | no target given, or it does not exist |
| `input` | `<field>` | `input(field)` | an input field is missing or invalid |
| `state` | `<Entity>.<State>` | `state(entity, state)` | the target is in a state the action does not start from |
| `guard` | `<guard>` | | a guard refused (with `tag` and `data` when it returned a typed refusal) |
| `action` | `<action>.writes` | `writes(action)` | the effect moved a row to a state not declared in `writes` |
| `action` | `<action>.emits` | `emits(action)` | the effect emitted to an undeclared service, or a payload its Schema refuses |
| `action` | `<guard>.fails` | `fails(guard)` | a guard returned a refusal not declared in `fails` |
| `action` | `crash` | `crash` | the effect, or a cascade, threw |
| `shape` | `<Entity>.<field>` | `shape(entity, field)` | a row breaks layer 3 (`<Entity>.state` for its state) |
| `shape` | `seq` | `seq` | the world's id counter (`Store.seq`) is not a whole number of at least 0 |
| `constraint` | `<Entity>.appendOnly` | `appendOnly(entity)` | an append-only row was changed |
| `constraint`, `invariant` | the rule's name | | a layer 4 or 5 rule is broken |

Timer reports use `<timer>.progress` (`timerProgress`) and `<timer>.limit`
(`timerLimit`); migrations report unresolved backfills as
`backfill:<Entity>.<field>`.

## Errors as Effect values

`Interpreter.execute` (see [Effect integration](effect.md)) classifies a
refusal: `Refused` when the action's own precheck said no, `LedgerViolation`
when the result breaks a rule or the action broke its declarations,
`ActionCrashed` when the effect threw.

## Timers

`advance(spec, store, now, { from })` fires every timer due up to `now`, in
deadline order, then priority, timer name and row id. For each occurrence it
tries the timer's actions in order, as System, at the later of the deadline
and the time already reached; the first that passes its own guards and ledger
fires. A firing must make progress: the row leaves the timer's state or its
deadline moves, or the firing is discarded.

An occurrence no action can fire is reported as **stuck** and skipped until
the next advance; one that fires again at the same deadline is stuck too.
An advance processes at most 10,000 occurrences; anything still due is
reported, never dropped silently. `timeProbes` add moments before deadlines
where the model checker also stops the clock.

## The outbox

An effect never calls a service. `world.emit(service, payload)` checks the
service is declared in `emits`, **encodes** the payload with the service's
Schema (so the outbox holds plain JSON in the Schema's encoded form; a value
it cannot encode refuses the action), and keeps it in the draft. Messages
leave only with a committed action. The engine stores them in its outbox
table in the action's transaction, stamped with the spec version.

Delivery is at least once, outside the action. A message is decoded with the
Schema of the version that wrote it: `Interpreter.deliver(spec, messages,
handlers, serviceHistory)` picks the services in force at each message's
`specVersion`. Changing a payload Schema means a new `serviceHistory` entry,
never an edit of an old one. The handler gets the message id as an
idempotency key.

The delivery worker in `ontic/postgres/unstable` is a reference
implementation, not public API in 0.1.0 (see [Postgres](postgres.md)).

## Time

Times are epoch milliseconds between 1970 and `MAX_TIME` (the year 9000):
inside both the JavaScript Date range and Postgres `timestamptz`. Inputs stay
two years inside the range (`MAX_INPUT_TIME`) so deadlines computed from them
stay inside it too, and the engine's stored clock stays a year inside it.
These are defaults chosen for a timestamptz column, not domain rules.

Time zones are the application's business: Ontic has none. Compute local
weeks or opening hours in your own helpers (and register them in `helpers`).
