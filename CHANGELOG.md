# Changelog

All notable changes to codeviz are recorded in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.1.0] - 2026-12-02

This is the first versioned release. Earlier changes are in the Git history.

### Added

- The top bar and the browser tab title show the project name, so several open viewers are easy to tell apart. For a linked Git worktree, the worktree folder name follows the repository name. The payload carries this in the new `projectName` and `projectWorktree` fields, which never hold an absolute path.
