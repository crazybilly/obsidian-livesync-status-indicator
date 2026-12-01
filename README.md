# Obsidian Livesync Status Indicator

A simplified status indicator for Obsidian's self-hosted livesync.

## Summary

This is an add-on for [Obsidian's Self-hosted LiveSync](https://community.obsidian.md/plugins/obsidian-livesync) - it replaces the standard, very verbose, on-screen notifications with an icon in the status bar (or in the lower left hand corner on mobile). 

Note that without installing Self-hosted LiveSync, this plugin does nothing.

## Status Indicators

The icon has 6 statuses:

| Icon | State | Meaning |
|:----:|-------|---------|
| <img src="docs/icons/ok.svg" width="24" height="24" alt="OK"> | **Synced** | All changes synchronized |
| <img src="docs/icons/syncing.svg" width="24" height="24" alt="Syncing"> | **Syncing** | Currently synchronizing |
| <img src="docs/icons/push-pending.svg" width="24" height="24" alt="Push Pending"> | **Push Pending** | Local changes waiting to sync |
| <img src="docs/icons/pull-pending.svg" width="24" height="24" alt="Pull Pending"> | **Pull Pending** | Remote changes available |
| <img src="docs/icons/unreachable.svg" width="24" height="24" alt="Unreachable"> | **Unreachable** | Cannot reach server |
| <img src="docs/icons/error.svg" width="24" height="24" alt="Error"> | **Error** | Sync error |
| <img src="docs/icons/unknown.svg" width="24" height="24" alt="Unknown"> | **Unknown** | Checking sync status |


Not gonna lie, this whole project was pretty much entirely vibe-coded.


## To Do
- [x] test on mobile standard
- [x] test on mobile eink
- [x] test error statuses
- [ ] test Pending (new device? huge test vault?)


