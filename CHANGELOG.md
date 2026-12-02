# Changelog

All notable changes to codeviz are recorded in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.2.0] - 2026-12-02

### Added

- In the dependency graph's edge inspector, each imported class or function opens its source in the popup, or its diff when it changed. A name that a package re-exports, by name or with `*`, opens in the module that defines it. Constants and names from outside the project stay plain text.
- Each module path in the edge inspector selects that module in the graph.

### Changed

- Imported names in an aggregate edge show as tags instead of one line of text. Six show per import, and a `+N more` button shows the rest.

## [0.1.0] - 2026-12-02

This is the first versioned release. Earlier changes are in the Git history.

### Added

- The top bar and the browser tab title show the project name, so several open viewers are easy to tell apart. For a linked Git worktree, the worktree folder name follows the repository name. The payload carries this in the new `projectName` and `projectWorktree` fields, which never hold an absolute path.
