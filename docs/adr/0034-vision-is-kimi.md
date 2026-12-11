# ADR 0034: The OpenRouter vision role is Kimi Pro at high effort

Status: accepted (2026-12-11)

## Context

The vision role (screenshots for the UI Reviewer and the design module) was `~openai/gpt-sol-latest`. Sol no longer
serves us under zero data retention: OpenRouter routed the alias to an older Sol that refused calls, and the release
proof failed on that route. Ergo, the advisor (ADR 0030), reads text only, so it cannot take this role.

## Decision

- The core's OpenRouter `vision` pick is `~moonshotai/kimi-pro-latest` (Kimi K3.1 Pro today) at `high`: an open model
  that reads images and is served by many ZDR providers (owner, 2026-12-11). Kimi takes max, high, low or none, not medium.
- An instance can still override the role with `model_picks`.
