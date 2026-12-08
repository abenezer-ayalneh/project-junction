# Domain Docs

How the engineering skills should consume this repo's domain documentation when exploring the codebase.

This is a **multi-context** repo: eight bounded contexts, each with its own glossary.

## Before exploring, read these

- **`GLOSSARY-MAP.md`** at the repo root: lists every bounded context, links to its `GLOSSARY.md`, and records the relationships between contexts. Read it first.
- **`docs/contexts/<context>/GLOSSARY.md`**: the glossary for each context relevant to the topic.
- **`docs/adr/`**: read ADRs that touch the area you're about to work in. All ADRs, including context-specific ones, live here (`ADR-NNNN-TITLE.md`).

If any of these files don't exist, **proceed silently**. Don't flag their absence, and don't suggest creating them upfront. The `/domain-modeling` skill (reached through `/grill-with-docs` and `/improve-codebase-architecture`) creates them when terms or decisions actually get resolved.

Glossaries define language only. Behavior lives in `docs/domain/`, `docs/requirements/` and the other documents listed in `docs/MANIFEST.md`. The lowercase `docs/contexts/glossary.md` is a historical draft, not an authority.

## File structure

```
/
├── GLOSSARY-MAP.md
├── docs/
│   ├── adr/                                   ← all decisions (ADR-NNNN-TITLE.md)
│   └── contexts/
│       ├── identity-access-and-vendors/GLOSSARY.md
│       ├── catalog-inventory-and-locations/GLOSSARY.md
│       ├── scheduling-and-booking/GLOSSARY.md
│       ├── cart-and-checkout/GLOSSARY.md
│       ├── ordering-and-fulfillment/GLOSSARY.md
│       ├── payments-ledger-and-payout/GLOSSARY.md
│       ├── trust-support-and-moderation/GLOSSARY.md
│       └── discovery-engagement-and-demo/GLOSSARY.md
├── apps/   (api, web, worker)
└── libs/   (contracts, platform-core)
```

## Use the glossary's vocabulary

When your output names a domain concept (in an issue title, a refactor proposal, a hypothesis or a test name), use the term as the relevant `GLOSSARY.md` defines it. Don't switch to synonyms the glossary explicitly avoids.

If the concept you need isn't in the glossary yet, either you're inventing language the project doesn't use (reconsider it) or there's a real gap (note it for `/domain-modeling`).

## Flag ADR conflicts

If your output contradicts an existing ADR, say so explicitly instead of silently overriding it:

> _Contradicts ADR-0007 (atomic mixed checkout and holds), but worth reopening because…_
