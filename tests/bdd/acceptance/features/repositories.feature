Feature: Repositories
  Dana has several repositories open and works in one at a time. The switcher
  in the top bar lists the open ones. Closing one takes it off that list and
  touches nothing on the machine, so she can take it up again where she was.

  @critical
  Scenario: Dana closes a repository and goes on in the one she used before
    Given Dana has the repository "repo-07" in Workspace
    And Dana has the repository "repo-08" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-07"
    And Dana has selected the "main" worktree of "repo-08"
    When Dana closes the repository "repo-08"
    Then Dana finds the main worktree of "repo-07" still selected
    And Dana sees "repo-07" but not "repo-08" among her open repositories

  @critical
  Scenario: Dana reopens a repository she closed and finds her file again
    Given Dana has the repository "repo-09" in Workspace
    And Dana has the repository "repo-15" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-15"
    And Dana has the file "notes.txt" of "repo-09" open in the editor
    And Dana has closed the repository "repo-09"
    When Dana finds "repo-09" by its name in the repository switcher and opens it
    Then Dana finds the main worktree of "repo-09" still selected
    And Dana finds the "Editor" tab still in front
