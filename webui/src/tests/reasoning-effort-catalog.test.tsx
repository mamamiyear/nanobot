import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

import { ReasoningEffortPicker } from "@/components/settings/models/ReasoningEffortPicker";
import { fetchProviderModels } from "@/lib/api";
import type { ProviderModelsPayload } from "@/lib/types";

vi.mock("@/lib/api", () => ({ fetchProviderModels: vi.fn() }));
const fetchModels = vi.mocked(fetchProviderModels);
const result = (model: string, values: string[]): ProviderModelsPayload => ({
  provider: "deepseek", label: "DeepSeek", catalog_kind: "official", status: "available",
  models: [{ id: model, reasoning_efforts: values }], model_count: 1,
});
beforeEach(() => { fetchModels.mockReset(); });

it("queries the preset context even when model listing is unavailable, and isolates presets sharing a model", async () => {
  const provider = { name: "deepseek", label: "DeepSeek", configured: false, model_catalog: "unsupported" as const };
  fetchModels.mockImplementation(async (_token, _provider, _base, options) =>
    result("same", options?.preset === "first" ? ["none", "max"] : ["low", "high"]));
  const props = { token: "token", provider, model: "same", value: "", onChange: vi.fn() };
  const view = render(<ReasoningEffortPicker {...props} preset="first" />);
  fireEvent.click(screen.getByRole("combobox", { name: "Reasoning effort" }));
  expect(await screen.findByRole("option", { name: "max" })).toBeVisible();
  expect(fetchModels).toHaveBeenCalledWith("token", "deepseek", "", { refresh: false, model: "same", preset: "first" });
  view.rerender(<ReasoningEffortPicker {...props} preset="second" />);
  expect(await screen.findByRole("option", { name: "high" })).toBeVisible();
  expect(screen.queryByRole("option", { name: "max" })).not.toBeInTheDocument();
  expect(fetchModels).toHaveBeenLastCalledWith("token", "deepseek", "", { refresh: false, model: "same", preset: "second" });
});

it("does not apply a late result after changing a draft model", async () => {
  let release!: (value: ProviderModelsPayload) => void;
  fetchModels.mockImplementation(async (_token, _provider, _base, options) => options?.model === "old"
    ? new Promise<ProviderModelsPayload>((resolve) => { release = resolve; })
    : result("new", ["low", "high"]));
  const props = { token: "draft-token", provider: undefined, providerName: "auto", value: "", onChange: vi.fn() };
  const view = render(<ReasoningEffortPicker {...props} model="old" />);
  fireEvent.click(screen.getByRole("combobox", { name: "Reasoning effort" }));
  await waitFor(() => expect(fetchModels).toHaveBeenCalledTimes(1));
  view.rerender(<ReasoningEffortPicker {...props} model="new" />);
  expect(await screen.findByRole("option", { name: "high" })).toBeVisible();
  await act(async () => { release(result("old", ["max"])); });
  expect(screen.queryByRole("option", { name: "max" })).not.toBeInTheDocument();
  expect(screen.getByRole("option", { name: "high" })).toBeVisible();
  expect(fetchModels).toHaveBeenLastCalledWith("draft-token", "auto", "", { refresh: false, model: "new", preset: undefined });
});

it("invalidates resolved choices when settings revision changes and retains that revision's snapshot on failure", async () => {
  const provider = { name: "deepseek", label: "DeepSeek", configured: true };
  fetchModels.mockResolvedValue(result("same", ["max"]));
  const props = { token: "revision-token", model: "same", preset: "primary", value: "custom", onChange: vi.fn() };
  const view = render(<ReasoningEffortPicker {...props} provider={provider} savedValues={["low"]} />);
  fireEvent.click(screen.getByRole("combobox", { name: "Reasoning effort" }));
  expect(await screen.findByRole("option", { name: "max" })).toBeVisible();
  fetchModels.mockRejectedValue(new Error("gateway unavailable"));
  view.rerender(<ReasoningEffortPicker {...props} provider={{ ...provider }} savedValues={["none", "high"]} />);
  await waitFor(() => expect(fetchModels).toHaveBeenCalledTimes(2));
  expect(screen.getByRole("option", { name: "high" })).toBeVisible();
  expect(screen.queryByRole("option", { name: "max" })).not.toBeInTheDocument();
  expect(screen.getByRole("combobox", { name: "Reasoning effort" })).toHaveValue("custom");
});
