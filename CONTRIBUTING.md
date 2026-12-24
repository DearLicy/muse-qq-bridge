# Contributing

Local-first project; the deployed instance runs from this tree.

- Node >= 22.13, `npm ci --ignore-scripts`, `npm test` (node:test, no network).
- Pure logic belongs in `src/wire.mjs` / `src/gateway.mjs` / `src/queue.mjs`
  so it stays simulation-testable; `src/bridge.mjs` is wiring + CLI.
- Trust boundary is non-negotiable: unbound senders are ignored, QQ message
  content never authorizes commands, credentials/openids never appear in
  logs, audit trails, or commits.
- State lives outside the repo (`~/.muse-qq-bridge`); never commit it.
- Add a regression test for every bug fix; keep the suite green.
