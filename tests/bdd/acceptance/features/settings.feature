Feature: Settings
  Settings covers the whole window. While it is open the top bar belongs to
  it, and nothing in reach acts on the workspace behind it. Closing it gives
  the workspace back as it was.

  @critical
  Scenario: Dana opens Settings and the top bar is about Settings only
    Given Dana has the repository "repo-05" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-05"
    When Dana opens Settings
    Then Dana sees the top bar say Settings and offer nothing for the workspace behind it

  Scenario: Dana closes Settings and is back at her file
    Given Dana has the repository "repo-06" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has the file "notes.txt" of "repo-06" open in the editor
    And Dana has Settings open
    When Dana closes Settings
    Then Dana sees "repo-06" in the top bar again, with the controls for its workspace
    And Dana finds the "Editor" tab still in front
