"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import type {
  ModelCatalogResponse,
  ModelsSettings,
  OfficeServerCatalogEntry,
  OfficeServerPreferences,
} from "@/src/core";
import { notifySettingsSaved } from "@/components/settings-signal";
import { useI18n } from "@/components/i18n-provider";
import { CommitInput, SettingsGroup, SettingsRow, ThinSelect, Toggle } from "./controls";

function modelLabel(model: ModelCatalogResponse["models"][number]): string {
  return model.serverLabel
    ? `${model.serverLabel} · ${model.upstreamId ?? model.name}`
    : model.name;
}

function resolvedPreferences(server: OfficeServerCatalogEntry, stored: OfficeServerPreferences | undefined): Required<OfficeServerPreferences> {
  return {
    thinking: stored?.thinking ?? server.reasoning,
    temperature: stored?.temperature ?? 0.7,
    topP: stored?.topP ?? 1,
    maxTokens: stored?.maxTokens ?? server.maxTokens,
    contextWindow: stored?.contextWindow ?? server.contextWindow,
    vision: stored?.vision ?? server.vision,
  };
}

export function ModelsSection({
  models,
  onSectionChange,
}: {
  models: ModelsSettings | undefined;
  onSectionChange: (next: ModelsSettings) => void;
}) {
  const copy = useI18n().settingsUi;
  const router = useRouter();
  const [catalog, setCatalog] = useState<ModelCatalogResponse>();
  const [loading, setLoading] = useState(true);
  const [reloading, setReloading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const readCatalog = useCallback(async () => {
    const response = await fetch("/api/models");
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json() as Promise<ModelCatalogResponse>;
  }, []);

  useEffect(() => {
    let alive = true;
    readCatalog()
      .then((next) => alive && setCatalog(next))
      .catch((reason: unknown) => alive && setError(reason instanceof Error ? reason.message : String(reason)))
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [readCatalog]);

  const saveServer = (server: OfficeServerCatalogEntry, patch: Partial<OfficeServerPreferences>) => {
    const current = resolvedPreferences(server, models?.servers?.[server.id]);
    onSectionChange({
      ...models,
      servers: {
        ...models?.servers,
        [server.id]: { ...current, ...patch },
      },
    });
  };

  const reload = async () => {
    setReloading(true);
    setError(null);
    try {
      const response = await fetch("/api/models/reload", { method: "POST" });
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error ?? `HTTP ${response.status}`);
      }
      setCatalog(await response.json() as ModelCatalogResponse);
      notifySettingsSaved("models");
      router.refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setReloading(false);
    }
  };

  if (loading) return <p className="text-xs text-muted-foreground">{copy.loadingModels}</p>;
  const servers = catalog?.servers ?? [];
  const selected = models?.defaultModel ?? catalog?.defaults?.model.id ?? "";
  const selectedExists = catalog?.models.some((model) => model.id === selected) ?? false;

  return (
    <>
      <SettingsGroup label={copy.modelCatalog} testid="models-catalog">
        <div className="flex items-center justify-between gap-4">
          <p className="text-xs text-muted-foreground">{copy.reloadModelsHint}</p>
          <button
            type="button"
            data-testid="reload-models"
            disabled={reloading}
            onClick={() => void reload()}
            className="h-8 shrink-0 rounded-sm border border-border bg-background px-3 font-ui text-xs text-foreground hover:bg-accent disabled:cursor-wait disabled:opacity-60"
          >
            {reloading ? copy.reloadingModels : copy.reloadModels}
          </button>
        </div>
        {error && <p role="alert" className="text-xs text-red-500">{error}</p>}
        <SettingsRow label={copy.defaultModel} hint={copy.defaultModelHint}>
          <ThinSelect
            value={selected}
            ariaLabel={copy.defaultModel}
            testid="default-model"
            disabled={!catalog?.models.length}
            onChange={(defaultModel) => onSectionChange({ ...models, defaultModel })}
          >
            {!selected && <option value="">{copy.chooseModel}</option>}
            {selected && !selectedExists && <option value={selected}>{copy.unavailableModel}</option>}
            {/* One group per server (owner, 2026-12-05). */}
            {servers.map((server) => {
              const listed = catalog?.models.filter((model) => model.serverId === server.id) ?? [];
              return listed.length > 0 && (
                <optgroup key={server.id} label={server.label}>
                  {listed.map((model) => (
                    <option key={`${model.provider}:${model.id}`} value={model.id}>{model.upstreamId ?? model.name}</option>
                  ))}
                </optgroup>
              );
            })}
            {catalog?.models.filter((model) => !model.serverId).map((model) => (
              <option key={`${model.provider}:${model.id}`} value={model.id}>{modelLabel(model)}</option>
            ))}
          </ThinSelect>
        </SettingsRow>
      </SettingsGroup>

      {servers.map((server) => {
        const preferences = resolvedPreferences(server, models?.servers?.[server.id]);
        return (
          <SettingsGroup key={server.id} label={`${copy.modelServer} ${server.label}`} testid={`model-server-${server.id}`}>
            <p className="break-all text-xs text-muted-foreground">{server.baseUrl}</p>
            <p className={`text-xs ${server.error ? "text-red-500" : "text-muted-foreground"}`}>
              {server.error
                ? copy.serverReloadFailed.replace("{error}", server.error)
                : copy.modelsFound.replace("{count}", String(server.models.length))}
            </p>
            {server.models.length > 0 && (
              <p className="break-words text-xs text-muted-foreground/70">{server.models.join(" · ")}</p>
            )}
            <SettingsRow label={copy.thinking}>
              <Toggle
                label={`${copy.thinking} ${server.label}`}
                checked={preferences.thinking}
                onChange={(thinking) => saveServer(server, { thinking })}
              />
            </SettingsRow>
            <SettingsRow label={copy.temperature} hint="0–2">
              <CommitInput
                type="number"
                value={String(preferences.temperature)}
                ariaLabel={`${copy.temperature} ${server.label}`}
                onCommit={(value) => saveServer(server, { temperature: Number(value) })}
              />
            </SettingsRow>
            <SettingsRow label={copy.topP} hint="0–1">
              <CommitInput
                type="number"
                value={String(preferences.topP)}
                ariaLabel={`${copy.topP} ${server.label}`}
                onCommit={(value) => saveServer(server, { topP: Number(value) })}
              />
            </SettingsRow>
            <SettingsRow label={copy.maximumOutputTokens}>
              <CommitInput
                type="number"
                value={String(preferences.maxTokens)}
                ariaLabel={`${copy.maximumOutputTokens} ${server.label}`}
                onCommit={(value) => saveServer(server, { maxTokens: Number(value) })}
              />
            </SettingsRow>
            <SettingsRow label={copy.contextWindow}>
              <CommitInput
                type="number"
                value={String(preferences.contextWindow)}
                ariaLabel={`${copy.contextWindow} ${server.label}`}
                onCommit={(value) => saveServer(server, { contextWindow: Number(value) })}
              />
            </SettingsRow>
            <SettingsRow label={copy.visionCapability}>
              <Toggle
                label={`${copy.visionCapability} ${server.label}`}
                checked={preferences.vision}
                onChange={(vision) => saveServer(server, { vision })}
              />
            </SettingsRow>
          </SettingsGroup>
        );
      })}
    </>
  );
}
