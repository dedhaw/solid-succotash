Feature: Editor
  Files are read and written by the daemon, so an edit that was saved is still
  there when the window is gone.

  @critical
  Scenario: Dana's saved edit is still there after a reload
    Given Dana has the repository "repo-04" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-04"
    When Dana adds "reviewed by dana 7" to the file "notes.txt" and saves it
    Then Dana still sees "reviewed by dana 7" in the file "notes.txt" of "repo-04" after reloading Workspace

  # Tabs belong to a workspace, so the files that can sit side by side with the
  # same name come from two worktrees of one workspace.
  Scenario: Dana tells the same file from two worktrees apart in the editor
    Given Dana has the repository "repo-25" in Workspace
    And Dana has a workspace of "repo-25" that holds the worktrees "review" and "rework"
    And Dana has Workspace open and connected to the machine
    And Dana is reading "notes.txt" from the "review" worktree of "repo-25"
    When Dana opens the file "notes.txt" of the "rework" worktree of "repo-25" in the editor
    Then Dana sees editor tabs for "notes.txt" that tell "review" and "rework" apart
    And Dana sees that the editor shows a file of the worktree "repo-25-rework"

  Scenario: Robin saves a file on a phone, with no Cmd or Ctrl key
    Given Robin has the repository "repo-26" in Workspace
    And Robin has Workspace open and connected to the machine
    And Robin has "repo-26" open on the phone
    When Robin adds "seen on the phone" to the file "notes.txt" on the phone and taps Save
    Then Robin has "seen on the phone" in the file "notes.txt" of "repo-26" on the machine

  Scenario: Dana keeps her unsaved text when its worktree is removed
    Given Dana has the repository "repo-27" in Workspace
    And Dana has a "drafts" worktree of "repo-27" for editor drafts
    And Dana has Workspace open and connected to the machine
    And Dana has typed "half an idea" in the editor without saving, in the file "notes.txt" of the "drafts" worktree of "repo-27"
    When Dana loses the "drafts" worktree of "repo-27" while the editor holds unsaved text
    Then Dana sees in the editor that the worktree of "notes.txt" is gone and that "half an idea" can still be copied

  Scenario: Dana's small edit leaves the other lines of a mixed-line-ending file alone
    Given Dana has the repository "repo-28" in Workspace
    And Dana has the file "legacy.txt" with mixed line endings in "repo-28" for the editor
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-28"
    When Dana adds "checked" to the file "legacy.txt" and saves it
    Then Dana finds that the editor changed nothing but "checked" in the file "legacy.txt" of "repo-28"
