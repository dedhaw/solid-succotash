Feature: Machines
  Workspace is told which machine to use by its address. Whatever a person
  types is read one way everywhere, and the advice Workspace gives fits the
  address: a daemon on this very device has nothing to do with a VPN.

  Scenario: Sam's typed port is the one Workspace tries
    Given Sam has Workspace open on a device that has never connected
    When Sam enters "127.0.0.1:80" as the address of a machine to connect to
    Then Sam is told that nothing answered at the machine address "http://127.0.0.1"
    And Sam is not told to turn on a VPN for a machine address on this device

  Scenario: Sam enters an IPv6 address for a machine
    Given Sam has Workspace open on a device that has never connected
    When Sam enters "::1" as the address of a machine to connect to
    Then Sam is told that nothing answered at the machine address "http://[::1]:7433"
