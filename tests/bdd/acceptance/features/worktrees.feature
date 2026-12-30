Feature: Worktrees
  Workspace is organised around git worktrees. A repository is added once, by
  its path on the machine, and each branch being worked on gets a worktree.

  @critical
  Scenario: Dana adds a repository and finds its main worktree
    Given Dana has Workspace open and connected to the machine
    When Dana adds the repository "repo-01" by its path
    Then Dana sees the "main" worktree of "repo-01" in the sidebar

  @critical
  Scenario: Dana starts work on a new branch in its own worktree
    Given Dana has the repository "repo-02" in Workspace
    And Dana has Workspace open and connected to the machine
    When Dana creates a worktree of "repo-02" for the new branch "feature/login"
    Then Dana sees the "feature/login" worktree of "repo-02" in the sidebar
