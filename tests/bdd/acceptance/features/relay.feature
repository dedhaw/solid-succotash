Feature: Relay
  A relay lets a cloud agent reach the machine with no open port. When the
  relay cannot be reached, the user is told why and is not handed an address
  that would not work.

  Scenario: Dana points Workspace at a relay address where nothing is listening
    Given Dana has Workspace open and connected to the machine
    When Dana connects the machine to a relay address where no relay is listening
    Then Dana sees on the relay panel that the relay could not be reached and is offered no address for cloud agents
