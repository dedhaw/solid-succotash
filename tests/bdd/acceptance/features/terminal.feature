Feature: Terminal
  A terminal opens in the selected worktree and runs on the machine, so a
  command sees that worktree's files.

  @critical
  Scenario: Dana runs a command in a worktree's terminal
    Given Dana has the repository "repo-03" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-03"
    When Dana runs "cat greeting" in a new terminal
    Then Dana sees "greetings from repo-03" in the terminal
