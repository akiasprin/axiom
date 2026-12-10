import { useEffect, useRef } from "react";
import type { BridgeSlashCommandSpec } from "../../types.ts";

interface SlashCommandMenuProps {
  matches: BridgeSlashCommandSpec[];
  selectedIndex: number;
  disabled: boolean;
  onSelect: (command: BridgeSlashCommandSpec) => void;
}

export function SlashCommandMenu({
  matches,
  selectedIndex,
  disabled,
  onSelect,
}: SlashCommandMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const selected = menuRef.current?.children[selectedIndex] as
      HTMLElement | undefined;
    selected?.scrollIntoView?.({ block: "nearest" });
  }, [selectedIndex, matches.length]);

  return (
    <div
      ref={menuRef}
      className="command-panel"
      id="command-menu"
      aria-label="Slash commands"
      hidden={matches.length === 0}
    >
      {matches.map((command, index) => (
        <button
          key={command.name}
          type="button"
          className="command-option"
          disabled={disabled}
          data-selected={String(index === selectedIndex)}
          onClick={() => onSelect(command)}
        >
          <code>{command.usage}</code>
          <span>{command.description}</span>
        </button>
      ))}
    </div>
  );
}
