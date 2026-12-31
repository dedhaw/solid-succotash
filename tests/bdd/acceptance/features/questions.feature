Feature: Questions and plans
  In the middle of its work an agent asks Dana to choose, or shows her its plan
  before it starts. It waits for her, and goes on with what she says.

  @critical
  Scenario: Dana answers an agent's questions
    Given Dana has the repository "repo-62" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-62"
    And Dana has asked the agent "please ask what to order" and it has put a question to her
    When Dana answers the agent's two questions with "the blue one", and "cups" and "a tray"
    Then Dana sees the agent say "You chose: the blue one; cups, a tray"

  Scenario: Dana answers an agent in her own words
    Given Dana has the repository "repo-63" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-63"
    And Dana has asked the agent "please ask which kettle" and it has put a question to her
    When Dana answers the agent's question in her own words "the copper one"
    Then Dana sees the agent say "You chose: the copper one"

  Scenario: Dana leaves an agent's question unanswered and it goes on
    Given Dana has the repository "repo-64" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-64"
    And Dana has asked the agent "please ask which kettle" and it has put a question to her
    When Dana skips the agent's question
    Then Dana sees the agent say "You chose nothing"

  @critical
  Scenario: Dana approves an agent's plan
    Given Dana has the repository "repo-65" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-65"
    And Dana has asked the agent "please plan the move" and it shows her a plan that says "Carry it to the top shelf"
    When Dana approves the agent's plan
    Then Dana sees the agent say "Carrying out the plan"

  @critical
  Scenario: Dana sends an agent back to its plan
    Given Dana has the repository "repo-66" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-66"
    And Dana has asked the agent "please plan the move" and it shows her a plan that says "Carry it to the top shelf"
    When Dana has the agent keep planning and tells it "use the lower shelf"
    Then Dana sees the agent say "Planning again: use the lower shelf"
