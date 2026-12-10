import { useEffect } from "react";
import { isMobileViewport } from "../lib/format.ts";
import { useUiStore } from "../store/uiStore.ts";

export function useTheme(): void {
  const theme = useUiStore((s) => s.theme);
  const drawerOpen = useUiStore((s) => s.mobileDrawerOpen);

  useEffect(() => {
    const light = theme === "light";
    const drawer = drawerOpen && isMobileViewport();
    document.documentElement.dataset.theme = light ? "light" : "dark";
    document
      .querySelector('meta[name="color-scheme"]')
      ?.setAttribute("content", light ? "light" : "dark");
    // Align Safari/PWA chrome tinting with the drawer's target state so its
    // transition overlaps the closing motion instead of flashing after settle.
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute(
        "content",
        drawer
          ? light
            ? "#f0f0f2"
            : "#252527"
          : light
            ? "#fcfcfd"
            : "#19191b",
      );
  }, [theme, drawerOpen]);
}
