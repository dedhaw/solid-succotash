Feature: Connection
  Workspace on a phone or in a browser tab is a remote control for a daemon on
  another machine. It has to be told which one, once.

  @critical
  Scenario: Sam connects a new device to the machine
    Given Sam has Workspace open on a device that has never connected
    When Sam connects to the machine with its address and token
    Then Sam sees that Workspace is connected to the machine

  Scenario: Sam is told when the remembered machine does not answer
    Given Sam has Workspace open on a device whose remembered machine never answers
    Then Sam sees Workspace report the remembered machine as offline

  Scenario: Sam leaves a machine that is out of reach for one that answers
    Given Sam has Workspace open on a device whose remembered machine is out of reach
    When Sam connects to the machine with its address and token
    Then Sam sees the connection status stay on connected
