# Domain Docs

How the engineering skills should consume this repo's domain documentation when exploring the codebase.

## Before exploring, read these

- **`GLOSSARY-MAP.md`** at the repo root: it points at one `GLOSSARY.md` per context. Today it points at the single root `GLOSSARY.md`. Read each one relevant to the topic.
- **`docs/adr/`**: read ADRs that touch the area you're about to work in. This repo has no ADRs yet; they live in `docs/adr/` once the first one is written.

If any of these files don't exist, **proceed silently**. Don't flag their absence; don't suggest creating them upfront. The `/domain-modeling` skill (reached via `/grill-with-docs` and `/improve-codebase-architecture`) creates them lazily when terms or decisions actually get resolved.

## File structure

This repo today:

```text
/
├── GLOSSARY-MAP.md        ← points at GLOSSARY.md
├── GLOSSARY.md
├── docs/adr/              ← once the first ADR is written
└── src/
```

When the glossary splits, `GLOSSARY-MAP.md` links each context's own `GLOSSARY.md`:

```text
/
├── GLOSSARY-MAP.md
├── docs/adr/                          ← system-wide decisions
└── src/
    ├── <context>/
    │   ├── GLOSSARY.md
    │   └── docs/adr/                  ← context-specific decisions
    └── <context>/
        ├── GLOSSARY.md
        └── docs/adr/
```

## Use the glossary's vocabulary

When your output names a domain concept (in an issue title, a refactor proposal, a hypothesis, a test name), use the term as defined in `GLOSSARY.md`. Don't drift to synonyms the glossary explicitly avoids.

If the concept you need isn't in the glossary yet, that's a signal: either you're inventing language the project doesn't use (reconsider) or there's a real gap (note it for `/domain-modeling`).

## Flag ADR conflicts

If your output contradicts an existing ADR, surface it explicitly rather than silently overriding:

> _Contradicts ADR-0007 (event-sourced orders), but worth reopening because…_
