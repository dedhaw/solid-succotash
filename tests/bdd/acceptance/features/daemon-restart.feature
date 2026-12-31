Feature: The daemon restarts
  The daemon goes away and comes back when the machine reboots, the app is
  updated or closed for the night. The work was on the machine, so Dana finds
  it there again: her tabs, what her terminals said, and her agent, which goes
  on with what it was doing.

  @critical
  Scenario: Dana's terminal and tabs come back after the daemon restarts
    Given Dana works on the machine "spare-1"
    And Dana has the repository "repo-45" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has the file "notes.txt" of "repo-45" open in the editor
    And Dana has run "cat greeting" in a new terminal and it said "greetings from repo-45"
    When Dana's machine restarts the daemon
    Then Dana finds the "Terminal" tab still in front
    And Dana finds her "Editor" tab still open
    And Dana sees the terminal answer "pwd" with "/repo-45"

  # FINDING (issue 254): the new shell's prompt is written over the old output.
  # PR 273 fixes it: remove the tag once that is merged.
  @finding
  Scenario: Dana still reads what her terminal said before the daemon restarted
    Given Dana works on the machine "spare-4"
    And Dana has the repository "repo-48" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-48"
    And Dana has run "cat greeting" in a new terminal and it said "greetings from repo-48"
    When Dana's machine restarts the daemon
    Then Dana sees "greetings from repo-48" in the terminal

  @critical
  Scenario: Dana's agent carries on with its turn after the daemon restarts
    Given Dana works on the machine "spare-2"
    And Dana has the repository "repo-46" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-46"
    And Dana has asked the agent "wait for me to boil the kettle" and it is at work
    When Dana's machine restarts the daemon
    Then Dana sees the agent say "Carrying on with: wait for me to boil the kettle"
    And Dana sees her message "wait for me to boil the kettle" once in the conversation

  @critical
  Scenario: Dana goes on with a conversation from before the daemon restarted
    Given Dana works on the machine "spare-3"
    And Dana has the repository "repo-47" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-47"
    And Dana has told the agent "the kettle is blue" and it has answered
    And Dana's machine has restarted the daemon
    When Dana asks the agent "what did i say first"
    Then Dana sees the agent say "You first said: the kettle is blue"
