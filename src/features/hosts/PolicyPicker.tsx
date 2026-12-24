// Agent policy radio group, shared by the host editor and the Agent page's policy dialog.
import type { AgentPolicy } from "../../lib/api";
import "./hosts.css";

export const POLICIES: { id: AgentPolicy; label: string; desc: string }[] = [
  { id: "deny", label: "禁止", desc: "Agent 不可见" },
  { id: "readonly", label: "只读", desc: "仅允许查看类命令" },
  { id: "ask", label: "询问", desc: "每次操作需确认" },
  { id: "auto", label: "自动", desc: "仅危险命令需确认" },
  { id: "full", label: "完全", desc: "危险命令也直接执行" },
];

export function PolicyPicker({ value, onChange }: { value: AgentPolicy; onChange: (p: AgentPolicy) => void }) {
  return (
    <div className="he-options" role="radiogroup">
      {POLICIES.map((p) => (
        <button
          key={p.id}
          type="button"
          role="radio"
          aria-checked={value === p.id}
          className={"he-option" + (value === p.id ? " on" : "")}
          onClick={() => onChange(p.id)}
        >
          <span className="he-radio" />
          <span className="he-option-title">{p.label}</span>
          <span className="he-option-desc ellipsis">{p.desc}</span>
        </button>
      ))}
    </div>
  );
}
