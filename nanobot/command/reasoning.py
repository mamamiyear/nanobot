"""Session reasoning commands share model choices with the settings API."""

from __future__ import annotations

import asyncio
from dataclasses import replace
from typing import Any

import httpx

from nanobot.bus.events import OutboundMessage
from nanobot.bus.outbound_events import ReasoningEffortChangedEvent, SideChannelReplyEvent
from nanobot.command.router import CommandContext
from nanobot.providers.model_options import ModelOptions
from nanobot.session.model_selection import SESSION_MODEL_KEYS, SessionModelPreset

_PERSISTENT_NOTICE = "Leave reasoning effort unset when using persistent reasoning. Use `/cre default` to reset it."


def _reply(
    ctx: CommandContext, content: str, *, event: SideChannelReplyEvent | None = None,
) -> OutboundMessage:
    return OutboundMessage(
        channel=ctx.msg.channel, chat_id=ctx.msg.chat_id, content=content,
        event=event or SideChannelReplyEvent(),
        metadata={**dict(ctx.msg.metadata or {}), "render_as": "text"},
    )


async def cmd_lre(ctx: CommandContext) -> OutboundMessage:
    session = ctx.session or await ctx.loop.sessions.state.get(ctx.key)
    try:
        runtime = await ctx.loop.runtime_for_session(session, recover_removed=False)
    except (KeyError, ValueError) as exc:
        return _reply(ctx, f"Current selection error: {exc}\n- Switch with `/model <preset>`.")
    if runtime.reasoning_efforts.persistent:
        return _reply(ctx, _PERSISTENT_NOTICE)
    result = await asyncio.to_thread(runtime.reasoning_efforts.resolve, runtime.model, http_get=httpx.get)
    current = runtime.generation.reasoning_effort
    levels = ", ".join(f"`{value}`" for value in result.values)
    return _reply(ctx, "\n".join([
        f"- Current model: `{runtime.model}`",
        f"- Reasoning effort: `{current}`" if current is not None else "- Reasoning effort: provider default",
        f"- Available levels: {levels}",
        "- Use `/cre <level>` to switch, or `/cre default` to follow the preset.",
    ]))


async def cmd_cre(ctx: CommandContext) -> OutboundMessage:
    value = ctx.args.strip()
    if not value:
        return _reply(ctx, "Usage: /cre <level|default>")
    effort = None if value.lower() == "default" else value
    session = ctx.session or await ctx.loop.sessions.state.get(ctx.key)
    try:
        ModelOptions.parse({"reasoning_effort": effort})
        runtime = await ctx.loop.runtime_for_session(session, recover_removed=False)
    except (KeyError, ValueError) as exc:
        return _reply(ctx, f"Could not change reasoning effort: {exc}")
    if effort is not None and runtime.reasoning_efforts.persistent:
        return _reply(ctx, _PERSISTENT_NOTICE)

    def change(metadata: dict[str, Any]) -> None:
        selection = SessionModelPreset.from_metadata(metadata)
        updated = replace(selection, overrides=replace(selection.overrides, reasoning_effort=effort))
        for key in SESSION_MODEL_KEYS:
            metadata.pop(key, None)
        metadata.update(updated.metadata_update())

    await ctx.loop.sessions.state.mutate_metadata(ctx.key, change, expected_generation=session.generation)
    content = (
        f"Reasoning effort set to `{effort}`."
        if effort is not None else "Reasoning effort now follows the preset default."
    )
    return _reply(
        ctx, f"{content}\n- Scope: current session",
        event=ReasoningEffortChangedEvent(reasoning_effort=effort),
    )
