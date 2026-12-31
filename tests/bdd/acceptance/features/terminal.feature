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

  Scenario: Dana scrolls back through a long burst of output and no line is missing
    Given Dana has the repository "repo-16" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-16"
    When Dana prints the numbers from 1 to "20000" in a new terminal, one per line
    Then Dana finds every line up to "20000" in order when scrolling back through the terminal

  Scenario: Dana leaves her shell after a failed command and the tab just says it ended
    Given Dana has the repository "repo-17" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-17"
    When Dana leaves the shell of a new terminal after a command in it failed
    Then Dana sees the terminal tab marked as ended, with no exit code warning

  Scenario: Dana's terminal in a background tab keeps its size when she reloads
    Given Dana has the repository "repo-18" in Workspace
    And Dana has a script "watchsize" in "repo-18" that says when its terminal is resized
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-18"
    And Dana has "sh watchsize" running in a terminal and a second terminal open in front of it
    When Dana reloads Workspace while that terminal is in a background tab
    Then Dana sees that the first terminal of "repo-18" was not resized
