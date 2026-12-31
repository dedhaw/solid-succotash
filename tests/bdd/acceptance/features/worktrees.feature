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

  # Git is the source of truth. The daemon announces a worktree that was added
  # or removed outside Workspace; what it may have missed shows when the list
  # is read again, which Dana can always ask for (Settings, Worktrees,
  # Refresh). A worktree made outside Workspace is listed on that page and is
  # not one of the workspaces in the sidebar until Dana says so: tools and
  # agents make worktrees of their own that she has no use for there.

  Scenario: Dana finds a worktree she added with git in a terminal
    Given Dana has the repository "repo-21" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-21"
    And Dana has added a "hotfix" worktree to "repo-21" with git in a terminal
    When Dana refreshes the worktree list
    Then Dana sees the "hotfix" worktree of "repo-21" on the Worktrees page, marked as not one of her workspaces

  Scenario: Dana takes up a worktree she added with git as a workspace
    Given Dana has the repository "repo-24" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-24"
    And Dana has added a "patch" worktree to "repo-24" with git in a terminal
    When Dana chooses to show the "patch" worktree of "repo-24" among her workspaces
    Then Dana sees the "patch" worktree of "repo-24" in the sidebar

  Scenario: Dana sees which worktree has uncommitted changes made in a terminal
    Given Dana has the repository "repo-22" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "main" worktree of "repo-22"
    And Dana has left an uncommitted file in the "main" worktree of "repo-22" from a terminal
    When Dana refreshes the worktree list
    Then Dana sees the "main" worktree of "repo-22" marked as having uncommitted changes

  Scenario: Dana is not left working in a worktree she removed with git
    Given Dana has the repository "repo-23" in Workspace
    And Dana has a "spare" worktree of "repo-23" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "spare" worktree of "repo-23"
    And Dana has removed the "spare" worktree of "repo-23" with git in a terminal
    When Dana refreshes the worktree list
    Then Dana sees that the "spare" worktree of "repo-23" is gone and is no longer selected
