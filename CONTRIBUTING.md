# Contributing to Orquestra

Thanks for your interest in contributing. This guide covers local setup, the checks every change must pass, and how to open a pull request.

## Setup

Requirements: [Bun](https://bun.sh) ≥ 1.1 and [Wrangler](https://developers.cloudflare.com/workers/wrangler/) (installed as a dev dependency).

```bash
git clone https://github.com/berkayoztunc/orquestra.git
cd orquestra
bun install
bun run db:migrate:dev   # apply D1 migrations to the local database
bun run dev              # worker on :8787, frontend on :5173 (see dev.sh)
```

Worker secrets for local development go in `.dev.vars` at the repository root (gitignored). See [docs/deployment.md](./docs/deployment.md) for the list of bindings and secrets.

## Repository layout

```
packages/
├── worker/     Hono API, MCP servers, Flow Engine, Workflows (Cloudflare Workers)
├── frontend/   React dashboard (Cloudflare Pages)
├── cli/        Discovery and scan CLI
└── shared/     Types shared between packages
migrations/     D1 schema migrations
docs/           Project documentation
.claude/ .codex/ agents/   Agent and skill definitions served to users (see docs/agent-skills.md)
```

## Checks

CI runs these on every pull request; run them locally before pushing:

```bash
bun run type-check   # TypeScript across all packages
bun run lint         # ESLint (errors fail; `any` is a warning)
bun run knip         # unused files, exports and dependencies
bun run test         # worker test suite (bun test)
bun run build        # shared + frontend + worker
```

`bun run lint:fix` and `bun run format` apply automatic fixes.

## Conventions

- TypeScript everywhere; prefer precise types over `any`.
- Put types used by more than one package in `packages/shared`.
- Add or update tests in `packages/worker/tests` for worker changes.
- Schema changes go in a new numbered file under `migrations/`; never edit an applied migration.
- Explain *why* in comments, not *what*.
- Keep docs in `docs/` in step with user-facing changes (API, MCP tools, CLI).

## Commits and pull requests

Use [Conventional Commits](https://www.conventionalcommits.org/):

```
feat(worker): add program list filters to search
fix(frontend): keep selected tab after reload
docs: document the Flow Engine budgets
```

Pull requests target `main`. Describe the problem, the change and how you tested it, and link related issues (`Closes #123`). Merges to `main` deploy the worker to production through Workers Builds (see [docs/deployment.md](./docs/deployment.md)).

## Reporting issues

For bugs, include steps to reproduce, expected and actual behaviour, and relevant logs. For feature requests, describe the use case and any alternatives you considered.

## License

By contributing, you agree that your contributions are licensed under the [MIT License](./LICENSE).
