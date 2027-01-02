Feature: Messages for a busy agent
  What Dana writes while the agent works waits in a queue. An agent that can
  take a message while it works reads it at its next step. Any other agent
  gets it when its turn ends. When she stops the agent she decides what
  happens next, so nothing goes by itself.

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

  @critical
  Scenario: Dana changes her mind about a queued message
    Given Dana has the repository "repo-71" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-71"
    And Dana has asked the agent "please run npm test" and it waits for her approval
    And Dana has queued the message "now tidy up" behind the turn of the agent of "repo-71"
    And Dana has changed the queued message "now tidy up" to "now sweep the floor"
    When Dana allows the agent's command
    Then Dana sees the agent say "Noted: now sweep the floor"
    And the agent of "repo-71" has received "please run npm test" and then "now sweep the floor", and nothing else

  @critical
  Scenario: Dana takes a message out of the queue
    Given Dana has the repository "repo-72" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-72"
    And Dana has asked the agent "please run npm test" and it waits for her approval
    And Dana has queued the message "now tidy up" behind the turn of the agent of "repo-72"
    And Dana has queued the message "now water the plants" behind the turn of the agent of "repo-72"
    And Dana has removed the queued message "now tidy up"
    When Dana allows the agent's command
    Then Dana sees the agent say "Noted: now water the plants"
    And the agent of "repo-72" has received "please run npm test" and then "now water the plants", and nothing else

  @critical
  Scenario: Dana has a queued message sent without waiting
    Given Dana has the repository "repo-73" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-73"
    And Dana has asked the agent "wait for me to boil the kettle" and it is at work
    And Dana has queued the message "now tidy up" behind the turn of the agent of "repo-73"
    And Dana has queued the message "now water the plants" behind the turn of the agent of "repo-73"
    When Dana sends the queued message "now water the plants" right away
    Then Dana sees the agent say "Noted: now water the plants"
    And Dana sees the agent say "Noted: now tidy up"
    And Dana finds the agent answered "now water the plants" before "now tidy up"

  @critical
  Scenario: Dana's message reaches the agent while it still works
    Given Dana has the repository "repo-90" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-90"
    And Dana has asked the agent "take notes while you please run npm test" and it waits for her approval
    And Dana has written the message "now tidy up" to the agent of "repo-90" while it works, and the agent has it
    When Dana allows the agent's command
    Then Dana sees the agent say "Ran: npm test"
    And Dana sees the agent say "Read meanwhile: now tidy up"
    And Dana finds the message "now tidy up" in the conversation with the agent of "repo-90", sent once after "take notes while you please run npm test" and no longer queued
