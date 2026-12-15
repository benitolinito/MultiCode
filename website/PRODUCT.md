# MultiCode website

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Developers pairing, reviewing changes, investigating a bug, or onboarding a teammate. A host has a checkout and an authenticated coding agent. Teammates may have neither.

## Product Purpose

MultiCode lets multiple people direct one coding agent live. A room shares an ordered prompt queue, streamed activity, questions and changes. The host assigns roles. The host and reviewers can approve commands and edits.

## Operating Context

People can use VS Code, Cursor, Windsurf or a terminal. VS Code users install MultiCode from the Visual Studio Marketplace. Cursor and Windsurf users can find it on Open VSX. Everyone needs Node.js 22.5 or later. The host needs a clean Git checkout and a signed-in Codex CLI or Claude Code CLI. Claude Code support is experimental. The host's plan or API account covers usage. Room contents are end-to-end encrypted. Participants with an invite can see shared content.

## Capabilities and Constraints

The public website is static HTML, CSS and JavaScript. GitHub Pages publishes the entry point, stylesheet, script and assets under /MultiCode/. Keep the site independent of editor and relay services. It can illustrate a session locally without accessing a real room.

## Evidence on Hand

The repository README documents requirements, installation, permissions, the relay and Git behavior. The project is MIT licensed. The interlocking brackets in assets/multicode-mark.svg are the project mark. The demo uses example messages. The Quickstart illustration shows possible combinations of tools in a room. The [Open VSX listing](https://open-vsx.org/extension/benitolinito/multicode) supports the 100+ download milestone in the Cursor and Windsurf guide. It counts downloads, which can include updates. No customer endorsements are supplied.

## Brand Commitments

Use MultiCode’s color scheme. The project mark pairs blue (#155EEF) and ink (#111827). The site supports both light and dark themes. The theme should remain legible in either setting.
