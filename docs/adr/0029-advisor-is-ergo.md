# ADR 0029: The OpenRouter advisor is Ergo 1.0 at medium effort

Status: accepted (2026-12-09)

## Context

The advisor role was `~openai/gpt-sol-latest` at high effort, and Sol's ZDR endpoint is a standing risk. A blind two-judge
spike (Opus 5.5 and GPT Astra, 8 prompts, 2 samples, 2 shuffled passes) scored the candidates 1-5 overall.

## Decision

- The core's OpenRouter `advisor` pick is `amazon/ergo-1.0` at `medium` (sent as `reasoning.effort`). Ergo medium scored
  4.83 against Sol high at 4.84, kept every answer within the 400-word cap (16 of 16), and cost less per call ($0.0067
  against $0.0078). Ergo at its default effort scored 4.81; GLM 5.4 scored 3.6-3.7.
- Other providers keep their own advisor picks; an instance can still override the role with `model_picks`.

## Consequences

- Ergo is billed at OpenRouter's listed price, so the gateway prices and accepts it like any listed model.

## Supersedes

The advisor pick in ADR 0015's OpenRouter defaults (Sol at high).
