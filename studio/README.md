# Ontic Studio (prototype)

A visual explorer for Ontic specs: one pannable, zoomable canvas that reads the
JSON `describe(spec)` writes, plus a few extras the fixture script derives.
Its own package; `ontic` does not depend on it.

```sh
pnpm install
pnpm build                    # at the repository root: the fixture script imports dist/
cd studio && pnpm fixtures    # writes fixtures/*.json
pnpm dev                      # http://127.0.0.1:5179
```

No fixtures are committed: `pnpm fixtures` writes the library example's, and
`SNADDR=` or `RALLY=` pointed at a local checkout adds those. `fixtures/*.json` is
gitignored, and the studio lists whatever JSON is in `fixtures/`.

## Levels

- **Map.** Entities as cards grouped by taxonomy concept. Each card shows field
  glyphs (hollow means optional), a dot per state and a square per action.
  References have a crow's foot at the many end. Constraint badges sit on cards,
  invariant hexagons have lines to every entity they read, and role avatars
  link to the entities they act on.
- **Entity** (click a card, or zoom into one). Shows the fields and the state
  machine: the initial state with a dot, final states with a double outline,
  actions as nodes between states, may-writes dashed, timers as clocks. Other
  entities' writes appear as ghost nodes. Neighbours sit around the panel.
- **Action** (click an action). Roles, the from → to move, inputs, the guard
  chain (a dot per gate and a red dot per refusal it may return), and lines
  to every entity the effect creates, updates or cascades into.
- **Scenario** (the dots on the right). Plays the scenario over the state
  machines it touches. Rows move as tokens, and a refused step flashes the gate
  that refused it.

The ladder rail toggles each layer's visuals. Keys: arrows pan, `+`/`-` zoom,
`0` fits, `Esc` goes up, and in a scenario `space` plays and `[`/`]` step.
The address keeps your place: `#spec/Entity/action?scenario=2&step=3`.
