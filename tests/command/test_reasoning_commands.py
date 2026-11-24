from unittest.mock import AsyncMock, MagicMock, Mock

import httpx
import pytest

from nanobot.agent.context import ContextBuilder
from nanobot.agent.loop import AgentLoop
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.command.application import build_help_text, builtin_command_palette
from nanobot.config.schema import Config
from nanobot.providers.model_options import ModelOptions
from nanobot.providers.reasoning_efforts import ReasoningEffortCatalog
from nanobot.session.manager import SessionManager
from nanobot.session.model_selection import SESSION_MODEL_KEYS, SessionModelPreset
from nanobot.webui.settings_models import model_settings_payload


@pytest.fixture
async def reasoning_loop(tmp_path, monkeypatch):
    config = Config.model_validate({
        "agents": {"defaults": {"workspace": str(tmp_path), "model": "test", "provider": "deepseek", "reasoningEffort": "xhigh"}},
        "providers": {
            "deepseek": {"apiKey": "fixture", "reasoningEfforts": ["none", "low", "high"]},
            "openai": {"apiKey": "fixture"},
        },
        "modelPresets": {
            "deep": {"model": "test", "provider": "deepseek", "reasoningEfforts": "auto", "reasoningEffort": "custom"},
            "persistent": {
                "provider": "openai", "model": "gpt-6.3-astra",
                "extraBody": {"reasoning": {"experimental": {"persistent": {"deadline": "24h"}}}},
            },
        },
    })
    provider = MagicMock()
    provider.get_default_model.return_value = "test"
    provider.generation = config.resolve_default_preset().to_generation_settings()
    provider.aclose = AsyncMock()
    loop = AgentLoop.from_config(
        config, provider=provider, context_builder=ContextBuilder(config.workspace_path),
        tool_registry=ToolRegistry(),
    )
    monkeypatch.setattr("nanobot.providers.reasoning_efforts.reasoning_catalog", ReasoningEffortCatalog())
    yield loop, config
    await loop.runtime_resolver.aclose()
    await loop.sessions.state.aclose()


async def command(loop, text, key="cli:direct"):
    result = await loop.process_direct(text, session_key=key)
    assert result is not None
    return result.content


async def test_lists_configured_choices_and_includes_default_without_discovery(reasoning_loop, monkeypatch):
    loop, config = reasoning_loop
    get = Mock(side_effect=AssertionError("manual choices must not discover"))
    monkeypatch.setattr(httpx, "get", get)
    before = config.model_dump()
    text = await command(loop, "/lre")
    assert "Reasoning effort: `xhigh`" in text
    assert "Available levels: `none`, `low`, `high`, `xhigh`" in text
    assert config.model_dump() == before
    get.assert_not_called()


@pytest.mark.parametrize("level", ["high", "none", "vendor-custom"])
async def test_change_is_persisted_for_only_this_session_and_reset_preserves_fast_mode(reasoning_loop, level):
    loop, config = reasoning_loop
    await command(loop, "/model deep")
    await loop.sessions.state.update_metadata(
        "cli:direct", SessionModelPreset("deep", ModelOptions("low", True)).metadata_update(), remove=SESSION_MODEL_KEYS,
    )
    before = config.model_dump()
    old_runtime = await loop.runtime_for_session(await loop.sessions.state.get("cli:direct"))
    assert f"Reasoning effort set to `{level}`." in await command(loop, f"/cre {level}")
    session = await loop.sessions.state.get("cli:direct")
    assert SessionModelPreset.from_metadata(session.metadata) == SessionModelPreset("deep", ModelOptions(level, True))
    runtime = await loop.runtime_for_session(session)
    assert runtime.generation.reasoning_effort == level
    assert old_runtime.generation.reasoning_effort == "low"
    other = await loop.runtime_for_session(await loop.sessions.state.get("cli:other"))
    assert other.generation.reasoning_effort == "xhigh"
    fresh = SessionManager(loop.workspace)
    assert SessionModelPreset.from_metadata(fresh.get_or_create("cli:direct").metadata).overrides == ModelOptions(level, True)
    assert "preset default" in await command(loop, "/cre default")
    session = await loop.sessions.state.get("cli:direct")
    assert SessionModelPreset.from_metadata(session.metadata) == SessionModelPreset("deep", ModelOptions(None, True))
    assert (await loop.runtime_for_session(session)).generation.reasoning_effort == "custom"
    assert config.model_dump() == before


async def test_persistent_reasoning_disallows_effort_overrides_but_allows_reset(reasoning_loop):
    loop, _ = reasoning_loop
    await command(loop, "/model persistent")
    assert "persistent reasoning" in await command(loop, "/cre high")
    session = await loop.sessions.state.get("cli:direct")
    assert SessionModelPreset.from_metadata(session.metadata).overrides.reasoning_effort is None
    assert "persistent reasoning" in await command(loop, "/lre")
    assert "preset default" in await command(loop, "/cre default")


async def test_invalid_change_keeps_the_current_selection(reasoning_loop):
    loop, _ = reasoning_loop
    await command(loop, "/cre high")
    assert "Usage: /cre" in await command(loop, "/cre")
    assert "Could not change reasoning effort" in await command(loop, "/cre " + "a" * 257)
    session = await loop.sessions.state.get("cli:direct")
    assert SessionModelPreset.from_metadata(session.metadata).overrides.reasoning_effort == "high"
    await loop.sessions.state.update_metadata("cli:direct", SessionModelPreset("removed").metadata_update(), remove=SESSION_MODEL_KEYS)
    assert "not found" in await command(loop, "/cre low")
    session = await loop.sessions.state.get("cli:direct")
    assert SessionModelPreset.from_metadata(session.metadata).base_preset == "removed"


async def test_auto_discovery_and_webui_share_the_same_choices(reasoning_loop, monkeypatch):
    loop, config = reasoning_loop
    await command(loop, "/model deep")
    get = Mock(return_value=httpx.Response(200, json={"data": [
        {"id": "test", "effort": {"supported_levels": ["low", "max"]}},
    ]}, request=httpx.Request("GET", "https://api.deepseek.com/models")))
    monkeypatch.setattr(httpx, "get", get)
    assert "Available levels: `none`, `low`, `max`, `custom`" in await command(loop, "/lre")
    rows = model_settings_payload(config, oauth_status=lambda _spec: {
        "configured": False, "account": None, "expires_at": None, "login_supported": True,
    })["model_presets"]
    assert next(row for row in rows if row["name"] == "deep")["reasoning_effort_values"] == ["none", "low", "max", "custom"]
    get.assert_called_once()


def test_commands_are_available_in_help_and_palette():
    palette = {row["command"]: row for row in builtin_command_palette()}
    assert palette["/lre"]["lifecycle"] == "side_channel"
    assert palette["/cre"]["accepts_args"] is True
    assert "/cre <level>" in build_help_text()
    assert "/lre" in build_help_text()
