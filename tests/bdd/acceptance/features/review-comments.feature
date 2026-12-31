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

  Scenario: Dana comments on several lines at once
    Given Dana has the repository "repo-74" in Workspace
    And the file "notes.txt" of "repo-74" has the new line "bring the blue kettle"
    And the file "notes.txt" of "repo-74" has the new line "bring two cups"
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-74"
    And Dana has commented "one of each is enough" on the lines from "bring the blue kettle" to "bring two cups" of "notes.txt" in the review of the changes
    When Dana adds her comments to the agent's message and sends it
    Then the agent of "repo-74" has received "one of each is enough" on lines 2 to 3 of "notes.txt", which say "bring the blue kettle" and "bring two cups"

  Scenario: Dana's comments on two files reach the agent as one message
    Given Dana has the repository "repo-75" in Workspace
    And the file "greeting" of "repo-75" has the new line "bring two cups"
    And the file "notes.txt" of "repo-75" has the new line "bring the blue kettle"
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-75"
    And Dana has commented "say good morning" on the line "bring two cups" of "greeting" in the review of the changes
    And Dana has commented "take the red one" on the line "bring the blue kettle" of "notes.txt" in the review of the changes
    When Dana adds her comments to the agent's message and sends it
    Then the agent of "repo-75" has received "say good morning" about "greeting" and "take the red one" about "notes.txt" in one message

  @critical
  Scenario: Dana chooses which of two agents gets her comments
    Given Dana has the repository "repo-76" in Workspace
    And the file "notes.txt" of "repo-76" has the new line "bring the blue kettle"
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-76"
    And Dana has told the agent "you mind the kettle" and it has answered
    And Dana has opened a second agent, told it "you mind the cups" and it has answered
    And Dana has commented "take the red one" on the line "bring the blue kettle" of "notes.txt" in the review of the changes
    When Dana adds her comments to the message of the agent of "you mind the cups" and sends it
    Then Dana finds her comment "take the red one" in the chat that began with "you mind the cups"
