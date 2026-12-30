Feature: Local models
  A speech-to-text model the user runs themselves is set up in Settings as a
  program and its arguments, one argument per line. Arguments typed the way
  they would be in a terminal must not be saved as one long argument.

  Scenario: Dana is warned when a local model's arguments are typed on one line
    Given Dana has Workspace open and connected to the machine
    When Dana writes "-c {input}" on one line as the arguments of a new local model
    Then Dana is warned that the local model would get "-c {input}" as a single argument

  # The only scenario that saves to the models configuration, which is one
  # document on the shared daemon: it removes what it added, and checks that.
  Scenario: Dana splits a one-line command and the local model works
    Given Dana has Workspace open and connected to the machine
    And Dana has written "-c {input}" on one line as the arguments of the new local model "bdd-count" running "/usr/bin/wc"
    When Dana has Workspace split the arguments of the local model one per line and saves it
    Then Dana sees that a test of the local model "bdd-count" works, with its arguments saved one by one
    And Dana can remove the local model "bdd-count" again
