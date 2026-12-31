Feature: Notifications
  Workspace tells the user when work finishes. A test notification shows that
  delivery works before anything depends on it.

  Scenario: Dana checks that notifications arrive
    Given Dana has Workspace open and connected to the machine
    When Dana sends a test notification from Settings
    Then Dana sees "Test notification" among the recent notifications

  Scenario: Dana reads a notification on another device and sees it read here
    Given Dana has Workspace open and connected to the machine
    And Dana has the notification history open with "Backup of repo-33 finished" unread
    When Dana marks the notification "Backup of repo-33 finished" as read on another device
    Then Dana sees the notification "Backup of repo-33 finished" as read without reloading Workspace

  Scenario: Dana marks everything read on another device and sees it read here
    Given Dana has Workspace open and connected to the machine
    And Dana has the notification history open with "Backup of repo-34 finished" unread
    When Dana marks all notifications as read on another device
    Then Dana sees the notification "Backup of repo-34 finished" as read without reloading Workspace
