Feature: Changes to files
  An agent asks before it changes a file. Dana sees the change itself, and the
  file is changed when she allows it and not before.

  @critical
  Scenario: Dana allows an agent's change to a file
    Given Dana has the repository "repo-67" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-67"
    And Dana has asked the agent "please change the greeting" and it shows her that "greetings" in "greeting" becomes "good morning"
    When Dana allows the agent's change
    Then Dana sees the agent say "Changed greeting"
    And Dana finds that the file "greeting" of "repo-67" now says "good morning from repo-67" and no more

  @critical
  Scenario: Dana denies an agent's change to a file
    Given Dana has the repository "repo-68" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-68"
    And Dana has asked the agent "please change the greeting" and it shows her that "greetings" in "greeting" becomes "good morning"
    When Dana denies the agent's change and tells it "i like it as it is"
    Then Dana sees the agent say "Left it: i like it as it is"
    And Dana finds that the file "greeting" of "repo-68" now says "greetings from repo-68" and no more

  Scenario: Dana allows an agent to write a new file
    Given Dana has the repository "repo-69" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-69"
    And Dana has asked the agent "please write a list" and it shows her that the new file "shopping.txt" will say "a kettle and two cups"
    When Dana allows the agent's change
    Then Dana sees the agent say "Wrote shopping.txt"
    And Dana finds that the file "shopping.txt" of "repo-69" now says "a kettle and two cups" and no more

  Scenario: Dana is not asked again once she always allows edits in a chat
    Given Dana has the repository "repo-70" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-70"
    And Dana has let the agent "please change the greeting" and always allowed its edits in this chat
    When Dana asks the agent "please change the greeting back"
    Then Dana sees the agent say "Changed greeting without asking"
    And Dana finds that the file "greeting" of "repo-70" now says "greetings from repo-70" and no more
