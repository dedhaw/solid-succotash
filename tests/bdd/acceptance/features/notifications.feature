Feature: Notifications
  Workspace tells the user when work finishes. A test notification shows that
  delivery works before anything depends on it.

  Scenario: Dana checks that notifications arrive
    Given Dana has Workspace open and connected to the machine
    When Dana sends a test notification from Settings
    Then Dana sees "Test notification" among the recent notifications
