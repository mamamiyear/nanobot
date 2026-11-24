"""Advisory reasoning choices, independent of generation settings and wire adapters."""

from __future__ import annotations

import hashlib
import json
import threading
import time
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Literal, cast

import httpx

from nanobot.providers.registry import find_by_name

if TYPE_CHECKING:
    from nanobot.config.schema import Config, ModelPresetConfig, ProviderConfig

DEFAULT_REASONING_EFFORTS = ("none", "low", "medium", "high")
HttpGet = Callable[..., httpx.Response]


def configured_efforts(provider: ProviderConfig | None, preset: list[str] | str | None) -> tuple[str, ...]:
    if isinstance(preset, list) and preset:
        return tuple(preset)
    return tuple(provider.reasoning_efforts) if provider and provider.reasoning_efforts else DEFAULT_REASONING_EFFORTS


@dataclass(frozen=True)
class EffortCapabilities:
    # None means all gateway efforts are accepted; () means no usable enumeration.
    values: tuple[str, ...] | None
    mandatory: bool | None = None


def parse_reasoning_catalog(provider: str, body: object) -> dict[str, EffortCapabilities]:
    data = cast(dict[str, object], body).get("data") if isinstance(body, dict) else None
    if not isinstance(data, list):
        raise ValueError("model catalog must contain a data array")
    result: dict[str, EffortCapabilities] = {}
    for item in cast(list[object], data):
        if not isinstance(item, dict):
            continue
        row = cast(dict[str, object], item)
        model = row.get("id")
        if not isinstance(model, str) or not model:
            continue
        raw = row.get("effort" if provider == "deepseek" else "reasoning")
        metadata = cast(dict[str, object], raw) if isinstance(raw, dict) else {}
        key = "supported_levels" if provider == "deepseek" else "supported_efforts"
        raw_mandatory = metadata.get("mandatory") if provider == "openrouter" else None
        mandatory = raw_mandatory if isinstance(raw_mandatory, bool) else None
        if provider == "openrouter" and key in metadata and metadata[key] is None:
            result[model] = EffortCapabilities(None, mandatory)
            continue
        raw_values = metadata.get(key)
        values = tuple(dict.fromkeys(
            value.strip() for value in cast(list[object], raw_values)
            if isinstance(value, str) and value.strip()
        )) if isinstance(raw_values, list) else ()
        if values:
            values = tuple(dict.fromkeys(("none", *values))) if provider == "deepseek" else values[::-1]
        result[model] = EffortCapabilities(values, mandatory)
    return result


@dataclass(frozen=True)
class EffortResult:
    values: tuple[str, ...]
    source: Literal["remote", "cache", "stale", "fallback"]


@dataclass
class _Entry:
    successes: dict[str, tuple[EffortCapabilities, float]] = field(default_factory=dict)
    observed: dict[str, tuple[bool, float]] = field(default_factory=dict)
    fresh_until: float = 0
    retry_at: float = 0


@dataclass(frozen=True)
class ReasoningConnection:
    provider: str
    api_base: str
    config: ProviderConfig
    proxy: str | None

    def headers(self) -> dict[str, str]:
        headers = httpx.Headers({"Accept": "application/json"})
        if self.config.api_key:
            headers["Authorization"] = f"Bearer {self.config.api_key}"
        headers.update(self.config.extra_headers or {})
        return dict(headers)

    def key(self) -> str:
        # Credentials only contribute a digest; neither keys nor errors expose them.
        identity = [self.provider, self.api_base.rstrip("/"), self.headers(), self.config.extra_query, self.proxy]
        return hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()


class ReasoningEffortCatalog:
    """Bounded process cache; successful per-model capabilities survive failed refreshes."""

    def __init__(
        self, *, clock: Callable[[], float] = time.monotonic, fresh_ttl: float = 300,
        stale_ttl: float = 86400, failure_ttl: float = 30, max_entries: int = 8,
    ) -> None:
        self._clock = clock
        self._fresh_ttl = fresh_ttl
        self._stale_ttl = stale_ttl
        self._failure_ttl = failure_ttl
        self._max_entries = max_entries
        self._entries: OrderedDict[str, _Entry] = OrderedDict()
        self._inflight: set[str] = set()
        self._condition = threading.Condition()

    def _result(self, entry: _Entry | None, model: str, fallback: tuple[str, ...]) -> EffortResult:
        now = self._clock()
        values = fallback
        source: Literal["cache", "stale", "fallback"] = "fallback"
        mandatory = False
        if entry is not None:
            success = entry.successes.get(model)
            if success is not None and now - success[1] < self._stale_ttl:
                values = fallback if success[0].values is None else success[0].values
                source = "cache" if now - success[1] < self._fresh_ttl else "stale"
                mandatory = success[0].mandatory
            observed = entry.observed.get(model)
            if observed is not None and now - observed[1] < self._stale_ttl:
                mandatory = observed[0]
        if mandatory:
            values = tuple(value for value in values if value != "none")
        return EffortResult(values, source)

    def snapshot(self, connection: ReasoningConnection, model: str, fallback: tuple[str, ...]) -> EffortResult:
        with self._condition:
            return self._result(self._entries.get(connection.key()), model, fallback)

    def get(
        self, connection: ReasoningConnection, model: str, fallback: tuple[str, ...],
        *, http_get: HttpGet, refresh: bool = False,
    ) -> EffortResult:
        key = connection.key()
        with self._condition:
            entry = self._entries.setdefault(key, _Entry())
            self._entries.move_to_end(key)
            if key in self._inflight:
                while key in self._inflight:
                    self._condition.wait()
                return self._result(entry, model, fallback)
            if not refresh and self._clock() < max(entry.fresh_until, entry.retry_at):
                return self._result(entry, model, fallback)
            self._inflight.add(key)
        try:
            if not connection.api_base:
                raise ValueError("missing model catalog base")
            if connection.provider == "deepseek" and not connection.headers().get("authorization"):
                raise ValueError("missing model catalog credential")
            kwargs: dict[str, Any] = {
                "headers": connection.headers(), "timeout": 10.0, "follow_redirects": False,
            }
            if connection.config.extra_query:
                kwargs["params"] = connection.config.extra_query
            if connection.proxy:
                kwargs.update(proxy=connection.proxy, trust_env=False)
            response = http_get(f"{connection.api_base.rstrip('/')}/models", **kwargs)
            response.raise_for_status()
            capabilities = parse_reasoning_catalog(connection.provider, response.json())
            with self._condition:
                now = self._clock()
                for name, capability in capabilities.items():
                    if capability.mandatory is not None:
                        entry.observed[name] = (capability.mandatory, now)
                    if capability.values is None or capability.values:
                        entry.successes[name] = (capability, now)
                requested = capabilities.get(model)
                usable = requested is not None and (requested.values is None or bool(requested.values))
                entry.fresh_until = now + self._fresh_ttl if usable else 0
                entry.retry_at = 0 if usable else now + self._failure_ttl
                # Prune expired per-model state when a catalog is refreshed.
                entry.successes = {name: value for name, value in entry.successes.items() if now - value[1] < self._stale_ttl}
                entry.observed = {name: value for name, value in entry.observed.items() if now - value[1] < self._stale_ttl}
                result = self._result(entry, model, fallback)
                return EffortResult(result.values, "remote" if usable else result.source)
        except (httpx.HTTPError, httpx.InvalidURL, ValueError):
            with self._condition:
                entry.fresh_until = 0
                entry.retry_at = self._clock() + self._failure_ttl
                return self._result(entry, model, fallback)
        finally:
            with self._condition:
                self._inflight.remove(key)
                for old_key in list(self._entries):
                    if len(self._entries) <= self._max_entries:
                        break
                    if old_key not in self._inflight:
                        del self._entries[old_key]
                self._condition.notify_all()


reasoning_catalog = ReasoningEffortCatalog()


@dataclass(frozen=True)
class ReasoningEffortChoices:
    """Configuration captured with a model; discovery remains an explicit read."""

    values: tuple[str, ...] = DEFAULT_REASONING_EFFORTS
    default: str | None = None
    connection: ReasoningConnection | None = field(default=None, repr=False)
    persistent: bool = False

    @classmethod
    def for_preset(
        cls, preset: ModelPresetConfig, provider: ProviderConfig | None = None,
        connection: ReasoningConnection | None = None,
    ) -> ReasoningEffortChoices:
        from nanobot.providers.request_overrides import apply_request_overrides

        effective = apply_request_overrides(provider, preset)
        reasoning = (effective.extra_body or {}).get("reasoning") if effective else None
        experimental = cast(dict[str, object], reasoning).get("experimental") if isinstance(reasoning, dict) else None
        if isinstance(experimental, dict) and "persistent" in experimental:
            # OpenAI persistent requests must omit effort, even when a preset lists choices.
            return cls(values=(), persistent=True)
        return cls(configured_efforts(provider, preset.reasoning_efforts), preset.reasoning_effort, connection)

    def resolve(
        self, model: str, *, http_get: HttpGet | None = None, refresh: bool = False,
    ) -> EffortResult:
        result = EffortResult(self.values, "fallback")
        if self.connection is not None:
            spec = find_by_name(self.connection.provider)
            assert spec is not None  # Auto connections are built only for registered providers.
            model = spec.request_model_name(model)
            result = (
                reasoning_catalog.snapshot(self.connection, model, self.values)
                if http_get is None else
                reasoning_catalog.get(self.connection, model, self.values, http_get=http_get, refresh=refresh)
            )
        if self.default and self.default not in result.values:
            result = EffortResult((*result.values, self.default), result.source)
        return result


def reasoning_effort_choices(config: Config, preset: ModelPresetConfig) -> ReasoningEffortChoices:
    from nanobot.config.loader import resolve_config_env_vars

    config = resolve_config_env_vars(config)
    preset = resolve_config_env_vars(preset)
    provider = config.get_provider(preset=preset)
    name = config.get_provider_name(preset=preset)
    spec = find_by_name(name) if name else None
    connection = None
    if preset.reasoning_efforts == "auto" and provider is not None and spec is not None and spec.name in {"deepseek", "openrouter"}:
        connection = ReasoningConnection(
            provider=spec.name, api_base=provider.api_base or spec.default_api_base,
            config=provider.model_copy(deep=True), proxy=config.network.resolve_proxy(provider.use_proxy),
        )
    return ReasoningEffortChoices.for_preset(preset, provider, connection)
