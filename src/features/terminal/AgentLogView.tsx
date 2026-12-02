// Read-only terminal showing the commands an MCP agent ran on one host, laid out like a shell session.
// The log lives in the Rust core (agent_log.rs): it is replayed on mount, then followed via "agent-exec".
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { Terminal } from "@xterm/xterm";
import { Copy, Eraser, SquareTerminal, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Empty, toast } from "../../components/ui";
import { type AgentExec, api, errMsg } from "../../lib/api";
import { copyText } from "../../lib/clipboard";
import { onTauriEvent } from "../../lib/events";
import { onThemeChange, termTheme } from "../../lib/themes";
import { useApp } from "../../store";
import { savedFontSize, TERM_OPTIONS } from "./config";
import { useContextMenu } from "./ContextMenu";
import { openTerminal } from "./open";

const DIM = "\x1b[2m";
const BOLD = "\x1b[1m";
const RED = "\x1b[31m";
const RESET = "\x1b[0m";

const crlf = (s: string) => s.replace(/\r?\n/g, "\r\n");
const clock = (ms: number) => new Date(ms).toLocaleTimeString("zh-CN", { hour12: false });

/** Open a host's Agent tab whenever an agent starts a command there (without stealing focus). */
export function installAgentTabWatcher(): () => void {
  return onTauriEvent<AgentExec>("agent-exec", (e) => {
    if (e.payload.finished === null) useApp.getState().openAgentTab(e.payload.hostId, false);
  });
}

/** Writes entries to xterm once each: the header on start, the output when finished. */
class Writer {
  private state = new Map<number, "started" | "done">();
  private last = 0;
  count = 0;
  constructor(private term: Terminal) {}

  private header(e: AgentExec, cont: boolean) {
    this.term.write(`${DIM}[${clock(e.started)}] Agent${cont ? "（续）" : ""}${RESET} ${BOLD}$ ${crlf(e.command)}${RESET}\r\n`);
    this.last = e.id;
  }

  put(e: AgentExec) {
    const st = this.state.get(e.id);
    if (st === "done") return;
    if (!st) {
      this.count++;
      this.header(e, false);
      this.state.set(e.id, "started");
    }
    if (e.finished === null) return;
    // Another command printed its header since: repeat this one's so the output isn't misattributed.
    if (this.last !== e.id) this.header(e, true);
    let out = "";
    if (e.stdout) out += crlf(e.stdout);
    if (e.stderr) out += (out && !out.endsWith("\n") ? "\r\n" : "") + crlf(e.stderr);
    if (out && !out.endsWith("\n")) out += "\r\n";
    const notes: string[] = [];
    if (e.error) notes.push(e.error);
    else if (e.exitCode !== null && e.exitCode !== 0) notes.push(`退出码 ${e.exitCode}`);
    if (e.truncated) notes.push("输出已截断");
    if (notes.length) out += `${e.error || e.exitCode ? RED : DIM}[${notes.join(" · ")}]${RESET}\r\n`;
    this.term.write(out + "\r\n");
    this.state.set(e.id, "done");
    this.last = 0;
  }
}

export function AgentLogView({ hostId, active }: { hostId: string; active: boolean }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<() => void>(() => {});
  const [count, setCount] = useState(0);
  // Bumped when the log is cleared, to rebuild the terminal from it.
  const [gen, setGen] = useState(0);
  const menu = useContextMenu();

  useEffect(() => {
    const hostEl = hostRef.current!;
    let disposed = false;
    const term = new Terminal({ ...TERM_OPTIONS, fontSize: savedFontSize(), theme: termTheme(), disableStdin: true, cursorBlink: false });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = "11";
    term.open(hostEl);
    term.write("\x1b[?25l"); // no cursor: nothing can be typed here
    termRef.current = term;
    const doFit = () => {
      if (disposed || hostEl.offsetParent === null) return;
      try {
        fit.fit();
      } catch {
        /* not measurable yet */
      }
    };
    fitRef.current = doFit;
    doFit();
    const ro = new ResizeObserver(doFit);
    ro.observe(hostEl);
    const unTheme = onThemeChange((t) => {
      term.options.theme = termTheme(t);
    });
    const onFont = () => {
      term.options.fontSize = savedFontSize();
      doFit();
    };
    window.addEventListener("term-font-change", onFont);
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type === "keydown" && ev.ctrlKey && ev.shiftKey && ev.code === "KeyC") {
        const s = term.getSelection();
        if (s) void copyText(s, "", { silent: true });
        return false;
      }
      return true;
    });

    setCount(0);
    const w = new Writer(term);
    // Events that arrive before the replay are held and applied after it, in order.
    let pending: AgentExec[] | null = [];
    const put = (e: AgentExec) => {
      w.put(e);
      setCount(w.count);
      term.scrollToBottom();
    };
    const un = onTauriEvent<AgentExec>("agent-exec", (ev) => {
      if (disposed || ev.payload.hostId !== hostId) return;
      if (pending) pending.push(ev.payload);
      else put(ev.payload);
    });
    const unClear = onTauriEvent<string>("agent-exec-cleared", (ev) => {
      if (!disposed && ev.payload === hostId) setGen((g) => g + 1);
    });
    api
      .agentExecList(hostId)
      .then((list) => {
        if (disposed) return;
        list.forEach(put);
        pending?.forEach(put);
        pending = null;
      })
      .catch((e) => {
        if (disposed) return;
        toast(errMsg(e), "error");
        pending?.forEach(put);
        pending = null;
      });

    return () => {
      disposed = true;
      un();
      unClear();
      ro.disconnect();
      unTheme();
      window.removeEventListener("term-font-change", onFont);
      termRef.current = null;
      term.dispose();
    };
  }, [hostId, gen]);

  // Hidden tabs can't be measured: refit when shown.
  useEffect(() => {
    if (!active) return;
    const raf = requestAnimationFrame(() => fitRef.current());
    return () => cancelAnimationFrame(raf);
  }, [active]);

  const clear = async () => {
    try {
      await api.agentExecClear(hostId); // the view rebuilds on "agent-exec-cleared"
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const copySel = () => {
    const s = termRef.current?.getSelection();
    if (s) void copyText(s, "");
  };

  return (
    <div className="term-view" style={{ display: active ? "flex" : "none" }}>
      <div
        className="term-wrap"
        onContextMenu={(e) =>
          menu.open(e, [
            { label: "复制", icon: <Copy />, hint: "Ctrl+Shift+C", disabled: !termRef.current?.hasSelection(), onSelect: copySel },
            "sep",
            { label: "打开终端", icon: <SquareTerminal />, onSelect: () => void openTerminal(hostId) },
            { label: "清空记录", icon: <Eraser />, disabled: count === 0, onSelect: () => void clear() },
            "sep",
            { label: "关闭", icon: <X />, onSelect: () => useApp.getState().closeAgentTab(hostId) },
          ])
        }
      >
        <div className="term-host" ref={hostRef} />
        {count === 0 && <Empty sm className="term-empty" text="暂无 Agent 命令" />}
      </div>
      <div className="term-toolbar">
        <button className="term-tool" onClick={() => void openTerminal(hostId)}>
          <SquareTerminal />
          打开终端
        </button>
        <button className="term-tool" disabled={count === 0} onClick={() => void clear()}>
          <Eraser />
          清空记录
        </button>
      </div>
      {menu.node}
    </div>
  );
}
