Feature: Agents that need Dana
  An agent that waits for her is shown wherever she is, and one press leads to
  it.

  @critical
  Scenario: Dana is told that an agent in a terminal needs her and goes to it
    Given Dana has the repository "repo-59" in Workspace
    And Dana has a "attic" worktree of "repo-59" in Workspace
    And Dana has a stand-in agent in "repo-59" that asks for her when told to
    And Dana has Workspace open and connected to the machine
    And Dana has the file "notes.txt" of "repo-59" open in the editor
    And Dana has selected the "attic" worktree of "repo-59"
    When the stand-in agent of "repo-59" waits for an answer to "may i push this"
    Then Dana sees in the sidebar that the agent in the "main" workspace of "repo-59" needs her
    And Dana finds "may i push this" in the bell and goes from there to the agent in the "main" workspace of "repo-59"
