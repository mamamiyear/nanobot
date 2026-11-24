from concurrent.futures import ThreadPoolExecutor
from threading import Event
from unittest.mock import MagicMock, Mock

import httpx
import pytest

from nanobot.agent.model_runtime import ModelRuntimeResolver
from nanobot.config.schema import Config, ProviderConfig
from nanobot.providers import factory
from nanobot.providers.reasoning_efforts import (
    DEFAULT_REASONING_EFFORTS,
    ReasoningConnection,
    ReasoningEffortCatalog,
    parse_reasoning_catalog,
)
from nanobot.utils.llm_runtime import runtime_from_provider_snapshot


def connection(provider="deepseek", **updates):
    return ReasoningConnection(provider, "https://catalog.test/v1", ProviderConfig(api_key="fixture", **updates), None)


def response(provider="deepseek", values=None, *, model="test", **metadata):
    field, levels = ("effort", "supported_levels") if provider == "deepseek" else ("reasoning", "supported_efforts")
    return httpx.Response(200, json={"data": [{
        "id": model, field: {levels: values, **metadata},
    }]}, request=httpx.Request("GET", "https://catalog.test/v1/models"))


@pytest.mark.parametrize("configured", [True, False])
@pytest.mark.parametrize("level", ["provider", "preset"])
def test_runtime_refreshes_choices_after_configuration_changes(monkeypatch, configured, level):
    config = Config.model_validate({
        "agents": {"defaults": {"modelPreset": "test"}},
        "modelPresets": {"test": {"provider": "deepseek", "model": "test", "reasoningEffort": "custom"}},
        "providers": {"deepseek": {"apiKey": "fixture" if configured else ""}},
    })
    owner = config.providers.deepseek if level == "provider" else config.model_presets["test"]
    owner.reasoning_efforts = ["low"]
    provider = MagicMock(generation=config.resolve_preset().to_generation_settings())
    monkeypatch.setattr(factory, "make_provider", lambda *_args, **_kwargs: provider)

    def load():
        return factory.build_provider_snapshot(config) if configured else factory.build_unconfigured_provider_snapshot(config, "missing API key")

    original = runtime_from_provider_snapshot(load())
    resolver = ModelRuntimeResolver(original, provider_snapshot_loader=load)
    assert original.reasoning_efforts.resolve(original.model).values == ("low", "custom")
    owner.reasoning_efforts = ["high"]
    resolver.invalidate()
    updated = resolver.admit()
    assert updated.reasoning_efforts.resolve(updated.model).values == ("high", "custom")
    assert original.reasoning_efforts.resolve(original.model).values == ("low", "custom")


def test_discovery_normalizes_vendor_order_and_off_capabilities():
    catalog = ReasoningEffortCatalog()
    direct = catalog.get(connection(), "test", DEFAULT_REASONING_EFFORTS,
                         http_get=Mock(return_value=response(values=[" low ", "high", "max", "max"])))
    assert direct.values == ("none", "low", "high", "max")
    routed = catalog.get(connection("openrouter"), "test", DEFAULT_REASONING_EFFORTS,
                         http_get=Mock(return_value=response("openrouter", ["xhigh", "high", "none"])))
    assert routed.values == ("none", "high", "xhigh")
    mandatory = catalog.get(connection("openrouter"), "test", DEFAULT_REASONING_EFFORTS, refresh=True,
                           http_get=Mock(return_value=response("openrouter", ["high", "none"], mandatory=True)))
    assert mandatory.values == ("high",)


def test_unrestricted_openrouter_uses_current_configuration_and_mandatory_constraint():
    catalog = ReasoningEffortCatalog()
    get = Mock(return_value=response("openrouter", None, mandatory=True))
    result = catalog.get(connection("openrouter"), "test", ("none", "ultra", "low"), http_get=get)
    assert result.values == ("ultra", "low")
    assert catalog.snapshot(connection("openrouter"), "test", ("none",)).values == ()
    assert catalog.snapshot(connection("openrouter"), "test", ("high",)).values == ("high",)
    get.assert_called_once()


def test_mandatory_constraint_survives_incomplete_catalog_refresh():
    catalog = ReasoningEffortCatalog()
    get = Mock(return_value=response("openrouter", ["high", "none"], mandatory=True))
    assert catalog.get(connection("openrouter"), "test", DEFAULT_REASONING_EFFORTS, http_get=get).values == ("high",)
    get.return_value = httpx.Response(200, json={"data": [{"id": "test"}]},
                                     request=httpx.Request("GET", "https://catalog.test"))
    assert catalog.get(connection("openrouter"), "test", DEFAULT_REASONING_EFFORTS, http_get=get, refresh=True).values == ("high",)
    get.return_value = response("openrouter", [], mandatory=False)
    assert catalog.get(connection("openrouter"), "test", DEFAULT_REASONING_EFFORTS, http_get=get, refresh=True).values == ("none", "high")


@pytest.mark.parametrize("bad_response", [
    httpx.TimeoutException("timed out"),
    httpx.InvalidURL("invalid catalog URL"),
    httpx.Response(401, request=httpx.Request("GET", "https://catalog.test")),
    httpx.Response(200, content=b"invalid", request=httpx.Request("GET", "https://catalog.test")),
    httpx.Response(200, json={"data": []}, request=httpx.Request("GET", "https://catalog.test")),
    response(values=[]),
    httpx.Response(200, json={"data": [{"id": "test"}]}, request=httpx.Request("GET", "https://catalog.test")),
])
def test_failed_or_empty_refresh_retains_success_then_expires(bad_response):
    clock = [100.0]
    catalog = ReasoningEffortCatalog(clock=lambda: clock[0])
    get = Mock(return_value=response(values=["high", "max"]))
    assert catalog.get(connection(), "test", ("low",), http_get=get).source == "remote"
    clock[0] += 299
    assert catalog.get(connection(), "test", ("low",), http_get=get).values == ("none", "high", "max")
    assert get.call_count == 1
    clock[0] += 1
    if isinstance(bad_response, Exception):
        get.side_effect = bad_response
    else:
        get.return_value = bad_response
    assert catalog.get(connection(), "test", ("low",), http_get=get).values == ("none", "high", "max")
    assert get.call_count == 2
    clock[0] += 29
    catalog.get(connection(), "test", ("low",), http_get=get)
    assert get.call_count == 2
    clock[0] += 1
    catalog.get(connection(), "test", ("low",), http_get=get)
    assert get.call_count == 3
    clock[0] = 86500
    assert catalog.get(connection(), "test", ("low",), http_get=get).values == ("low",)
    assert catalog.snapshot(connection(), "test", DEFAULT_REASONING_EFFORTS).values == DEFAULT_REASONING_EFFORTS


def test_refresh_bypasses_failure_backoff_and_restart_discards_cache():
    catalog = ReasoningEffortCatalog()
    get = Mock(side_effect=httpx.ConnectError("offline"))
    assert catalog.get(connection(), "test", ("low",), http_get=get).values == ("low",)
    get.side_effect = None
    get.return_value = response(values=["max"])
    assert catalog.get(connection(), "test", ("high",), http_get=get).values == ("high",)
    assert get.call_count == 1
    assert catalog.get(connection(), "test", ("high",), http_get=get, refresh=True).values == ("none", "max")
    assert ReasoningEffortCatalog().snapshot(connection(), "test", ("high",)).values == ("high",)


def test_connection_isolation_and_get_request_settings():
    catalog = ReasoningEffortCatalog()
    provider = ProviderConfig(api_key="fixture", extra_headers={"X-Route": "private"}, extra_query={"tenant": "one"},
                              extra_body={"model": "never-send"})
    direct = ReasoningConnection("deepseek", "https://custom.test/v1/", provider, "http://proxy.test")
    get = Mock(return_value=response(values=["max"]))
    catalog.get(direct, "test", DEFAULT_REASONING_EFFORTS, http_get=get)
    get.assert_called_once_with("https://custom.test/v1/models", headers={
        "accept": "application/json", "authorization": "Bearer fixture", "x-route": "private",
    }, params={"tenant": "one"}, timeout=10.0, follow_redirects=False, proxy="http://proxy.test", trust_env=False)
    for changed in (
        ReasoningConnection("deepseek", "https://other.test", provider, direct.proxy),
        ReasoningConnection("deepseek", direct.api_base, provider.model_copy(update={"api_key": "new"}), direct.proxy),
        ReasoningConnection("deepseek", direct.api_base, provider, None),
    ):
        assert catalog.snapshot(changed, "test", ("low",)).values == ("low",)


def test_catalog_merges_concurrent_model_requests():
    started, release = Event(), Event()
    catalog = ReasoningEffortCatalog()
    def fetch(*_args, **_kwargs):
        started.set()
        assert release.wait(5)
        return httpx.Response(200, json={"data": [
            {"id": model, "effort": {"supported_levels": [level]}} for model, level in [("one", "low"), ("two", "high")]
        ]}, request=httpx.Request("GET", "https://catalog.test"))
    get = Mock(side_effect=fetch)
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(catalog.get, connection(), "one", DEFAULT_REASONING_EFFORTS, http_get=get)
        assert started.wait(5)
        second = pool.submit(catalog.get, connection(), "two", DEFAULT_REASONING_EFFORTS, http_get=get)
        release.set()
        assert first.result().values == ("none", "low")
        assert second.result().values == ("none", "high")
    get.assert_called_once()


def test_openrouter_model_ids_keep_the_author_namespace():
    body = {"data": [{"id": "openrouter/auto", "reasoning": {"supported_efforts": ["high", "low"]}}]}
    assert parse_reasoning_catalog("openrouter", body)["openrouter/auto"].values == ("low", "high")
