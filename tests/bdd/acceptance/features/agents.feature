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
