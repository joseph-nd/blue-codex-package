# End-to-end checks

A real browser joins a running Foundry with Nimble and this module, and uses the
feature the way a player does (the character sheet). One `*.e2e.mjs` per fix;
`npm test` does not run them. The runner and helpers are the same as Nim+'s
(`../nim-plus-package/tests/e2e`).

```sh
node tests/e2e/run.mjs                 # every *.e2e.mjs
node tests/e2e/run.mjs blade-dancer    # the files whose name contains it
E2E_VERBOSE=1 node tests/e2e/run.mjs   # print each check's details
```

**Use a scratch server, never your own Data folder.** The checks make and delete
characters named "E2E …" and can turn modules on. The server needs Foundry 14,
the Nimble system (0.11), a world on it, this module with built packs
(`npm run build`) copied into its `Data/modules` (again after every change), and
a Gamemaster user without a password. Environment: `FVTT_URL` (default
`http://localhost:30200`), `FVTT_USER`, `PLAYWRIGHT_CORE`, `CHROME`,
`E2E_HEADED=1`.
