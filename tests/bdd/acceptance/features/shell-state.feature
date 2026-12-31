Feature: Shell state
  The window remembers what Dana was looking at. The selected worktree and
  the tab in front come back after a reload, and a panel opened in a window of
  its own works on the worktree selected in the main window.

  @critical
  Scenario: Dana finds her worktree and tab again after reloading Workspace
    Given Dana has the repository "repo-13" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-13"
    And Dana has brought the "Editor" tab to the front of the main area
    When Dana reloads the Workspace window
    Then Dana finds the main worktree of "repo-13" still selected in the top bar
    And Dana finds the "Editor" tab still in front of the main area

  @critical
  Scenario: Dana opens the Editor in its own window and gets the selected worktree's files
    Given Dana has the repository "repo-14" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-14"
    When Dana opens the Editor in a window of its own
    Then Dana sees "notes for repo-14" in the file "notes.txt" of the pop-out editor window
