(() => {
  let light = false;
  try {
    light = localStorage.getItem("axiom_bridge_theme") === "light";
  } catch {
    light = false;
  }
  document.documentElement.dataset.theme = light ? "light" : "dark";
  document
    .querySelector('meta[name="color-scheme"]')
    ?.setAttribute("content", light ? "light" : "dark");
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute("content", light ? "#fcfcfd" : "#19191b");
  if (
    typeof history !== "undefined" &&
    history &&
    "scrollRestoration" in history
  ) {
    history.scrollRestoration = "manual";
  }
})();
