Feature: Scrolling a conversation
  A conversation with an agent runs to many screens. Scrolling moves it by
  what Dana scrolled and by nothing else; it follows the agent's writing while
  she is at the end, and leaves her where she is when she is not.

  @critical
  Scenario: Dana scrolls down through a long conversation and what she reads stays still
    Given Dana has the repository "repo-91" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-91"
    And Dana has had the agent tell its long story in the conversation
    And Dana has gone back up in the conversation
    When Dana scrolls down through the conversation
    Then nothing Dana was reading in the conversation jumped

  Scenario: Dana comes back to the newest message of a long conversation
    Given Dana has the repository "repo-92" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-92"
    And Dana has had the agent tell its long story in the conversation
    And Dana has gone back up in the conversation
    When Dana scrolls all the way down the conversation
    Then Dana sees the end of the conversation, "That is the whole story", and no offer to jump to the latest

  Scenario: Dana reads earlier messages while the agent still writes
    Given Dana has the repository "repo-93" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-93"
    And Dana has the agent telling a story slowly in the conversation
    When Dana scrolls up in the conversation
    Then what Dana reads in the conversation stays where it is while the agent writes, with a way to the latest

  Scenario: Dana follows the agent's writing to its end
    Given Dana has the repository "repo-94" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-94"
    And Dana has the agent telling a story slowly in the conversation
    When Dana watches the agent write the conversation to its last words "That was all of it"
    Then the newest words of the conversation stayed in view for Dana all the while
