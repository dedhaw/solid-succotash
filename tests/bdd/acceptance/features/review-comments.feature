Feature: Comments on changes
  Dana reads what an agent changed and comments on its lines. The comments go
  to the agent as one message of hers, which she sends herself.

  @critical
  Scenario: Dana comments on a changed line and the agent receives it
    Given Dana has the repository "repo-57" in Workspace
    And the file "notes.txt" of "repo-57" has the new line "bring the blue kettle"
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-57"
    And Dana has commented "take the red one" on the line "bring the blue kettle" of "notes.txt" in the review of the changes
    When Dana adds her comments to the agent's message and sends it
    Then the agent of "repo-57" has received "take the red one" on line 2 of "notes.txt", which says "bring the blue kettle"

  # What follows a "!" is run in a shell, and so would the comments be.
  @critical
  Scenario: Dana's comments are not added to a command she was typing
    Given Dana has the repository "repo-58" in Workspace
    And the file "notes.txt" of "repo-58" has the new line "bring the blue kettle"
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-58"
    And Dana has left "!" in the text bar of the agent
    And Dana has commented "take the red one" on the line "bring the blue kettle" of "notes.txt" in the review of the changes
    When Dana adds her comments to the agent's message
    Then Dana finds only "!" in the text bar of the agent and her comment still in the review
