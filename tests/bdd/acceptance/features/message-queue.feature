Feature: Messages for a busy agent
  What Dana writes while the agent works waits for its turn to end. When she
  stops the agent she decides what happens next, so nothing goes by itself.

  @critical
  Scenario: Dana's queued message is sent when the agent's turn ends
    Given Dana has the repository "repo-60" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-60"
    And Dana has asked the agent "please run npm test" and it waits for her approval
    And Dana has queued the message "now tidy up" behind the turn of the agent of "repo-60"
    When Dana allows the agent's command
    Then Dana sees the agent say "Ran: npm test"
    And Dana sees the agent say "Noted: now tidy up"

  @critical
  Scenario: Dana stops the agent and her queued message waits for her
    Given Dana has the repository "repo-61" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-61"
    And Dana has asked the agent "wait for me to boil the kettle" and it is at work
    And Dana has queued the message "now tidy up" behind the turn of the agent of "repo-61"
    When Dana stops the turn of the agent
    Then Dana finds the message "now tidy up" to the agent of "repo-61" still queued and not sent
    And Dana can send the queued message "now tidy up" to the agent herself
