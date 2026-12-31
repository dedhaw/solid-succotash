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

  # The list has the Codex of the terminal too: the row of the chat must be
  # there, and lead to the chat.
  @critical
  Scenario: Dana goes back to a Codex chat after picking Antigravity in its tab
    Given Dana has the repository "repo-82" in Workspace
    And Dana has the agent "Codex" running in a terminal of "repo-82"
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-82"
    And Dana has begun a new chat with "Codex" by saying "the kettle is blue"
    And Dana has picked "Antigravity" in the tab of that chat
    When Dana goes back from the Agents list to the "Codex" chat that began with "the kettle is blue"
    Then Dana can go on with the "Codex" conversation that began with "the kettle is blue"

  @critical
  Scenario: Dana goes back to a Codex chat she left after the daemon restarts
    Given Dana works on the machine "spare-6"
    And Dana has the repository "repo-83" in Workspace
    And Dana has the agent "Codex" running in a terminal of "repo-83"
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-83"
    And Dana has begun a new chat with "Codex" by saying "the kettle is blue"
    And Dana has picked "Antigravity" in the tab of that chat
    And Dana's machine has restarted the daemon
    When Dana goes back from the Agents list to the "Codex" chat that began with "the kettle is blue"
    Then Dana can go on with the "Codex" conversation that began with "the kettle is blue"

  @critical
  Scenario: Dana's Antigravity agent carries on with its turn after the daemon restarts
    Given Dana works on the machine "spare-7"
    And Dana has the repository "repo-84" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-84"
    And Dana has told the agent "Antigravity" "wait for me to boil the kettle" and it is at work
    When Dana's machine restarts the daemon
    Then Dana sees the agent say "Antigravity carries on with: wait for me to boil the kettle"
    And Dana sees her message "wait for me to boil the kettle" once in the conversation

  Scenario: Dana allows Codex to change a file
    Given Dana has the repository "repo-85" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-85"
    And Dana has told the agent "Codex" "please change the greeting" and it shows her that "greetings from repo-85" in "greeting" becomes "good morning from repo-85"
    When Dana allows the agent's change
    Then Dana sees the agent say "Codex changed greeting"
    And Dana finds that the file "greeting" of "repo-85" now says "good morning from repo-85" and no more

  Scenario: Dana denies a change of Codex to a file
    Given Dana has the repository "repo-86" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-86"
    And Dana has told the agent "Codex" "please change the greeting" and it shows her that "greetings from repo-86" in "greeting" becomes "good morning from repo-86"
    When Dana denies the agent's change and tells it "i like it as it is"
    Then Dana sees the agent say "Codex left it: i like it as it is"
    And Dana finds that the file "greeting" of "repo-86" now says "greetings from repo-86" and no more

  Scenario: Dana allows Antigravity to change a file
    Given Dana has the repository "repo-87" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-87"
    And Dana has told the agent "Antigravity" "please change the greeting" and it shows her that "greetings from repo-87" in "greeting" becomes "good morning from repo-87"
    When Dana allows the agent's change
    Then Dana sees the agent say "Antigravity changed greeting"
    And Dana finds that the file "greeting" of "repo-87" now says "good morning from repo-87" and no more

  Scenario: Dana stops Codex and goes on with the conversation
    Given Dana has the repository "repo-88" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-88"
    And Dana has told the agent "Codex" "wait for me to boil the kettle" and it is at work
    When Dana stops the turn of the agent
    Then Dana can go on with the "Codex" conversation that began with "wait for me to boil the kettle"

  Scenario: Dana stops Antigravity and goes on with the conversation
    Given Dana has the repository "repo-89" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-89"
    And Dana has told the agent "Antigravity" "wait for me to boil the kettle" and it is at work
    When Dana stops the turn of the agent
    Then Dana can go on with the "Antigravity" conversation that began with "wait for me to boil the kettle"
