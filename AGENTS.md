# AGENTS.md

Repo-wide guidance for coding agents. Each section has its own `AGENTS.md` with
the details; read it before touching that section.

| Section | Guide |
|---------|-------|
| `apple-photos/` | [`apple-photos/AGENTS.md`](apple-photos/AGENTS.md) |
| `videos/` | [`videos/AGENTS.md`](videos/AGENTS.md) |
| `google-takeout/` | [`google-takeout/AGENTS.md`](google-takeout/AGENTS.md) |
| `fixer/` | [`fixer/AGENTS.md`](fixer/AGENTS.md) |

## Rules for the whole repo

- The data is real (photo library, videos, Takeout archives, the Immich server).
  Never run an upload, `--live`, delete, or `login` unless the user asks.
- Each section is self-contained: scripts find their files relative to their own
  location and read config from the section's `.envrc` (gitignored). Run them
  from the section folder. Do not share code between sections.
- Personal or generated files stay out of git; each section has its own
  `.gitignore`. Check `git status --porcelain --ignored` before committing.
- `ls`/`cat` may be aliased (`eza`/`bat`): use `/bin/ls`, `/bin/cat` in scripts.

## Git

Conventional commits, a single subject line, no body or trailers.
