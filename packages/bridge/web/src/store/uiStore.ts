import { create } from "zustand";
import type {
  BridgeRuntime,
  BridgeToolCallItem,
} from "../../../src/protocol_types.ts";
import type { DeviceSummary } from "../api/client.ts";

export const THEME_STORAGE_KEY = "axiom_bridge_theme";
export const HIDE_COMPLETED_TOOLS_KEY = "axiom_bridge_hide_completed_tools";
export const SIDEBAR_COLLAPSED_KEY = "axiom_bridge_sidebar_collapsed";
export const SIDEBAR_WIDTH_KEY = "axiom_bridge_sidebar_width";
export const SIDEBAR_WIDTH_DEFAULT = 268;
export const SIDEBAR_WIDTH_MIN = 200;
export const SIDEBAR_WIDTH_MAX = 480;
export const NOTIFICATIONS_STORAGE_KEY = "axiom_bridge_notifications";
export const WORKTREE_DIFF_MODE_KEY = "axiom_bridge_diff_mode";
export const WORKTREE_FILE_VIEW_KEY = "axiom_bridge_file_view";
export const LAST_SELECTED_MODEL_KEY = "axiom_bridge_last_model";

export type ThemeMode = "light" | "dark";
export type WorktreeDiffMode = "unified" | "split";
export type WorktreeFileView = "flat" | "tree";

export interface BackgroundAlert {
  id: number;
  sessionId: string;
  kind: "approval" | "question" | "done" | "failed";
  title: string;
  body: string;
}

export interface WorkspaceFolderEntry {
  name: string;
  path: string;
}

export interface SketchDialogState {
  open: boolean;
  sid: string;
  nodeId?: string;
  error: string;
  navSeq: number;
}

export interface ModelPickerState {
  open: boolean;
  sid: string;
  status: string;
  models: string[];
  loaded: boolean;
}

export interface LightboxState {
  open: boolean;
  url: string;
  name: string;
  sub: string;
  zoomed: boolean;
}

function readStoredString(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStoredString(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Preference still applies for the current page session.
  }
}

function readStoredTheme(): ThemeMode {
  return readStoredString(THEME_STORAGE_KEY) === "light" ? "light" : "dark";
}

function readStoredHideCompletedTools(): boolean {
  return readStoredString(HIDE_COMPLETED_TOOLS_KEY) === "1";
}

export function clampSidebarWidth(
  width: number,
  maxWidth = SIDEBAR_WIDTH_MAX,
): number {
  const upper = Math.max(
    SIDEBAR_WIDTH_MIN,
    Math.min(SIDEBAR_WIDTH_MAX, Math.round(maxWidth)),
  );
  if (!Number.isFinite(width)) return SIDEBAR_WIDTH_DEFAULT;
  return Math.max(SIDEBAR_WIDTH_MIN, Math.min(upper, Math.round(width)));
}

function readStoredSidebarCollapsed(): boolean {
  return readStoredString(SIDEBAR_COLLAPSED_KEY) === "1";
}

function readStoredSidebarWidth(): number {
  const raw = readStoredString(SIDEBAR_WIDTH_KEY);
  if (!raw) return SIDEBAR_WIDTH_DEFAULT;
  const parsed = Number(raw);
  return Number.isFinite(parsed)
    ? clampSidebarWidth(parsed)
    : SIDEBAR_WIDTH_DEFAULT;
}

function readStoredNotificationsEnabled(): boolean {
  return readStoredString(NOTIFICATIONS_STORAGE_KEY) === "1";
}

function readStoredWorktreeDiffMode(): WorktreeDiffMode {
  return readStoredString(WORKTREE_DIFF_MODE_KEY) === "split"
    ? "split"
    : "unified";
}

function readStoredWorktreeFileView(): WorktreeFileView {
  return readStoredString(WORKTREE_FILE_VIEW_KEY) === "tree" ? "tree" : "flat";
}

function readStoredLastSelectedModel(): string | null {
  const value = readStoredString(LAST_SELECTED_MODEL_KEY)?.trim();
  return value ? value : null;
}

let toastTimer: ReturnType<typeof setTimeout> | null = null;
let nextAlertId = 0;

export interface UiState {
  theme: ThemeMode;
  hideCompletedTools: boolean;
  sidebarCollapsed: boolean;
  sidebarWidth: number;
  notificationsEnabled: boolean;
  worktreeDiffMode: WorktreeDiffMode;
  worktreeFileView: WorktreeFileView;
  lastSelectedModel: string | null;
  mobileDrawerOpen: boolean;
  /** Includes the closing motion, after mobileDrawerOpen becomes false. */
  mobileDrawerActive: boolean;
  subpageOpen: boolean;
  changesOpen: boolean;
  changesReturnFocus: HTMLElement | null;
  composerActionsOpen: boolean;
  docketMenuOpen: boolean;
  commandPaletteOpen: boolean;
  sessionSearchOpen: boolean;
  highlightedEntryId: string | null;
  pairOpen: boolean;
  pairError: string;
  newSessionOpen: boolean;
  newSessionRuntime: BridgeRuntime;
  newSessionWorktree: boolean;
  newSessionCreating: boolean;
  workspaceTrail: string[];
  workspaceLocation: string;
  workspaceFolders: WorkspaceFolderEntry[];
  workspaceStatus: string;
  workspaceLoading: boolean;
  devicesOpen: boolean;
  devicesHost: string;
  devicesUrl: string;
  devicesLoopbackOnly: boolean;
  devicesPairingCode: string;
  devicesList: DeviceSummary[];
  sketchDialog: SketchDialogState | null;
  modelPicker: ModelPickerState | null;
  toolOverlayItem: BridgeToolCallItem | null;
  lightbox: LightboxState;
  toastMessage: string;
  toastVisible: boolean;
  mobileKeyboardOpen: boolean;
  transcriptPinned: boolean;
  hasUnreadBelow: boolean;
  backgroundAlert: BackgroundAlert | null;
  selectedDagGraphId: string | null;
  selectedDagNodeId: string | null;
  dagDetailSheetOpen: boolean;
  pinTranscriptSeq: number;
  revealWorktreeQuestionSeq: number;

  setTheme: (mode: ThemeMode) => void;
  toggleTheme: () => void;
  initPreferences: () => void;
  toggleHideCompletedTools: () => void;
  toggleSidebarCollapsed: () => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  setSidebarWidth: (width: number) => void;
  setNotificationsEnabled: (enabled: boolean) => void;
  setWorktreeDiffMode: (mode: WorktreeDiffMode) => void;
  setWorktreeFileView: (view: WorktreeFileView) => void;
  setLastSelectedModel: (model: string | null) => void;
  setMobileDrawerOpen: (open: boolean) => void;
  setMobileDrawerActive: (active: boolean) => void;
  setSubpageState: (
    open: boolean,
    changes: boolean,
    returnFocus?: HTMLElement | null,
  ) => void;
  setComposerActionsOpen: (open: boolean) => void;
  setDocketMenuOpen: (open: boolean) => void;
  setCommandPaletteOpen: (open: boolean) => void;
  setSessionSearchOpen: (open: boolean) => void;
  setHighlightedEntryId: (entryId: string | null) => void;
  setPairOpen: (open: boolean) => void;
  setPairError: (error: string) => void;
  setNewSessionOpen: (open: boolean) => void;
  setNewSessionRuntime: (runtime: BridgeRuntime) => void;
  setNewSessionWorktree: (worktree: boolean) => void;
  setNewSessionCreating: (creating: boolean) => void;
  setWorkspaceBrowser: (patch: {
    trail?: string[];
    location?: string;
    folders?: WorkspaceFolderEntry[];
    status?: string;
    loading?: boolean;
  }) => void;
  setDevicesSheet: (
    open: boolean,
    host?: string,
    devices?: DeviceSummary[],
    connection?: {
      url?: string;
      loopbackOnly?: boolean;
      pairingCode?: string;
    },
  ) => void;
  openSketchDialog: (sid: string) => void;
  selectSketchNode: (nodeId: string) => void;
  setSketchError: (sid: string, error: string) => void;
  closeSketchDialog: () => void;
  setModelPicker: (picker: ModelPickerState | null) => void;
  updateModelPicker: (patch: Partial<ModelPickerState>) => void;
  openToolOverlay: (item: BridgeToolCallItem) => void;
  closeToolOverlay: () => void;
  openImageLightbox: (url: string, name?: string, sub?: string) => void;
  closeImageLightbox: () => void;
  toggleLightboxZoom: () => void;
  showToast: (msg: string) => void;
  hideToast: () => void;
  setMobileKeyboardOpen: (open: boolean) => void;
  setTranscriptPinned: (pinned: boolean) => void;
  setHasUnreadBelow: (unread: boolean) => void;
  pushBackgroundAlert: (alert: Omit<BackgroundAlert, "id">) => void;
  clearBackgroundAlert: () => void;
  setSelectedDag: (graphId: string | null, nodeId: string | null) => void;
  setDagDetailSheetOpen: (open: boolean) => void;
  requestPinTranscript: () => void;
  requestRevealWorktreeQuestion: () => void;
  reset: () => void;
}

function createInitialUiData() {
  return {
    theme: readStoredTheme(),
    hideCompletedTools: readStoredHideCompletedTools(),
    sidebarCollapsed: readStoredSidebarCollapsed(),
    sidebarWidth: readStoredSidebarWidth(),
    notificationsEnabled: readStoredNotificationsEnabled(),
    worktreeDiffMode: readStoredWorktreeDiffMode(),
    worktreeFileView: readStoredWorktreeFileView(),
    lastSelectedModel: readStoredLastSelectedModel(),
    mobileDrawerOpen: false,
    mobileDrawerActive: false,
    subpageOpen: false,
    changesOpen: false,
    changesReturnFocus: null as HTMLElement | null,
    composerActionsOpen: false,
    docketMenuOpen: false,
    commandPaletteOpen: false,
    sessionSearchOpen: false,
    highlightedEntryId: null as string | null,
    pairOpen: false,
    pairError: "",
    newSessionOpen: false,
    newSessionRuntime: "local" as BridgeRuntime,
    newSessionWorktree: false,
    newSessionCreating: false,
    workspaceTrail: [] as string[],
    workspaceLocation: "Authorized folders",
    workspaceFolders: [] as WorkspaceFolderEntry[],
    workspaceStatus: "",
    workspaceLoading: false,
    devicesOpen: false,
    devicesHost: "",
    devicesUrl: "",
    devicesLoopbackOnly: false,
    devicesPairingCode: "",
    devicesList: [] as DeviceSummary[],
    sketchDialog: null as SketchDialogState | null,
    modelPicker: null as ModelPickerState | null,
    toolOverlayItem: null as BridgeToolCallItem | null,
    lightbox: {
      open: false,
      url: "",
      name: "image.png",
      sub: "",
      zoomed: false,
    },
    toastMessage: "",
    toastVisible: false,
    mobileKeyboardOpen: false,
    transcriptPinned: true,
    hasUnreadBelow: false,
    backgroundAlert: null as BackgroundAlert | null,
    selectedDagGraphId: null as string | null,
    selectedDagNodeId: null as string | null,
    dagDetailSheetOpen: false,
    pinTranscriptSeq: 0,
    revealWorktreeQuestionSeq: 0,
  };
}

export const useUiStore = create<UiState>((set, get) => ({
  ...createInitialUiData(),

  setTheme: (mode) => {
    writeStoredString(THEME_STORAGE_KEY, mode);
    set({ theme: mode });
  },

  toggleTheme: () => {
    const next: ThemeMode = get().theme === "light" ? "dark" : "light";
    get().setTheme(next);
  },

  initPreferences: () => {
    set({
      theme: readStoredTheme(),
      hideCompletedTools: readStoredHideCompletedTools(),
      sidebarCollapsed: readStoredSidebarCollapsed(),
      sidebarWidth: readStoredSidebarWidth(),
      notificationsEnabled: readStoredNotificationsEnabled(),
      worktreeDiffMode: readStoredWorktreeDiffMode(),
      worktreeFileView: readStoredWorktreeFileView(),
      lastSelectedModel: readStoredLastSelectedModel(),
    });
  },

  toggleHideCompletedTools: () => {
    const next = !get().hideCompletedTools;
    writeStoredString(HIDE_COMPLETED_TOOLS_KEY, next ? "1" : "0");
    set({ hideCompletedTools: next });
  },

  toggleSidebarCollapsed: () => {
    const next = !get().sidebarCollapsed;
    writeStoredString(SIDEBAR_COLLAPSED_KEY, next ? "1" : "0");
    set({ sidebarCollapsed: next });
  },

  setSidebarCollapsed: (collapsed) => {
    writeStoredString(SIDEBAR_COLLAPSED_KEY, collapsed ? "1" : "0");
    set({ sidebarCollapsed: collapsed });
  },

  setSidebarWidth: (width) => {
    const next = clampSidebarWidth(width);
    writeStoredString(SIDEBAR_WIDTH_KEY, String(next));
    set({ sidebarWidth: next });
  },

  setNotificationsEnabled: (enabled) => {
    writeStoredString(NOTIFICATIONS_STORAGE_KEY, enabled ? "1" : "0");
    set({ notificationsEnabled: enabled });
  },

  setWorktreeDiffMode: (mode) => {
    writeStoredString(WORKTREE_DIFF_MODE_KEY, mode);
    set({ worktreeDiffMode: mode });
  },

  setWorktreeFileView: (view) => {
    writeStoredString(WORKTREE_FILE_VIEW_KEY, view);
    set({ worktreeFileView: view });
  },

  setLastSelectedModel: (model) => {
    const next = model?.trim() || null;
    if (next) writeStoredString(LAST_SELECTED_MODEL_KEY, next);
    set({ lastSelectedModel: next });
  },

  setMobileDrawerOpen: (open) => set({ mobileDrawerOpen: open }),

  setMobileDrawerActive: (active) => set({ mobileDrawerActive: active }),

  setSubpageState: (open, changes, returnFocus) =>
    set((s) => ({
      subpageOpen: open,
      changesOpen: changes,
      dagDetailSheetOpen: open && !changes ? s.dagDetailSheetOpen : false,
      changesReturnFocus:
        returnFocus !== undefined ? returnFocus : s.changesReturnFocus,
    })),

  setComposerActionsOpen: (open) => set({ composerActionsOpen: open }),

  setDocketMenuOpen: (open) => set({ docketMenuOpen: open }),

  setCommandPaletteOpen: (open) => set({ commandPaletteOpen: open }),

  setSessionSearchOpen: (open) =>
    set((s) => ({
      sessionSearchOpen: open,
      highlightedEntryId: open ? s.highlightedEntryId : null,
    })),

  setHighlightedEntryId: (highlightedEntryId) => set({ highlightedEntryId }),

  setPairOpen: (open) => set({ pairOpen: open }),

  setPairError: (error) => set({ pairError: error }),

  setNewSessionOpen: (open) => set({ newSessionOpen: open }),

  setNewSessionRuntime: (runtime) => set({ newSessionRuntime: runtime }),

  setNewSessionWorktree: (worktree) => set({ newSessionWorktree: worktree }),

  setNewSessionCreating: (creating) => set({ newSessionCreating: creating }),

  setWorkspaceBrowser: (patch) =>
    set((s) => ({
      workspaceTrail: patch.trail ?? s.workspaceTrail,
      workspaceLocation: patch.location ?? s.workspaceLocation,
      workspaceFolders: patch.folders ?? s.workspaceFolders,
      workspaceStatus: patch.status ?? s.workspaceStatus,
      workspaceLoading: patch.loading ?? s.workspaceLoading,
    })),

  setDevicesSheet: (open, host, devices, connection) =>
    set((s) => ({
      devicesOpen: open,
      devicesHost: host !== undefined ? host : s.devicesHost,
      devicesList: devices !== undefined ? devices : s.devicesList,
      devicesUrl: connection?.url !== undefined ? connection.url : s.devicesUrl,
      devicesLoopbackOnly:
        connection?.loopbackOnly !== undefined
          ? connection.loopbackOnly
          : s.devicesLoopbackOnly,
      devicesPairingCode:
        connection?.pairingCode !== undefined
          ? connection.pairingCode
          : s.devicesPairingCode,
    })),

  openSketchDialog: (sid) =>
    set({
      sketchDialog: {
        open: true,
        sid,
        nodeId: undefined,
        error: "",
        navSeq: 0,
      },
    }),

  selectSketchNode: (nodeId) =>
    set((s) =>
      s.sketchDialog
        ? {
            sketchDialog: {
              ...s.sketchDialog,
              nodeId,
              navSeq: s.sketchDialog.navSeq + 1,
            },
          }
        : s,
    ),

  setSketchError: (sid, error) =>
    set((s) =>
      s.sketchDialog && s.sketchDialog.sid === sid
        ? { sketchDialog: { ...s.sketchDialog, error } }
        : s,
    ),

  closeSketchDialog: () => set({ sketchDialog: null }),

  setModelPicker: (picker) => set({ modelPicker: picker }),

  updateModelPicker: (patch) =>
    set((s) =>
      s.modelPicker ? { modelPicker: { ...s.modelPicker, ...patch } } : s,
    ),

  openToolOverlay: (item) => set({ toolOverlayItem: item }),

  closeToolOverlay: () => set({ toolOverlayItem: null }),

  openImageLightbox: (url, name, sub) =>
    set({
      lightbox: {
        open: true,
        url,
        name: name || "image.png",
        sub: sub || "",
        zoomed: false,
      },
    }),

  closeImageLightbox: () =>
    set((s) => ({ lightbox: { ...s.lightbox, open: false, zoomed: false } })),

  toggleLightboxZoom: () =>
    set((s) => ({ lightbox: { ...s.lightbox, zoomed: !s.lightbox.zoomed } })),

  showToast: (msg) => {
    if (toastTimer !== null) clearTimeout(toastTimer);
    set({ toastMessage: msg, toastVisible: true });
    toastTimer = setTimeout(() => {
      toastTimer = null;
      useUiStore.setState({ toastVisible: false });
    }, 2400);
  },

  hideToast: () => {
    if (toastTimer !== null) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    set({ toastVisible: false });
  },

  setMobileKeyboardOpen: (open) => set({ mobileKeyboardOpen: open }),

  setTranscriptPinned: (pinned) =>
    set((s) => {
      const nextUnread = pinned ? false : s.hasUnreadBelow;
      if (s.transcriptPinned === pinned && s.hasUnreadBelow === nextUnread) {
        return s;
      }
      return { transcriptPinned: pinned, hasUnreadBelow: nextUnread };
    }),

  setHasUnreadBelow: (unread) =>
    set((s) => (s.hasUnreadBelow === unread ? s : { hasUnreadBelow: unread })),

  pushBackgroundAlert: (alert) =>
    set({ backgroundAlert: { ...alert, id: ++nextAlertId } }),

  clearBackgroundAlert: () => set({ backgroundAlert: null }),

  setSelectedDag: (graphId, nodeId) =>
    set({ selectedDagGraphId: graphId, selectedDagNodeId: nodeId }),

  setDagDetailSheetOpen: (dagDetailSheetOpen) => set({ dagDetailSheetOpen }),

  requestPinTranscript: () =>
    set((s) => ({ pinTranscriptSeq: s.pinTranscriptSeq + 1 })),

  requestRevealWorktreeQuestion: () =>
    set((s) => ({
      revealWorktreeQuestionSeq: s.revealWorktreeQuestionSeq + 1,
    })),

  reset: () => {
    if (toastTimer !== null) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    nextAlertId = 0;
    set(createInitialUiData());
  },
}));
