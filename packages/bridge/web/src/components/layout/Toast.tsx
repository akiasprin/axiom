import { useUiStore } from "../../store/uiStore.ts";

export function Toast() {
  const message = useUiStore((s) => s.toastMessage);
  const visible = useUiStore((s) => s.toastVisible);

  return (
    <div className="m-toast" id="m-toast" role="status" hidden={!visible}>
      {message}
    </div>
  );
}
