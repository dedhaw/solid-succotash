Feature: Workspaces of several worktrees
  A workspace is one row in the sidebar and one set of tabs. It starts with
  one worktree and can hold more, for work that spans branches. The sidebar
  lists a workspace's worktrees under it once it holds two.

  @critical
  Scenario: Dana adds a second worktree to a workspace
    Given Dana has the repository "repo-41" in Workspace
    And Dana has a "search" worktree of "repo-41" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "search" worktree of "repo-41"
    When Dana adds a worktree for the new branch "indexing" to the workspace "search"
    Then Dana sees the workspace "search" hold the worktrees "search" and "indexing"

  Scenario: Dana moves a worktree to the workspace it belongs with
    Given Dana has the repository "repo-42" in Workspace
    And Dana has a workspace of "repo-42" that holds the worktrees "search" and "invoices"
    And Dana has a "billing" worktree of "repo-42" in Workspace
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "invoices" worktree of "repo-42"
    When Dana moves the worktree "invoices" to the workspace "billing"
    Then Dana sees the workspace "billing" hold the worktrees "billing" and "invoices"
    And Dana sees the workspace "search" hold no other worktree

  Scenario: Dana names a workspace after the work instead of a branch
    Given Dana has the repository "repo-43" in Workspace
    And Dana has a workspace of "repo-43" that holds the worktrees "search" and "indexing"
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "search" worktree of "repo-43"
    When Dana renames the workspace "search" to "Faster search"
    Then Dana sees the workspace "Faster search" hold the worktrees "search" and "indexing"
    And Dana still sees the workspace "Faster search" after reloading Workspace

  @critical
  Scenario: Dana closes a workspace and all its worktrees go
    Given Dana has the repository "repo-44" in Workspace
    And Dana has a workspace of "repo-44" that holds the worktrees "search" and "indexing"
    And Dana has Workspace open and connected to the machine
    And Dana has selected the "search" worktree of "repo-44"
    When Dana closes the workspace "search" and agrees to delete its folders
    Then Dana sees only the "main" workspace of "repo-44"
    And the folders of the worktrees "search" and "indexing" of "repo-44" are gone, and their branches are kept
