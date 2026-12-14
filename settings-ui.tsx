// bb-plugin-radar — the Settings page: five grouped sections over one shared settings store.
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { experimental_ProviderModelPicker as ProviderModelPicker, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { ExperimentalProviderModelPickerValue } from "@get-bb/plugin-sdk/app";
import type { AiOverride } from "./ai";
import type { RadarSettingsView, rpcContract } from "./server";
import {
  countAdvancedOverrides,
  CUSTOM_PRESET,
  formatAutoReviewModel,
  MAX_AGE_PRESETS,
  modelLabel,
  parseAutoReviewModelForPicker,
  presetFor,
  REFRESH_PRESETS,
  SLACK_SWEEP_PRESETS,
  type Preset,
  type RadarSettings,
  type RadarSettingsPatch,
} from "./settings";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;
type Settings = RadarSettingsView["settings"];
type StringKey = { [K in keyof RadarSettings]-?: RadarSettings[K] extends string ? K : never }[keyof RadarSettings];
type NumberKey = { [K in keyof RadarSettings]-?: RadarSettings[K] extends number ? K : never }[keyof RadarSettings];

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

// ---- One store for every section: one read, and a change in one section shows in the others.

type StoreState = { view: RadarSettingsView | null; error: string };
let state: StoreState = { view: null, error: "" };
const listeners = new Set<() => void>();
/** Mounted sections; the first one to mount reads the settings. */
let retained = 0;
/** Bumped by every read and save, so that an older read never overwrites a newer result. */
let generation = 0;
let reloadTimer: ReturnType<typeof setTimeout> | undefined;

// A realtime read or another row's response may arrive while a switch is saving.
// Each control saves a single field. A new submission supersedes its earlier request.
const pending = new Map<string, RadarSettingsPatch>();
let confirmed: StoreState = state;
function emit(next: StoreState): void {
  confirmed = next;
  state = next.view && pending.size
    ? { ...next, view: { ...next.view, settings: Object.assign({}, next.view.settings, ...pending.values()) } }
    : next;
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
const getSnapshot = (): StoreState => state;

function fetchView(rpc: Rpc): void {
  const token = ++generation;
  void rpc
    .call("radar_settings_get", null)
    .then((view) => {
      if (token === generation) emit({ view: view as RadarSettingsView, error: "" });
    })
    .catch((cause: unknown) => {
      // Keep what is shown; only a first read that fails has nothing to show.
      if (token === generation && state.view === null) emit({ view: null, error: errorText(cause) });
    });
}

/** Several sections hear the same realtime event; they share one read. */
function scheduleReload(rpc: Rpc): void {
  if (reloadTimer !== undefined) return;
  reloadTimer = setTimeout(() => {
    reloadTimer = undefined;
    if (retained > 0) fetchView(rpc);
  }, 0);
}

/** Shows the change at once, then the server's answer; a refused change is put back and rethrown. */
async function saveSettings(rpc: Rpc, patch: RadarSettingsPatch): Promise<void> {
  const token = ++generation;
  const key = Object.keys(patch)[0]!;
  pending.set(key, patch);
  const settle = () => {
    if (pending.get(key) === patch) pending.delete(key);
  };
  emit(confirmed);
  try {
    const view = (await rpc.call("radar_settings_set", patch)) as RadarSettingsView;
    settle();
    if (token === generation) emit({ view, error: "" });
    else scheduleReload(rpc);
  } catch (cause) {
    settle();
    emit(confirmed);
    scheduleReload(rpc);
    throw cause;
  }
}

/** Reads the latest view straight into the shared store (used after `radar_ai_set`). */
async function refreshViewNow(rpc: Rpc): Promise<void> {
  const token = ++generation;
  const view = (await rpc.call("radar_settings_get", null)) as RadarSettingsView;
  if (token === generation) emit({ view, error: "" });
}

type Ctx = { view: RadarSettingsView; settings: Settings; save: (patch: RadarSettingsPatch) => Promise<void>; rpc: Rpc; refreshNow: () => Promise<void> };

function useRadarSettings(): { ctx: Ctx | null; error: string } {
  const rpc = useRpc<typeof rpcContract>();
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  useEffect(() => {
    retained += 1;
    if (retained === 1) fetchView(rpc);
    return () => {
      retained -= 1;
      if (retained === 0 && reloadTimer !== undefined) {
        clearTimeout(reloadTimer);
        reloadTimer = undefined;
      }
    };
  }, [rpc]);
  const reload = useCallback(() => scheduleReload(rpc), [rpc]);
  useRealtime("radar-changed", reload);
  const save = useCallback((patch: RadarSettingsPatch) => saveSettings(rpc, patch), [rpc]);
  const refreshNow = useCallback(() => refreshViewNow(rpc), [rpc]);
  const { view, error } = snapshot;
  return { ctx: view === null ? null : { view, settings: view.settings, save, rpc, refreshNow }, error };
}

// ---- Autosave feedback for one control.

type SaveStatus = { kind: "idle" | "saving" | "saved" | "error"; message: string };
const IDLE: SaveStatus = { kind: "idle", message: "" };
const SAVED_MS = 1600;

function useSaveStatus(save: Ctx["save"]) {
  const [status, setStatus] = useState<SaveStatus>(IDLE);
  const mounted = useRef(true);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(timer.current);
    };
  }, []);
  const show = useCallback((next: SaveStatus) => {
    clearTimeout(timer.current);
    if (!mounted.current) return;
    setStatus(next);
    if (next.kind === "saved") {
      timer.current = setTimeout(() => {
        if (mounted.current) setStatus(IDLE);
      }, SAVED_MS);
    }
  }, []);
  // A later keystroke or save owns the draft and feedback, even if this RPC finishes last.
  const revision = useRef(0);
  const run = useCallback(
    async (patch: RadarSettingsPatch): Promise<boolean> => {
      const request = ++revision.current;
      show({ kind: "saving", message: "" });
      try {
        await save(patch);
        if (request !== revision.current) return false;
        show({ kind: "saved", message: "" });
        return true;
      } catch (cause) {
        if (request === revision.current) show({ kind: "error", message: errorText(cause) });
        return false;
      }
    },
    [save, show],
  );
  const fail = useCallback((message: string) => show({ kind: "error", message }), [show]);
  const clear = useCallback(() => {
    revision.current += 1;
    show(IDLE);
  }, [show]);
  return { status, run, fail, clear };
}

// ---- Building blocks.

function Card({ children }: { children: ReactNode }) {
  return <div className="radar-scard">{children}</div>;
}

function Group({ label, children }: { label: string; children: ReactNode }) {
  return <div className="radar-sgroup" role="group" aria-label={label}>{children}</div>;
}

function describedBy(id: string, description: ReactNode, status: SaveStatus) {
  return [description && `${id}-hint`, status.kind === "error" && `${id}-error`].filter(Boolean).join(" ") || undefined;
}

function Row(props: { id?: string; label: string; description?: ReactNode; status?: SaveStatus; stacked?: boolean; children?: ReactNode }) {
  const { id, label, description, status = IDLE, stacked = false, children } = props;
  return (
    <div className={`radar-srow${stacked ? " radar-srow--stacked" : ""}`}>
      <div className="radar-srow__text">
        <div className="radar-srow__head">
          {id === undefined ? <span className="radar-srow__label">{label}</span> : <label className="radar-srow__label" htmlFor={id}>{label}</label>}
          <span className="radar-ssaved" role="status">{status.kind === "saving" ? "Saving…" : status.kind === "saved" ? "Saved" : ""}</span>
        </div>
        {description ? <p id={id && `${id}-hint`} className="radar-srow__desc">{description}</p> : null}
        {status.kind === "error" ? <p id={id && `${id}-error`} className="radar-srow__error" role="alert">{status.message}</p> : null}
      </div>
      {children === undefined ? null : <div className="radar-srow__control">{children}</div>}
    </div>
  );
}

function Pill({ tone, children }: { tone: "on" | "warn"; children: ReactNode }) {
  return <span className={`radar-spill radar-spill--${tone}`}>{children}</span>;
}

function Notes({ items, alert = false }: { items: readonly string[]; alert?: boolean }) {
  if (items.length === 0) return null;
  return (
    <div className={`radar-snote${alert ? " radar-snote--problem" : ""}`} role={alert ? "alert" : undefined}>
      {items.map((item) => <p key={item}>{item}</p>)}
    </div>
  );
}

function SwitchRow(props: { ctx: Ctx; label: string; description?: ReactNode; checked: boolean; patch: (on: boolean) => RadarSettingsPatch; before?: ReactNode }) {
  const { ctx, label, description, checked, patch, before } = props;
  const id = useId();
  const { status, run } = useSaveStatus(ctx.save);
  return (
    <Row id={id} label={label} description={description} status={status}>
      {before}
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        className="radar-switch"
        aria-describedby={describedBy(id, description, status)}
        aria-disabled={status.kind === "saving"}
        onClick={() => { if (status.kind !== "saving") void run(patch(!checked)); }}
      />
    </Row>
  );
}

/** A text setting: typed freely, saved on blur or Enter; a refused value stays in the box with the reason. */
function TextRow(props: { ctx: Ctx; name: StringKey; label: string; description?: ReactNode; placeholder?: string; mono?: boolean; multiline?: boolean }) {
  const { ctx, name, label, description, placeholder, mono = false, multiline = false } = props;
  const id = useId();
  const value = ctx.settings[name];
  const [draft, setDraft] = useState(value);
  /** The box holds something not saved yet; a settings update must not replace it. */
  const dirty = useRef(false);
  const { status, run, clear } = useSaveStatus(ctx.save);
  useEffect(() => {
    if (!dirty.current) setDraft(value);
  }, [value]);
  const commit = () => {
    if (!dirty.current) return;
    if (draft.trim() === value) {
      dirty.current = false;
      setDraft(value);
      clear();
      return;
    }
    void run({ [name]: draft }).then((ok) => {
      if (!ok) return;
      dirty.current = false;
      setDraft((current) => current.trim());
    });
  };
  const shared = {
    id,
    value: draft,
    placeholder,
    spellCheck: false,
    "aria-invalid": status.kind === "error",
    "aria-describedby": describedBy(id, description, status),
    onBlur: commit,
  };
  const edit = (next: string) => {
    dirty.current = true;
    setDraft(next);
    clear();
  };
  return (
    <Row id={id} label={label} description={description} status={status} stacked={multiline}>
      {multiline ? (
        <textarea
          {...shared}
          rows={3}
          className="radar-sinput radar-sinput--area"
          onChange={(event) => edit(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) event.currentTarget.blur();
          }}
        />
      ) : (
        <input
          {...shared}
          type="text"
          autoComplete="off"
          className={`radar-sinput${mono ? " radar-mono" : ""}`}
          onChange={(event) => edit(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
        />
      )}
    </Row>
  );
}

/** A number setting as a dropdown of usual values; "Custom…" adds a number box. */
function PresetRow(props: { ctx: Ctx; name: NumberKey; label: string; description?: ReactNode; presets: readonly Preset[]; unit: string; min: number; max?: number }) {
  const { ctx, name, label, description, presets, unit, min, max } = props;
  const id = useId();
  const value = ctx.settings[name];
  const [pickedCustom, setPickedCustom] = useState(false);
  const [draft, setDraft] = useState(String(value));
  const dirty = useRef(false);
  const { status, run, fail, clear } = useSaveStatus(ctx.save);
  useEffect(() => {
    if (!dirty.current) setDraft(String(value));
  }, [value]);
  const custom = pickedCustom || presetFor(presets, value) === CUSTOM_PRESET;
  const commit = () => {
    if (!dirty.current) return;
    const next = draft.trim() === "" ? Number.NaN : Number(draft);
    if (!Number.isFinite(next)) {
      fail("Enter a number.");
      return;
    }
    if (next === value) {
      dirty.current = false;
      clear();
      return;
    }
    void run({ [name]: next }).then((ok) => {
      if (ok) dirty.current = false;
    });
  };
  return (
    <Row id={id} label={label} description={description} status={status}>
      <select
        id={id}
        aria-describedby={describedBy(id, description, status)}
        className="radar-sselect"
        value={custom ? CUSTOM_PRESET : String(value)}
        onChange={(event) => {
          const choice = event.target.value;
          if (choice === CUSTOM_PRESET) {
            setDraft(String(value));
            clear();
            setPickedCustom(true);
            return;
          }
          setPickedCustom(false);
          dirty.current = false;
          void run({ [name]: Number(choice) });
        }}
      >
        {presets.map((preset) => <option key={preset.value} value={String(preset.value)}>{preset.label}</option>)}
        <option value={CUSTOM_PRESET}>Custom…</option>
      </select>
      {custom ? (
        <span className="radar-snumber">
          <input
            type="number"
            inputMode="numeric"
            className="radar-sinput radar-sinput--number"
            aria-label={`${label} in ${unit}`}
            aria-invalid={status.kind === "error"}
            aria-describedby={describedBy(id, description, status)}
            min={min}
            max={max}
            value={draft}
            onChange={(event) => {
              dirty.current = true;
              setDraft(event.target.value);
              clear();
            }}
            onBlur={commit}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
            }}
          />
          <span className="radar-srow__unit">{unit}</span>
        </span>
      ) : null}
    </Row>
  );
}

type Picked = { providerId: string; model: string; reasoningLevel?: string };

/** A model shown as text, changed with BB's own provider/model picker. */
function ModelRow(props: {
  label: string;
  description?: ReactNode;
  /** The current choice in words; null = the BB default. */
  current: string | null;
  /** What the picker starts from. */
  initial: Picked | null;
  chooseLabel: string;
  /** A stored value that is not a provider/model: shown as it is. */
  custom?: string;
  onSave: (next: Picked | null) => Promise<void>;
}) {
  const { label, description, current, initial, chooseLabel, custom, onSave } = props;
  const trigger = useRef<HTMLButtonElement>(null);
  const [editing, setEditing] = useState(false);
  const [status, setStatus] = useState<SaveStatus>(IDLE);
  const [draft, setDraft] = useState<ExperimentalProviderModelPickerValue>({ providerId: "", model: "", reasoningLevel: "medium" });
  const mounted = useRef(true);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(timer.current);
    };
  }, []);
  async function save(next: Picked | null) {
    clearTimeout(timer.current);
    setStatus({ kind: "saving", message: "" });
    try {
      await onSave(next);
      if (!mounted.current) return;
      setEditing(false);
      requestAnimationFrame(() => {
        if (document.activeElement === document.body) trigger.current?.focus();
      });
      setStatus({ kind: "saved", message: "" });
      timer.current = setTimeout(() => {
        if (mounted.current) setStatus(IDLE);
      }, SAVED_MS);
    } catch (cause) {
      if (mounted.current) setStatus({ kind: "error", message: errorText(cause) });
    }
  }
  const saving = status.kind === "saving";
  const isDefault = current === null && custom === undefined;
  return (
    <>
      <Row
        label={label}
        description={
          <>
            {custom !== undefined ? <span className="radar-mono">{custom}</span> : (current ?? "BB default")}
            {description ? <span className="radar-srow__more">{description}</span> : null}
          </>
        }
        status={status}
      >
        <button
          type="button"
          className="radar-btn"
          disabled={saving}
          ref={trigger}
          aria-expanded={editing}
          onClick={() => {
            if (editing) {
              setEditing(false);
              return;
            }
            setDraft({
              providerId: initial?.providerId ?? "",
              model: initial?.model ?? "",
              reasoningLevel: (initial?.reasoningLevel as ExperimentalProviderModelPickerValue["reasoningLevel"] | undefined) ?? "medium",
            });
            setEditing(true);
          }}
        >
          {chooseLabel}
        </button>
        {isDefault ? null : <button type="button" className="radar-btn" disabled={saving} onClick={() => void save(null)}>Use BB default</button>}
      </Row>
      {editing ? (
        <div className="radar-spicker">
          <ProviderModelPicker value={draft} onChange={setDraft} disabled={saving} />
          <button
            type="button"
            className="radar-btn radar-btn--primary"
            disabled={saving || !draft.providerId || !draft.model}
            onClick={() => void save({ providerId: draft.providerId, model: draft.model, reasoningLevel: draft.reasoningLevel || undefined })}
          >
            Save
          </button>
          <button type="button" className="radar-btn" disabled={saving} onClick={() => { setEditing(false); trigger.current?.focus(); }}>Cancel</button>
        </div>
      ) : null}
    </>
  );
}

function Section({ children }: { children: (ctx: Ctx) => ReactNode }) {
  const { ctx, error } = useRadarSettings();
  return (
    <section className="radar-settings radar-sset">
      {ctx === null ? <p className="radar-sset__state" role={error ? "alert" : "status"}>{error || "Loading…"}</p> : children(ctx)}
    </section>
  );
}

// ---- The five sections.

function SourcesBody({ ctx }: { ctx: Ctx }) {
  const { settings, view } = ctx;
  const { delta, gitstream } = view.hosts;
  const deltaHost = settings.deltaHost.trim();
  const deltaRepo = settings.deltaRepo.trim();
  // A missing half is said in plain words, not as `Delta host "" is not a host name`.
  const deltaProblems = view.problems.filter((problem) => problem.startsWith("Delta") && !(deltaHost === "" && problem.startsWith("Delta host")));
  const deltaTodo =
    delta !== null || deltaProblems.length > 0
      ? []
      : deltaHost === "" && deltaRepo === ""
        ? ["Add the host name and the repository to finish setup."]
        : [deltaHost === "" ? "Add the host name to finish setup." : "Add the repository (owner/name) to finish setup."];
  const gsWeb = settings.gitstreamWebUrl.trim();
  const gsProblems = view.problems.filter((problem) => problem.startsWith("Gitstream") && !(gsWeb === "" && problem.startsWith("Gitstream web URL")));
  const gsTodo =
    gitstream !== null || gsProblems.length > 0
      ? []
      : [settings.gitstreamRepo.trim() === "" ? (gsWeb === "" ? "Add the repository and the web URL to finish setup." : "Add the repository (owner/name) to finish setup.") : "Add the web URL to finish setup."];
  return (
    <Card>
      {view.migratedThisBoot ? (
        <p className="radar-sinfo">Existing settings were migrated here. Reload Radar once to hide the legacy Configuration block above.</p>
      ) : null}
      <Row label="GitHub" description="Sign in on the BB host with gh auth login.">
        <Pill tone="on">On</Pill>
      </Row>
      <SwitchRow
        ctx={ctx}
        label="Delta"
        description={delta !== null && settings.deltaEnabled ? `${delta.repo} on ${delta.host} via dt` : "Read PRs and issues with dt."}
        checked={settings.deltaEnabled}
        patch={(on) => ({ deltaEnabled: on })}
        before={settings.deltaEnabled && !delta ? <Pill tone="warn">Needs setup</Pill> : null}
      />
      {settings.deltaEnabled ? (
        <Group label="Delta">
          <TextRow ctx={ctx} name="deltaHost" label="Host" placeholder="delta.shopify.io" />
          <TextRow ctx={ctx} name="deltaRepo" label="Repository" placeholder="owner/name" />
          <Notes items={deltaProblems} alert />
          <Notes items={deltaTodo} />
          <TextRow
            ctx={ctx}
            name="deltaCheckout"
            label="Rebase checkout"
            placeholder="/path/to/local/checkout"
            description="Optional. Enables rebasing without changing your worktree."
            mono
          />
        </Group>
      ) : null}
      <SwitchRow
        ctx={ctx}
        label="Gitstream history"
        description="Browse older PRs with gs. Read-only."
        before={settings.gitstreamHistory && !gitstream ? <Pill tone="warn">Needs setup</Pill> : null}
        checked={settings.gitstreamHistory}
        patch={(on) => ({ gitstreamHistory: on })}
      />
      {settings.gitstreamHistory ? (
        <Group label="Gitstream history">
          <TextRow ctx={ctx} name="gitstreamRepo" label="Repository" placeholder="owner/name" />
          <TextRow ctx={ctx} name="gitstreamWebUrl" label="Web URL" placeholder="https://meteorite.shopify.io" />
          <TextRow ctx={ctx} name="gitstreamLabel" label="Display name" placeholder="Gitstream" description="“history” is appended automatically." />
          <Notes items={gsProblems} alert />
          <Notes items={gsTodo} />
        </Group>
      ) : null}
    </Card>
  );
}

function ReviewsBody({ ctx }: { ctx: Ctx }) {
  const { settings } = ctx;
  const choice = parseAutoReviewModelForPicker(settings.autoReviewModel);
  return (
    <Card>
      <SwitchRow
        ctx={ctx}
        label="Auto Review"
        description="Start threads for new PRs in review-requested lanes. Drafts wait until ready."
        checked={settings.autoReview}
        patch={(on) => ({ autoReview: on })}
      />
      {settings.autoReview ? (
        <Group label="Auto Review">
          <Notes items={["Up to 3 threads per refresh in BB’s personal workspace."]} />
          <ModelRow
            label="Auto Review model"
            current={choice.kind === "model" ? choice.label : null}
            custom={choice.kind === "custom" ? choice.raw : undefined}
            description={choice.kind === "custom" ? "Unrecognized model. Using the BB default." : undefined}
            initial={choice.kind === "model" ? choice.value : null}
            chooseLabel="Choose model"
            onSave={(next) => ctx.save({ autoReviewModel: formatAutoReviewModel(next) })}
          />
          <TextRow
            ctx={ctx}
            name="autoReviewSkills"
            label="Auto Review skills"
            placeholder="Uses PR review skill"
            description="Separate names with commas. The first runs in the opening message."
          />
        </Group>
      ) : null}
      <TextRow ctx={ctx} name="reviewSection" label="Thread section" placeholder="No section" description="Where new reviews appear in the sidebar." />
      <TextRow ctx={ctx} name="reviewSkill" label="PR review skill" placeholder="None" description="For GitHub and Delta." />
      <TextRow ctx={ctx} name="triageSkill" label="Issue triage skill" placeholder="None" />
      {settings.gitstreamHistory ? (
        <TextRow ctx={ctx} name="gitstreamReviewSkill" label="Gitstream review skill" placeholder="None" />
      ) : null}
    </Card>
  );
}

function AiFocusBody({ ctx }: { ctx: Ctx }) {
  const { view, rpc, refreshNow } = ctx;
  const override: AiOverride = view.aiOverride;
  return (
    <Card>
      <ModelRow
        label="Model for lane drafting and Focus"
        current={override === null ? null : modelLabel(override)}
        description={view.aiDetail}
        initial={override}
        chooseLabel="Choose override"
        onSave={async (next) => {
          await rpc.call("radar_ai_set", next);
          await refreshNow();
        }}
      />
      <TextRow ctx={ctx} name="areaRepo" label="Area monorepo" placeholder="owner/name" description="Use //path labels as Focus areas." />
      <TextRow ctx={ctx} name="draftNotes" label="Lane drafting notes" placeholder="Describe your repos, teams, and label conventions…" multiline />
    </Card>
  );
}

function SlackBody({ ctx }: { ctx: Ctx }) {
  const { settings } = ctx;
  const missing = [settings.slackMcpUrl.trim() === "" ? "the MCP endpoint" : "", settings.slackTokenCommand.trim() === "" ? "the token command" : ""].filter(Boolean);
  return (
    <Card>
      <SwitchRow
        ctx={ctx}
        label="Summarize linked threads"
        description="Find open PRs and issues in public channels. Posting requires confirmation."
        checked={settings.slackEnabled}
        patch={(on) => ({ slackEnabled: on })}
        before={settings.slackEnabled && missing.length > 0 ? <Pill tone="warn">Needs setup</Pill> : null}
      />
      {settings.slackEnabled ? (
        <Group label="Slack context">
          <TextRow ctx={ctx} name="slackMcpUrl" label="MCP endpoint" placeholder="https://tool-gateway.shopify.io/mcp" />
          <TextRow
            ctx={ctx}
            name="slackTokenCommand"
            label="Token command"
            placeholder="dev tokens get tool_gateway/personal"
            description="Enter a command, not a token. Runs without a shell and uses the last line of output."
            mono
          />
          <PresetRow ctx={ctx} name="slackSweepMinutes" label="Sweep interval" presets={SLACK_SWEEP_PRESETS} unit="minutes" min={10} max={1440} />
          <Notes items={missing.length > 0 ? [`Add ${missing.join(" and ")} to finish setup.`] : []} />
        </Group>
      ) : null}
    </Card>
  );
}

function AdvancedBody({ ctx }: { ctx: Ctx }) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const customized = countAdvancedOverrides(ctx.settings);
  return (
    <Card>
      <PresetRow ctx={ctx} name="refreshSeconds" label="Refresh interval" presets={REFRESH_PRESETS} unit="seconds" min={30} />
      <PresetRow
        ctx={ctx}
        name="maxAgeDays"
        label="Maximum item age"
        description="Measured from the last update."
        presets={MAX_AGE_PRESETS}
        unit="days"
        min={0}
        max={3650}
      />
      <button type="button" className="radar-sdisclosure" aria-expanded={open} aria-controls={open ? panelId : undefined} onClick={() => setOpen((value) => !value)}>
        <span className="radar-sdisclosure__chevron" aria-hidden="true" />
        <span>Advanced</span>
        {customized > 0 ? <span className="radar-sbadge">{customized} customized</span> : null}
      </button>
      {open ? (
        <div id={panelId} className="radar-sgroup radar-sgroup--advanced">
          <h4 className="radar-ssub">CLI executables</h4>
          <TextRow ctx={ctx} name="ghPath" label="GitHub CLI" placeholder="gh" mono />
          <TextRow ctx={ctx} name="dtPath" label="Delta CLI" placeholder="dt" mono />
          <TextRow ctx={ctx} name="gsPath" label="Gitstream CLI" placeholder="gs" mono />
          <h4 className="radar-ssub">Labels</h4>
          <TextRow ctx={ctx} name="deltaLabel" label="Delta display name" placeholder="Delta" />
          <h4 className="radar-ssub">AI fallback for BB builds without the completion API</h4>
          <TextRow ctx={ctx} name="aiBaseUrl" label="Endpoint URL" placeholder="https://proxy.shopify.ai" />
          <TextRow ctx={ctx} name="aiKeyEnv" label="API key env var" placeholder="SHOPIFY_PROXY_KEY" mono />
          <TextRow ctx={ctx} name="aiModel" label="Fallback model" placeholder="claude-sonnet-4-6" mono />
        </div>
      ) : null}
    </Card>
  );
}

export function SourcesSettings() {
  return <Section>{(ctx) => <SourcesBody ctx={ctx} />}</Section>;
}
export function ReviewsSettings() {
  return <Section>{(ctx) => <ReviewsBody ctx={ctx} />}</Section>;
}
export function AiFocusSettings() {
  return <Section>{(ctx) => <AiFocusBody ctx={ctx} />}</Section>;
}
export function SlackSettings() {
  return <Section>{(ctx) => <SlackBody ctx={ctx} />}</Section>;
}
export function AdvancedSettings() {
  return <Section>{(ctx) => <AdvancedBody ctx={ctx} />}</Section>;
}

/** The registrations, in page order; app.tsx hands each to `app.slots.settingsSection`. */
export const SETTINGS_SECTIONS = [
  { id: "sources", title: "Sources", component: SourcesSettings },
  { id: "advanced", title: "Refresh & advanced", component: AdvancedSettings },
  { id: "reviews", title: "Reviews", component: ReviewsSettings },
  { id: "slack", title: "Slack context", component: SlackSettings },
  { id: "ai-focus", title: "AI & focus", component: AiFocusSettings },
] as const;
