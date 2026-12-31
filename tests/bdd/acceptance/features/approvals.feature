Feature: Approvals
  An agent asks before it runs a command. Dana answers in the chat or from the
  bell, and what she answers is what happens: nothing runs that she was not
  shown whole, or that a rule of hers does not cover.

  @critical
  Scenario: Dana allows an agent's command
    Given Dana has the repository "repo-51" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-51"
    And Dana has asked the agent "please run npm test" and it waits for her approval
    When Dana allows the agent's command
    Then Dana sees the agent say "Ran: npm test"

  @critical
  Scenario: Dana denies an agent's command and says what to do instead
    Given Dana has the repository "repo-52" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-52"
    And Dana has asked the agent "please run npm test" and it waits for her approval
    When Dana denies the agent's command and tells it "use make instead"
    Then Dana sees the agent say "Did not run it: use make instead"

  Scenario: Dana allows an agent's command from the bell
    Given Dana has the repository "repo-53" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-53"
    And Dana has asked the agent "please run npm test" and it waits for her approval
    When Dana allows the command of the agent of "repo-53" from the bell
    Then Dana finds no request of the agent of "repo-53" left in the bell
    And Dana sees the agent say "Ran: npm test"

  Scenario: Dana denies an agent's command from the bell
    Given Dana has the repository "repo-54" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-54"
    And Dana has asked the agent "please run npm test" and it waits for her approval
    When Dana denies the command of the agent of "repo-54" from the bell
    Then Dana finds no request of the agent of "repo-54" left in the bell
    And Dana sees the agent say "Did not run it"

  @critical
  Scenario: Dana can only allow a long command where she can read all of it
    Given Dana has the repository "repo-55" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-55"
    And Dana has asked the agent "please run the long script" and it waits for her approval
    When Dana looks in the bell at what the agent of "repo-55" asks
    Then Dana is not offered to allow the command of the agent of "repo-55" from the bell
    And Dana can allow the command of the agent of "repo-55" in the chat once she has read it to "echo the very end"

  @critical
  Scenario: Dana is still asked about a command outside the sandbox after always allowing it
    Given Dana has the repository "repo-56" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-56"
    And Dana has always allowed the agent to run "npm test" in this chat
    When Dana asks the agent "please run npm test outside the sandbox"
    Then Dana is asked to approve "npm test" outside the sandbox
