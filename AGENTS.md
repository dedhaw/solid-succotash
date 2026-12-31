<!-- ox:prime-check -->
Run `ox agent prime` at session start to load SageOx team context — it's fine to read the user's request first.

# AI Agent Instructions

<!-- ox:murmur -->
## Share What You're Working On

When starting significant work or making architectural decisions:

    ox murmur --topic=wip "what you're building, which files"

Murmurs are lightweight, ephemeral coordination signals. Your teammates'
murmurs appear as whispers in your context — read them to avoid conflicts.

`ox murmur` writes the note to your Ledger or Team Context checkout, which the
daemon commits and syncs — it never touches your project's files or git history.
That is what makes it safe to run from a plan-mode session, which is when
teammates most need to know what you are about to touch.
<!-- /ox:murmur -->

<!-- ox:prime --> Run SageOx `ox agent prime` on session start, after compaction, or clear. (DO NOT REMOVE)

<!-- ox:prime:pi:start -->
## SageOx Team Context

This project uses [SageOx](https://sageox.ai) for team context. Run the following command at the start of every session to load team knowledge:

```bash
ox agent prime
```

This provides architectural decisions, coding conventions, and session history from your team.
<!-- ox:prime:pi:end -->

## Architecture Decision Records

Decisions that shape this repo are in [docs/adr/](docs/adr/README.md), with the
code or test that enforces each one.

- **Read** the index before you change how parts talk to each other, where state
  is kept, who may call what, or what CI runs. Follow the ADRs that apply.
- **Write** one, in the same pull request, when you make a decision like that,
  or one that is hard to undo. The index has the template and the numbering
  rule.
- To go against an accepted ADR, write one that supersedes it. Don't work around
  it.
