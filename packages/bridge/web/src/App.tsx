import { Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { bootstrap } from "./api/sync.ts";
import { ErrorBoundary } from "./components/common/ErrorBoundary.tsx";
import { ComposerDock } from "./components/composer/ComposerDock.tsx";
import { Banners } from "./components/layout/Banners.tsx";
import { ChatHeader } from "./components/layout/ChatHeader.tsx";
import { Sidebar } from "./components/layout/Sidebar.tsx";
import { Toast } from "./components/layout/Toast.tsx";
import { ImageLightbox } from "./components/modals/ImageLightbox.tsx";
import { PairModal } from "./components/modals/PairModal.tsx";
import { BentoSubpage } from "./components/subpage/BentoSubpage.tsx";
import { ScrollToBottomButton } from "./components/transcript/ScrollToBottomButton.tsx";
import { SessionSearchBar } from "./components/transcript/SessionSearchBar.tsx";
import { TranscriptStream } from "./components/transcript/TranscriptStream.tsx";
import { useAttentionNotifications } from "./hooks/useAttentionNotifications.ts";
import { useKeyboardShortcuts } from "./hooks/useKeyboardShortcuts.ts";
import { useMobileViewport } from "./hooks/useMobileViewport.ts";
import { useSessionNavigation } from "./hooks/useSessionNavigation.ts";
import { useTheme } from "./hooks/useTheme.ts";
import { useTranscriptScroll } from "./hooks/useTranscriptScroll.ts";
import { createSplitComponent } from "./lib/lazy_component.tsx";
import { useUiStore } from "./store/uiStore.ts";

const { Component: LazyCommandPalette } = createSplitComponent(() =>
  import("./components/modals/CommandPalette.tsx").then((m) => ({
    default: m.CommandPalette,
  })),
);
const { Component: LazySketchGraphDialog } = createSplitComponent(() =>
  import("./components/modals/SketchGraphDialog.tsx").then((m) => ({
    default: m.SketchGraphDialog,
  })),
);
const { Component: LazyNewSessionSheet } = createSplitComponent(() =>
  import("./components/modals/NewSessionSheet.tsx").then((m) => ({
    default: m.NewSessionSheet,
  })),
);
const { Component: LazyDevicesSheet } = createSplitComponent(() =>
  import("./components/modals/DevicesSheet.tsx").then((m) => ({
    default: m.DevicesSheet,
  })),
);
const { Component: LazyToolDiffOverlay } = createSplitComponent(() =>
  import("./components/modals/ToolDiffOverlay.tsx").then((m) => ({
    default: m.ToolDiffOverlay,
  })),
);

export interface AppProps {
  autoBootstrap?: boolean;
}

export function App({ autoBootstrap = true }: AppProps) {
  const sidebarCollapsed = useUiStore((s) => s.sidebarCollapsed);
  const sidebarWidth = useUiStore((s) => s.sidebarWidth);
  const subpageOpen = useUiStore((s) => s.subpageOpen);
  const changesOpen = useUiStore((s) => s.changesOpen);
  const mobileKeyboardOpen = useUiStore((s) => s.mobileKeyboardOpen);
  const commandPaletteOpen = useUiStore((s) => s.commandPaletteOpen);
  const newSessionOpen = useUiStore((s) => s.newSessionOpen);
  const devicesOpen = useUiStore((s) => s.devicesOpen);
  const [newSessionMounted, setNewSessionMounted] = useState(false);
  const shellRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    shellRef.current?.style.setProperty("--sb-custom-w", `${sidebarWidth}px`);
  }, [sidebarWidth]);

  useEffect(() => {
    if (newSessionOpen && !newSessionMounted) setNewSessionMounted(true);
  }, [newSessionOpen, newSessionMounted]);

  useTheme();
  useMobileViewport();
  useTranscriptScroll();
  useSessionNavigation();
  useKeyboardShortcuts();
  useAttentionNotifications();

  useEffect(() => {
    if (autoBootstrap) void bootstrap();
  }, [autoBootstrap]);

  const shellClass = [
    "app-shell",
    sidebarCollapsed ? "sb-off" : "",
    subpageOpen ? "view-subpage" : "",
    subpageOpen && changesOpen ? "view-changes" : "",
    mobileKeyboardOpen ? "keyboard-open" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <ErrorBoundary label="Axiom Bridge">
      <div ref={shellRef} className={shellClass} id="app-shell">
        <Sidebar />

        <main className="chat-pane paper-col">
          <div className="chat-scroll" id="chat-scroll">
            <ChatHeader />
            <Banners />
            <SessionSearchBar />
            <TranscriptStream />
          </div>
          <ScrollToBottomButton />
          <ComposerDock />
        </main>

        <BentoSubpage />
      </div>

      {commandPaletteOpen ? (
        <Suspense fallback={null}>
          <LazyCommandPalette />
        </Suspense>
      ) : null}
      <PairModal />
      <Suspense fallback={null}>
        <LazySketchGraphDialog />
      </Suspense>
      {newSessionOpen || newSessionMounted ? (
        <Suspense fallback={null}>
          <LazyNewSessionSheet />
        </Suspense>
      ) : null}
      {devicesOpen ? (
        <Suspense fallback={null}>
          <LazyDevicesSheet />
        </Suspense>
      ) : null}
      <Suspense fallback={null}>
        <LazyToolDiffOverlay />
      </Suspense>
      <ImageLightbox />
      <Toast />
    </ErrorBoundary>
  );
}
