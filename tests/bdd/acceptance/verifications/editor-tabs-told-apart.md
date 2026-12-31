---
aliases:
  verification:
    - '{persona} sees editor tabs for "{file}" that tell "{first}" and "{second}" apart'
---

# Then: two files with one name have two different tabs

Both files are open, in two worktrees of one workspace. Each tab goes by the
file's name and must also name the worktree it works in. Two tabs that read
the same fail this.

```yaml runspec=verification
version: 2
source:
  kind: verification
  id: editor-tabs-told-apart
operations:
  - call:
      surface: web
      module: editor-tabs
      verb: toldApart
    body:
      file: $FILE
      first: $FIRST
      second: $SECOND
    assert:
      - expr: ".data.distinct == true"
        check: each tab says which worktree its file is in
```
