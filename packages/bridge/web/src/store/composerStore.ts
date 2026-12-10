import { create } from "zustand";
import {
  createJSONStorage,
  persist,
  type StateStorage,
} from "zustand/middleware";
import type { BridgeAttachmentMeta } from "../../../src/protocol_types.ts";

export const COMPOSER_STORAGE_KEY = "axiom_bridge_composer_v1";
const MAX_PERSISTED_KEYS = 30;

export interface PendingDraftImage extends BridgeAttachmentMeta {
  url: string;
}

export interface CommandFeedbackEntry {
  output: string;
  permissions?: readonly string[];
}

export interface SendFeedbackEntry {
  id: string;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface QuestionDraftEntry {
  optionId?: string | null;
  customText?: string;
}

function trimRecord<T>(record: Record<string, T>): Record<string, T> {
  const entries = Object.entries(record);
  if (entries.length <= MAX_PERSISTED_KEYS) return record;
  return Object.fromEntries(entries.slice(-MAX_PERSISTED_KEYS));
}

const safeLocalStorage: StateStorage = {
  getItem: (name) => {
    try {
      return localStorage.getItem(name);
    } catch {
      return null;
    }
  },
  setItem: (name, value) => {
    try {
      localStorage.setItem(name, value);
    } catch {
      // Ignore quota or private-browsing storage errors.
    }
  },
  removeItem: (name) => {
    try {
      localStorage.removeItem(name);
    } catch {
      // Ignore storage errors.
    }
  },
};

export interface ComposerState {
  drafts: Record<string, string>;
  pendingImages: Record<string, PendingDraftImage[]>;
  sendingSessions: Record<string, boolean>;
  mailboxPending: Record<string, boolean>;
  mailboxExpanded: Record<string, boolean>;
  commandFeedback: Record<string, CommandFeedbackEntry>;
  sendFeedback: Record<string, SendFeedbackEntry>;
  questionDrafts: Record<string, QuestionDraftEntry>;
  lastUserSent: Record<string, string>;
  dismissedSlashDraft: string | null;
  selectedSlashIndex: number;
  composingDraft: boolean;

  setDraft: (sid: string, text: string) => void;
  deleteDraft: (sid: string) => void;
  addPendingImage: (sid: string, image: PendingDraftImage) => void;
  removePendingImage: (sid: string, imageId: string) => void;
  removePendingImages: (sid: string, imageIds: string[]) => void;
  setSending: (sid: string, sending: boolean) => void;
  setMailboxPending: (sid: string, pending: boolean) => void;
  toggleMailboxExpanded: (sid: string) => void;
  setMailboxExpanded: (sid: string, expanded: boolean) => void;
  setCommandFeedback: (sid: string, feedback: CommandFeedbackEntry) => void;
  clearCommandFeedback: (sid: string | null | undefined) => void;
  setSendFeedback: (sid: string, feedback: SendFeedbackEntry) => void;
  clearSendFeedback: (sid: string, feedback?: SendFeedbackEntry) => void;
  setQuestionDraft: (key: string, patch: QuestionDraftEntry) => void;
  deleteQuestionDraft: (key: string) => void;
  setLastUserSent: (sid: string, text: string) => void;
  setDismissedSlashDraft: (draft: string | null) => void;
  setSelectedSlashIndex: (index: number) => void;
  setComposingDraft: (composing: boolean) => void;
  resetComposerUiForSwitch: () => void;
  reset: () => void;
}

function createInitialComposerData() {
  return {
    drafts: {} as Record<string, string>,
    pendingImages: {} as Record<string, PendingDraftImage[]>,
    sendingSessions: {} as Record<string, boolean>,
    mailboxPending: {} as Record<string, boolean>,
    mailboxExpanded: {} as Record<string, boolean>,
    commandFeedback: {} as Record<string, CommandFeedbackEntry>,
    sendFeedback: {} as Record<string, SendFeedbackEntry>,
    questionDrafts: {} as Record<string, QuestionDraftEntry>,
    lastUserSent: {} as Record<string, string>,
    dismissedSlashDraft: null as string | null,
    selectedSlashIndex: -1,
    composingDraft: false,
  };
}

export const useComposerStore = create<ComposerState>()(
  persist(
    (set, get) => ({
      ...createInitialComposerData(),

      setDraft: (sid, text) =>
        set((s) => ({
          drafts: trimRecord({ ...s.drafts, [sid]: text }),
        })),

      deleteDraft: (sid) =>
        set((s) => {
          if (!Object.hasOwn(s.drafts, sid)) return s;
          const next = { ...s.drafts };
          delete next[sid];
          return { drafts: next };
        }),

      addPendingImage: (sid, image) =>
        set((s) => ({
          pendingImages: {
            ...s.pendingImages,
            [sid]: [...(s.pendingImages[sid] ?? []), image],
          },
        })),

      removePendingImage: (sid, imageId) =>
        set((s) => {
          const remaining = (s.pendingImages[sid] ?? []).filter(
            (item) => item.id !== imageId,
          );
          const next = { ...s.pendingImages };
          if (remaining.length) next[sid] = remaining;
          else delete next[sid];
          return { pendingImages: next };
        }),

      removePendingImages: (sid, imageIds) =>
        set((s) => {
          const idSet = new Set(imageIds);
          const remaining = (s.pendingImages[sid] ?? []).filter(
            (item) => !idSet.has(item.id),
          );
          const next = { ...s.pendingImages };
          if (remaining.length) next[sid] = remaining;
          else delete next[sid];
          return { pendingImages: next };
        }),

      setSending: (sid, sending) =>
        set((s) => {
          const next = { ...s.sendingSessions };
          if (sending) next[sid] = true;
          else delete next[sid];
          return { sendingSessions: next };
        }),

      setMailboxPending: (sid, pending) =>
        set((s) => {
          const next = { ...s.mailboxPending };
          if (pending) next[sid] = true;
          else delete next[sid];
          return { mailboxPending: next };
        }),

      toggleMailboxExpanded: (sid) =>
        set((s) => {
          const next = { ...s.mailboxExpanded };
          if (next[sid]) delete next[sid];
          else next[sid] = true;
          return { mailboxExpanded: next };
        }),

      setMailboxExpanded: (sid, expanded) =>
        set((s) => {
          if (Boolean(s.mailboxExpanded[sid]) === expanded) return s;
          const next = { ...s.mailboxExpanded };
          if (expanded) next[sid] = true;
          else delete next[sid];
          return { mailboxExpanded: next };
        }),

      setCommandFeedback: (sid, feedback) =>
        set((s) => ({
          commandFeedback: { ...s.commandFeedback, [sid]: feedback },
        })),

      clearCommandFeedback: (sid) => {
        if (!sid) return;
        set((s) => {
          if (!Object.hasOwn(s.commandFeedback, sid)) return s;
          const next = { ...s.commandFeedback };
          delete next[sid];
          return { commandFeedback: next };
        });
      },

      setSendFeedback: (sid, feedback) => {
        const prev = get().sendFeedback[sid];
        if (prev && prev !== feedback && prev.timer !== null) {
          clearTimeout(prev.timer);
        }
        set((s) => ({
          sendFeedback: { ...s.sendFeedback, [sid]: feedback },
        }));
      },

      clearSendFeedback: (sid, feedback) => {
        const current = get().sendFeedback[sid];
        if (!current || (feedback && current !== feedback)) return;
        if (current.timer !== null) clearTimeout(current.timer);
        set((s) => {
          if (!Object.hasOwn(s.sendFeedback, sid)) return s;
          const next = { ...s.sendFeedback };
          delete next[sid];
          return { sendFeedback: next };
        });
      },

      setQuestionDraft: (key, patch) =>
        set((s) => ({
          questionDrafts: trimRecord({
            ...s.questionDrafts,
            [key]: { ...s.questionDrafts[key], ...patch },
          }),
        })),

      deleteQuestionDraft: (key) =>
        set((s) => {
          if (!Object.hasOwn(s.questionDrafts, key)) return s;
          const next = { ...s.questionDrafts };
          delete next[key];
          return { questionDrafts: next };
        }),

      setLastUserSent: (sid, text) =>
        set((s) => ({
          lastUserSent: trimRecord({ ...s.lastUserSent, [sid]: text }),
        })),

      setDismissedSlashDraft: (draft) => set({ dismissedSlashDraft: draft }),

      setSelectedSlashIndex: (index) => set({ selectedSlashIndex: index }),

      setComposingDraft: (composing) => set({ composingDraft: composing }),

      resetComposerUiForSwitch: () =>
        set({
          composingDraft: false,
          dismissedSlashDraft: null,
          selectedSlashIndex: -1,
        }),

      reset: () => {
        for (const feedback of Object.values(get().sendFeedback)) {
          if (feedback.timer !== null) clearTimeout(feedback.timer);
        }
        set(createInitialComposerData());
        safeLocalStorage.removeItem(COMPOSER_STORAGE_KEY);
      },
    }),
    {
      name: COMPOSER_STORAGE_KEY,
      storage: createJSONStorage(() => safeLocalStorage),
      partialize: (state) => ({
        drafts: trimRecord(state.drafts),
        questionDrafts: trimRecord(state.questionDrafts),
        lastUserSent: trimRecord(state.lastUserSent),
      }),
    },
  ),
);
