Feature: Agents
  An agent runs in a terminal the machine owns. Stopping it ends the agent,
  not the record of what it did, and the agents list never points at a
  terminal that is gone.

  Scenario: Dana stops an agent and can still read its output
    Given Dana has the repository "repo-19" in Workspace
    And Dana has a stand-in agent running in "repo-19"
    And Dana has Workspace open and connected to the machine
    When Dana stops the agent of "repo-19" from the agents list
    Then Dana can still open the stopped agent of "repo-19" from the agents list and read "standin agent tidied repo-19"

  Scenario: Dana closes a stopped agent's terminal and the agents list says so
    Given Dana has the repository "repo-20" in Workspace
    And Dana has a stand-in agent running in "repo-20"
    And Dana has Workspace open and connected to the machine
    When Dana stops the agent of "repo-20" and closes its terminal tab
    Then Dana sees in the agents list that the terminal of the agent of "repo-20" was closed

  # An agent is in one workspace. One that creates a worktree moves there, and
  # the window goes with it only when Dana was watching that agent.

  Scenario: Dana is taken along when the agent she is watching opens a worktree
    Given Dana has the repository "repo-37" in Workspace
    And Dana has a stand-in agent in "repo-37" that makes a worktree when told to
    And Dana has Workspace open and connected to the machine
    And Dana is watching the stand-in agent of "repo-37" in its main workspace
    When Dana tells the stand-in agent of "repo-37" to open a worktree for the new branch "scout"
    Then Dana is taken to the "scout" workspace of "repo-37" with the agent at work in front
    And Dana finds the agent of "repo-37" listed in the "scout" workspace and no longer in the main one

  Scenario: Dana is not pulled out of another workspace when an agent opens a worktree
    Given Dana has the repository "repo-38" in Workspace
    And Dana has a "spare" worktree of "repo-38" in Workspace
    And Dana has a stand-in agent in "repo-38" that makes a worktree when told to
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "spare" worktree of "repo-38"
    When Dana tells the stand-in agent of "repo-38" to open a worktree for the new branch "survey"
    Then Dana stays in the "spare" workspace of "repo-38" and is offered to show "survey"
    And Dana can show the "survey" workspace of "repo-38" from that offer and finds the agent at work in front
    And Dana finds the agent of "repo-38" listed in the "survey" workspace and no longer in the main one

  Scenario: Dana keeps her file in front when an agent in the same workspace opens a worktree
    Given Dana has the repository "repo-39" in Workspace
    And Dana has a stand-in agent in "repo-39" that makes a worktree when told to
    And Dana has Workspace open and connected to the machine
    And Dana has the file "notes.txt" of "repo-39" open in the editor
    When Dana tells the stand-in agent of "repo-39" to open a worktree for the new branch "probe"
    Then Dana stays in the "main" workspace of "repo-39" and is offered to show "probe"
    And Dana can show the "probe" workspace of "repo-39" from that offer and finds the agent at work in front
    And Dana finds the agent of "repo-39" listed in the "probe" workspace and no longer in the main one

  Scenario: Dana finds the agent in its new workspace after reloading Workspace
    Given Dana has the repository "repo-40" in Workspace
    And Dana has a stand-in agent in "repo-40" that makes a worktree when told to
    And Dana has Workspace open and connected to the machine
    And Dana is watching the stand-in agent of "repo-40" in its main workspace
    When Dana tells the stand-in agent of "repo-40" to open a worktree for the new branch "harbor"
    Then Dana is taken to the "harbor" workspace of "repo-40" with the agent at work in front
    When Dana reloads the Workspace window
    Then Dana finds the "harbor" workspace of "repo-40" still selected with the agent at work in front
    And Dana finds the agent of "repo-40" listed in the "harbor" workspace and no longer in the main one
