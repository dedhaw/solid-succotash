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
