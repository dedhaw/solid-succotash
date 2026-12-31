Feature: Codex and Antigravity
  Dana talks to Codex and Antigravity in the same chat as to Claude Code, not
  in a terminal. Each CLI has its own way of asking and of being told no; what
  Dana answers has to reach it.

  @critical
  Scenario: Dana talks to Codex in a chat
    Given Dana has the repository "repo-49" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-49"
    When Dana tells the agent "Codex" "the kettle is blue"
    Then Dana sees the agent say "Codex noted: the kettle is blue"

  Scenario: Dana allows a command of Codex
    Given Dana has the repository "repo-50" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-50"
    And Dana has told the agent "Codex" "please run npm test" and it waits for her approval
    When Dana allows the agent's command
    Then Dana sees the agent say "Codex ran: npm test"

  Scenario: Dana denies a command of Codex and says what to do instead
    Given Dana has the repository "repo-78" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-78"
    And Dana has told the agent "Codex" "please run npm test" and it waits for her approval
    When Dana denies the agent's command and tells it "use make instead"
    Then Dana sees the agent say "Codex did not run it: use make instead"

  @critical
  Scenario: Dana talks to Antigravity in a chat
    Given Dana has the repository "repo-79" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-79"
    When Dana tells the agent "Antigravity" "the kettle is blue"
    Then Dana sees the agent say "Antigravity noted: the kettle is blue"

  Scenario: Dana allows a command of Antigravity
    Given Dana has the repository "repo-80" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-80"
    And Dana has told the agent "Antigravity" "please run npm test" and it waits for her approval
    When Dana allows the agent's command
    Then Dana sees the agent say "Antigravity ran: npm test"

  # It ends its turn on a no, and hears the reason as the next message.
  Scenario: Dana denies a command of Antigravity and says what to do instead
    Given Dana has the repository "repo-81" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-81"
    And Dana has told the agent "Antigravity" "please run npm test" and it waits for her approval
    When Dana denies the agent's command and tells it "use make instead"
    Then Dana sees the agent say "Antigravity did not run it"
    And Dana sees the agent say "Antigravity noted: use make instead"
