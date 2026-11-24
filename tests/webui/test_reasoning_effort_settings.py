import json
from unittest.mock import Mock

import httpx
import pytest
from pydantic import ValidationError

from nanobot.config.loader import load_config, save_config
from nanobot.config.schema import Config, ModelPresetConfig, ProviderConfig
from nanobot.providers.reasoning_efforts import DEFAULT_REASONING_EFFORTS, ReasoningEffortCatalog
from nanobot.webui.settings_models import (
    WebUISettingsError,
    model_settings_payload,
    provider_models_payload,
    update_model_configuration,
    update_provider_settings,
)


@pytest.fixture(autouse=True)
def isolated_catalog(monkeypatch):
    monkeypatch.setattr("nanobot.providers.reasoning_efforts.reasoning_catalog", ReasoningEffortCatalog())


def oauth_status(_spec):
    return {"configured": True, "account": None, "expires_at": None, "login_supported": True}


def choices(config, preset="primary", model="test", provider="deepseek", get=None):
    query = {"provider": [provider], "model": [model]}
    if preset is not None:
        query["preset"] = [preset]
    return provider_models_payload(config, query, http_get=get or Mock(side_effect=AssertionError("unexpected discovery")))


@pytest.mark.parametrize("provider_values", [None, [], ["max", "low"]])
@pytest.mark.parametrize("preset_values", [None, [], ["ultra", "none"]])
def test_configured_list_precedence_and_snapshot_agree(provider_values, preset_values):
    config = Config.model_validate({
        "providers": {"deepseek": {"reasoningEfforts": provider_values}},
        "modelPresets": {"primary": {"provider": "deepseek", "model": "test", "reasoningEfforts": preset_values}},
    })
    expected = preset_values or provider_values or list(DEFAULT_REASONING_EFFORTS)
    assert choices(config)["models"] == [{"id": "test", "reasoning_efforts": expected}]
    row = next(row for row in model_settings_payload(config, oauth_status=oauth_status)["model_presets"] if row["name"] == "primary")
    assert row["model_options"]["reasoning_effort"] == {"default": None, "values": expected}
    assert row["reasoning_effort_values"] == expected


@pytest.mark.parametrize("values", ["none", [" "], [1], {"low": True}])
def test_invalid_list_configuration_is_rejected(values):
    with pytest.raises(ValidationError):
        ProviderConfig(reasoning_efforts=values)
    with pytest.raises(ValidationError):
        ModelPresetConfig(model="test", reasoning_efforts=values)
    with pytest.raises(ValidationError):
        ProviderConfig(reasoning_efforts="auto")


def test_config_save_and_webui_edits_preserve_lists_and_default(tmp_path):
    path = tmp_path / "config.json"
    config = Config.model_validate({
        "network": {"proxy": "http://proxy.test"},
        "providers": {
            "deepseek": {"apiKey": "fixture", "reasoningEfforts": [" high ", "none", "high", "Ultra"]},
            "openaiCodex": {"reasoningEfforts": ["low", "max"], "apiKey": "do-not-save"},
            "xaiGrok": {"reasoningEfforts": ["high"]},
            "githubCopilot": {"reasoningEfforts": ["low"]},
        },
        "modelPresets": {
            "primary": {"model": "test", "provider": "deepseek", "reasoningEfforts": "auto", "reasoningEffort": "custom"},
            "manual": {"model": "test", "provider": "deepseek", "reasoningEfforts": ["none"]},
        },
    })
    assert config.providers.deepseek.reasoning_efforts == ["high", "none", "Ultra"]
    update_model_configuration(config, {"name": ["primary"], "new_name": ["renamed"], "reasoning_effort": ["max"]}, oauth_status=oauth_status)
    update_provider_settings(config, {"provider": ["openai_codex"], "use_proxy": ["true"]})
    save_config(config, path)
    payload = json.loads(path.read_text())
    assert payload["providers"]["openaiCodex"] == {"useProxy": True, "reasoningEfforts": ["low", "max"]}
    loaded = load_config(path)
    assert loaded.model_presets["renamed"].reasoning_efforts == "auto"
    assert loaded.model_presets["renamed"].reasoning_effort == "max"
    assert loaded.model_presets["manual"].reasoning_efforts == ["none"]
    assert loaded.providers.github_copilot.reasoning_efforts == ["low"]
    assert loaded.providers.xai_grok.reasoning_efforts == ["high"]


def test_targeted_discovery_preserves_preset_identity_and_draft_overrides():
    config = Config.model_validate({
        "providers": {"deepseek": {"apiKey": "fixture", "reasoningEfforts": ["low", "high"]}},
        "modelPresets": {
            "primary": {"provider": "deepseek", "model": "test", "reasoningEfforts": "auto", "reasoningEffort": "custom"},
            "manual": {"provider": "deepseek", "model": "test", "reasoningEfforts": ["none"]},
        },
    })
    before = config.model_dump()
    get = Mock(return_value=httpx.Response(200, json={"data": [
        {"id": "test", "effort": {"supported_levels": ["low", "max"], "default_level": "max"}},
        {"id": "draft", "effort": {"supported_levels": ["high"]}},
    ]}, request=httpx.Request("GET", "https://api.deepseek.com/models")))
    assert choices(config, get=get)["models"][0]["reasoning_efforts"] == ["none", "low", "max", "custom"]
    assert choices(config, "manual")["models"][0]["reasoning_efforts"] == ["none"]
    assert choices(config, model="draft", get=get)["models"][0]["reasoning_efforts"] == ["none", "high", "custom"]
    assert choices(config, preset=None, model="unknown")["models"][0]["reasoning_efforts"] == ["low", "high"]
    assert choices(config, provider="auto", get=get)["models"][0]["reasoning_efforts"] == ["none", "low", "max", "custom"]
    rows = model_settings_payload(config, oauth_status=oauth_status)["model_presets"]
    row = next(row for row in rows if row["name"] == "primary")
    assert row["reasoning_effort"] == "custom"
    assert row["reasoning_effort_values"] == ["none", "low", "max", "custom"]
    assert config.model_dump() == before
    get.assert_called_once()


@pytest.mark.parametrize("provider", ["openai", "openai_codex", "xai_grok", "github_copilot", "tenant"])
def test_other_provider_auto_uses_configuration_without_discovery(provider):
    config = Config.model_validate({
        "providers": {provider: {"apiBase": "https://catalog.test", "reasoningEfforts": ["none", "max"]}},
        "modelPresets": {"primary": {"provider": provider, "model": "test", "reasoningEfforts": "auto"}},
    })
    assert choices(config, provider=provider)["models"][0]["reasoning_efforts"] == ["none", "max"]


def test_openrouter_namespaced_ids_and_current_config_fallback():
    config = Config.model_validate({
        "providers": {"openrouter": {"reasoningEfforts": ["none", "max"]}},
        "modelPresets": {"primary": {"provider": "openrouter", "model": "openrouter/auto", "reasoningEfforts": "auto"}},
    })
    get = Mock(return_value=httpx.Response(200, json={"data": [
        {"id": "openrouter/auto", "reasoning": {"supported_efforts": None, "mandatory": True}},
    ]}, request=httpx.Request("GET", "https://openrouter.ai/api/v1/models")))
    assert choices(config, model="openrouter/auto", provider="openrouter", get=get)["models"][0]["reasoning_efforts"] == ["max"]
    config.providers.openrouter.reasoning_efforts = ["high", "low"]
    assert choices(config, model="openrouter/auto", provider="openrouter", get=get)["models"][0]["reasoning_efforts"] == ["high", "low"]
    get.assert_called_once()


def test_persistent_reasoning_disables_effort_choices_in_both_settings_reads():
    config = Config.model_validate({
        "providers": {"openai": {"extraBody": {"reasoning": {"experimental": {"persistent": {"deadline": "24h"}}}}}},
        "modelPresets": {"primary": {"provider": "openai", "model": "gpt-6.3-astra", "reasoningEfforts": ["max"]}},
    })
    assert choices(config, provider="openai", model="gpt-6.3-astra")["models"][0]["reasoning_efforts"] == []
    rows = model_settings_payload(config, oauth_status=oauth_status)["model_presets"]
    assert next(row for row in rows if row["name"] == "primary")["reasoning_effort_values"] == []


def test_invalid_preset_does_not_silently_use_another_list():
    with pytest.raises(WebUISettingsError, match="unknown model configuration"):
        choices(Config(), preset="deleted")
    with pytest.raises(WebUISettingsError, match="model is required"):
        choices(Config(), model="")


def test_auto_provider_draft_without_a_connection_uses_global_choices():
    payload = choices(Config(), preset=None, model="new-model", provider="auto")
    assert payload["models"] == [{"id": "new-model", "reasoning_efforts": list(DEFAULT_REASONING_EFFORTS)}]
