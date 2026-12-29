Feature: Manage local synchronisation as a Pi owner
  I want to decide which devices and files can cross this machine's boundary
  and how long to keep the versions that remote changes replace.

  Scenario: First start and later restart
    Given Syncthing 2 is installed and the plugin has no profile
    When I enable the plugin
    Then the daemon starts before I open a pane
    And I can copy this device's ID without sharing a folder
    When I disable and re-enable the plugin
    Then the managed daemon stops and starts with the same ID

  Scenario: Missing binary
    Given the daemon cannot start
    When I open preferences
    Then I see a recovery instruction instead of an empty folder list

  Scenario: Decide where this device is discoverable
    Given only local discovery is enabled
    When I enable global discovery and relays and set upload and download limits
    Then these settings apply to the daemon across sessions

  Scenario: Accept a peer without granting access to files
    Given a device has requested pairing
    When I verify the full ID and accept it
    Then I see the peer and its connection state
    And it has no shared folders

  Scenario: Initiate pairing and share an existing folder
    Given I have added a peer by its device ID
    When I browse to an existing folder and select that peer and send only
    Then I review the resolved path, direction and recipients before saving
    And the peer must accept the folder on their device

  Scenario: Decline an invitation
    When I dismiss a device or folder request
    Then no device or folder is added
    And the other device can request again

  Scenario: Accept into a non-empty directory
    Given a paired device offers a folder
    When I choose an existing destination with files
    Then the review warns about merging and shows the entry count
    And receive only and 30 days of trash can retention are selected by default
    And nothing changes until I confirm

  Scenario: New offer for a folder I already sync
    Given a second device offers the same folder ID
    When I approve the new share
    Then the folder keeps its path, existing peers and versioning policy

  Scenario Outline: Store earlier versions of incoming changes
    When I save the <policy> policy with <limit>
    Then the daemon uses <rule> for remote replacements and deletions
    Examples:
      | policy    | limit             | rule                       |
      | off       | no limits         | no archive                 |
      | trash can | 30 days           | last copy for 30 days      |
      | simple    | 5 copies, 90 days | both count and age limits  |
      | staggered | 365 days          | thinning over a year       |

  Scenario: Pause, resume and stop sharing
    Given a folder is shared with two peers
    When I pause and resume the folder
    Then its shares are preserved
    When I remove one peer after reviewing affected folders
    Then the other peer remains
    When I remove the folder
    Then the local files remain on disk

  Scenario: Refuse unsafe paths
    When I choose a parent path, a symbolic link or a nested sync folder
    Then the daemon receives no new configuration

  Scenario: Another owner saves first
    Given I am editing a shared folder
    When another owner pauses it before I save
    Then my save is refused and my draft stays available for comparison

  Scenario: An agent requests closure during an edit
    When an agent asks to close the pane with a draft open
    Then my draft stays open and no folder data reaches the agent

  Scenario: Session access is not owner access
    Given I am not a Pi owner
    When I open the pane
    Then I cannot list paths, inspect devices or change synchronisation

  Scenario: Pair across networks without public discovery
    Given I have a trusted peer's ID and reachable TCP address
    When I add that device by ID and address and the peer accepts
    Then we can connect without publishing either device ID

  Scenario: Distinguish sharing from synchronisation
    Given I shared a folder with a connected peer
    Then I see that the peer has not accepted yet
    When the peer accepts and receives all files
    Then the folder shows that peer as up to date

  Scenario: Files arrive during review
    Given I reviewed an empty directory for an incoming folder
    When it gains files before I save
    Then the save is refused and my choices are kept
    And I must review the new entry count before confirming

  Scenario: Navigate directories without selecting one
    Given I have a folder draft
    When I browse to a different directory and dismiss the picker
    Then the destination in the draft does not change
    And choosing Use this directory commits the selection to the draft only

  Scenario: The daemon stops responding during an edit
    Given I have an open preferences draft
    When a daemon check fails
    Then I see the last successful results and my draft
    And saving stays unavailable until a check succeeds
