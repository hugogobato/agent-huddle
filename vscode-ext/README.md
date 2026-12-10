# Agent Huddle helper

Small VS Code extension that goes with the Agent Huddle desktop HUD. The HUD can't click tabs inside VS Code, so it leaves request files in `~/.agent-huddle/commands/`, and this extension carries them out for Claude Code, Codex CLI, and Antigravity (`agy`) sessions:

- **Jump (↗):** focuses the session's integrated terminal, or opens its Claude chat tab.
- **Close (×):** closes that integrated terminal, or that Claude chat tab (it only ever closes Claude chat tabs).

It only acts in the window that owns the terminal or has the session's folder open, and it never types anything.
