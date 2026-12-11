# Contributing

```sh
pnpm install
pnpm typecheck        # effect-tsgo; warnings fail
pnpm test             # vitest on PGlite
pnpm test:postgres    # the same suites on Postgres 16 in Docker
pnpm build            # dist/: ESM and .d.ts
```

- The library is `src/`; every entry point is listed in `package.json` `exports`. Tests import the sources through `test/lib.ts`; the example imports `ontic`, which vitest aliases to `src/`.
- `examples/library` is both documentation and a test fixture. Run its CLI checks after `pnpm build` (see its README).
- A change to the interpreter, the migrator or the SQL needs a test that fails without it. Database suites run on PGlite by default and on Postgres when `ONTIC_TEST_DATABASE_URL` is set; keep both passing.
- Keep the core pure and synchronous; Effect belongs at the boundary (see `docs/effect.md`).
- Plain, concise English in docs and messages. Messages say what is wrong and what to do.
- Changes to stable exports follow semantic versioning; note every user-visible change in `CHANGELOG.md`.
