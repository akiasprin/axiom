import { useEffect } from "react";
import {
  closeModelPicker,
  closeNewSession,
  setSubpageOpen,
} from "../api/sync.ts";
import { useTranscriptStore } from "../store/transcriptStore.ts";
import { useUiStore } from "../store/uiStore.ts";

export function useKeyboardShortcuts(): void {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const sketchDialog = document.getElementById(
        "sketch-graph",
      ) as HTMLDialogElement | null;
      if (sketchDialog?.open) return;

      const ui = useUiStore.getState();

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        ui.setCommandPaletteOpen(!ui.commandPaletteOpen);
      } else if (
        (e.metaKey || e.ctrlKey) &&
        e.shiftKey &&
        e.key.toLowerCase() === "f"
      ) {
        if (!useTranscriptStore.getState().meta) return;
        e.preventDefault();
        ui.setSessionSearchOpen(!ui.sessionSearchOpen);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "b") {
        e.preventDefault();
        ui.toggleSidebarCollapsed();
      } else if ((e.metaKey || e.ctrlKey) && e.key === ".") {
        e.preventDefault();
        setSubpageOpen(!ui.subpageOpen);
      } else if (e.key === "Escape") {
        if (ui.commandPaletteOpen) {
          ui.setCommandPaletteOpen(false);
          return;
        }
        if (ui.sessionSearchOpen) {
          ui.setSessionSearchOpen(false);
          ui.setHighlightedEntryId(null);
          return;
        }
        if (ui.docketMenuOpen) {
          ui.setDocketMenuOpen(false);
          document
            .getElementById("btn-docket-more")
            ?.focus({ preventScroll: true });
          return;
        }
        if (closeModelPicker(true)) return;
        if (ui.composerActionsOpen) {
          ui.setComposerActionsOpen(false);
          document
            .getElementById("btn-composer-actions")
            ?.focus({ preventScroll: true });
          return;
        }
        if (ui.lightbox.open) ui.closeImageLightbox();
        else if (ui.toolOverlayItem) ui.closeToolOverlay();
        else if (ui.newSessionOpen) closeNewSession();
        else if (ui.devicesOpen) ui.setDevicesSheet(false);
        else if (ui.dagDetailSheetOpen) ui.setDagDetailSheetOpen(false);
        else if (ui.subpageOpen) setSubpageOpen(false);
        else if (ui.mobileDrawerOpen) ui.setMobileDrawerOpen(false);
      }
    };

    const closeOutsideMenus = (event: Event) => {
      const target = event.target as HTMLElement | null;
      const ui = useUiStore.getState();
      if (
        ui.composerActionsOpen &&
        !target?.closest?.("#composer-actions-wrap")
      ) {
        ui.setComposerActionsOpen(false);
      }
      if (
        ui.modelPicker?.open &&
        !target?.closest?.("#btn-model, #model-picker")
      ) {
        closeModelPicker();
      }
    };

    const closeOutsideDocket = (event: Event) => {
      const target = event.target as Node | null;
      const ui = useUiStore.getState();
      if (!ui.docketMenuOpen) return;
      const container = document.getElementById("docket-actions");
      if (container && (!target || !container.contains(target))) {
        ui.setDocketMenuOpen(false);
      }
    };

    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("click", closeOutsideMenus);
    document.addEventListener("focusin", closeOutsideMenus);
    document.addEventListener("pointerdown", closeOutsideDocket);
    document.addEventListener("focusin", closeOutsideDocket);

    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("click", closeOutsideMenus);
      document.removeEventListener("focusin", closeOutsideMenus);
      document.removeEventListener("pointerdown", closeOutsideDocket);
      document.removeEventListener("focusin", closeOutsideDocket);
    };
  }, []);
}
