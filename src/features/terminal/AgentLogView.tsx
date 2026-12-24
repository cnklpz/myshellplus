// Read-only terminal showing the commands an MCP agent ran on one host, laid out like a shell session.
// The log lives in the Rust core (agent_log.rs): it is replayed on mount, then followed via "agent-exec".
// Live commands are typed out, a spinner runs until they finish, and the view's edge glows meanwhile.
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { Terminal } from "@xterm/xterm";
import { Copy, Eraser, SquareTerminal, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Empty, toast } from "../../components/ui";
import { type AgentExec, api, errMsg } from "../../lib/api";
import { copyText } from "../../lib/clipboard";
import { onTauriEvent } from "../../lib/events";
import { fmtMs } from "../../lib/format";
import { onThemeChange, termTheme } from "../../lib/themes";
import { useApp } from "../../store";
import { savedFontSize, TERM_OPTIONS } from "./config";
import { useContextMenu } from "./ContextMenu";
import { showTerminal } from "./open";

const DIM = "\x1b[2m";
const BOLD = "\x1b[1m";
const RED = "\x1b[31m";
const CYAN = "\x1b[36m";
const RESET = "\x1b[0m";
const SHOW_CURSOR = "\x1b[?25h";
const HIDE_CURSOR = "\x1b[?25l";
const CLEAR_LINE = "\r\x1b[2K";
const SPIN = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
/** A replayed entry started this recently and still running is animated as if live. */
const FRESH_MS = 3000;
/** Typing a command takes at most this many frames of TYPE_MS, however long it is. */
const TYPE_FRAMES = 40;
const TYPE_MS = 18;
/** Output of a live command is revealed in at most this many chunks. */
const OUT_CHUNKS = 16;
const OUT_MS = 24;

const crlf = (s: string) => s.replace(/\r?\n/g, "\r\n");
const clock = (ms: number) => new Date(ms).toLocaleTimeString("zh-CN", { hour12: false });
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Point the Agent tab at the host an agent starts a command on (without stealing focus), and
 *  keep the per-host count of running commands that drives the glow. */
export function installAgentTabWatcher(): () => void {
  const running = new Map<number, string>(); // exec id -> host id
  const publish = () => {
    const counts: Record<string, number> = {};
    running.forEach((h) => (counts[h] = (counts[h] ?? 0) + 1));
    useApp.getState().setAgentRunning(counts);
  };
  const un = onTauriEvent<AgentExec>("agent-exec", (e) => {
    const p = e.payload;
    if (p.finished === null) {
      running.set(p.id, p.hostId);
      useApp.getState().openAgentTab(p.hostId, false);
    } else if (!running.delete(p.id)) return;
    publish();
  });
  return () => {
    un();
    useApp.getState().setAgentRunning({});
  };
}

/** Writes entries to xterm once each: the header on start, the output when finished. Writes are
 *  queued so a command being typed out is never interleaved with another entry. */
class Writer {
  private state = new Map<number, "started" | "done">();
  /** printed, not finished: id -> start time */
  private running = new Map<number, number>();
  private last = 0;
  private chain = Promise.resolve();
  private queued = 0;
  private spinShown = false;
  private frame = 0;
  private timer: number;
  private disposed = false;
  count = 0;

  constructor(
    private term: Terminal,
    private onCount: (n: number) => void,
  ) {
    this.timer = window.setInterval(() => this.tick(), 90);
  }

  dispose() {
    this.disposed = true;
    clearInterval(this.timer);
  }

  /** `live`: animate it (typed command, revealed output) instead of printing at once. */
  put(e: AgentExec, live: boolean) {
    this.queued++;
    this.chain = this.chain.then(async () => {
      try {
        if (!this.disposed) await this.apply(e, live);
      } catch {
        /* terminal disposed mid-write */
      } finally {
        this.queued--;
      }
    });
  }

  private write(s: string) {
    if (this.disposed) return;
    this.term.write(s);
    this.term.scrollToBottom();
  }

  /** Spinner line under the newest running command, drawn only while nothing else is writing. */
  private tick() {
    if (this.disposed || this.queued > 0 || this.running.size === 0) return;
    const started = this.running.get(this.last) ?? Math.max(...this.running.values());
    this.frame = (this.frame + 1) % SPIN.length;
    // Not via write(): redrawing in place must not pull back a user who scrolled up to read.
    this.term.write(`${CLEAR_LINE}${CYAN}${SPIN[this.frame]}${RESET} ${DIM}执行中 ${fmtMs(Date.now() - started)}${RESET}`);
    this.spinShown = true;
  }

  private clearSpin() {
    if (!this.spinShown) return;
    this.write(CLEAR_LINE);
    this.spinShown = false;
  }

  private async header(e: AgentExec, cont: boolean, type: boolean) {
    this.write(`${DIM}[${clock(e.started)}] Agent${cont ? "（续）" : ""}${RESET} ${BOLD}${CYAN}$${RESET} ${BOLD}`);
    const cmd = crlf(e.command.trimEnd()); // agents often end it with a newline: no blank line under it
    if (type) {
      const chars = Array.from(cmd);
      const step = Math.max(1, Math.ceil(chars.length / TYPE_FRAMES));
      this.write(SHOW_CURSOR);
      for (let i = 0; i < chars.length && !this.disposed; i += step) {
        this.write(chars.slice(i, i + step).join(""));
        await sleep(TYPE_MS);
      }
      this.write(HIDE_CURSOR);
    } else {
      this.write(cmd);
    }
    this.write(`${RESET}\r\n`);
    this.last = e.id;
  }

  private async apply(e: AgentExec, live: boolean) {
    const st = this.state.get(e.id);
    if (st === "done") return;
    this.clearSpin();
    if (!st) {
      this.count++;
      this.onCount(this.count);
      this.state.set(e.id, "started");
      await this.header(e, false, live && e.finished === null);
      if (e.finished === null) this.running.set(e.id, e.started);
    }
    if (e.finished === null) return;
    this.running.delete(e.id);
    // Another command printed its header since: repeat this one's so the output isn't misattributed.
    if (this.last !== e.id) await this.header(e, true, false);
    let out = "";
    if (e.stdout) out += crlf(e.stdout);
    if (e.stderr) out += (out && !out.endsWith("\n") ? "\r\n" : "") + crlf(e.stderr);
    if (out && !out.endsWith("\n")) out += "\r\n";
    const notes: string[] = [];
    if (e.error) notes.push(e.error);
    else if (e.exitCode !== null && e.exitCode !== 0) notes.push(`退出码 ${e.exitCode}`);
    if (e.truncated) notes.push("输出已截断");
    if (notes.length) out += `${e.error || e.exitCode ? RED : DIM}[${notes.join(" · ")}]${RESET}\r\n`;
    this.state.set(e.id, "done");
    this.last = 0;
    if (live) {
      const lines = out.split(/(?<=\n)/);
      const per = Math.max(1, Math.ceil(lines.length / OUT_CHUNKS));
      for (let i = 0; i < lines.length && !this.disposed; i += per) {
        this.write(lines.slice(i, i + per).join(""));
        if (i + per < lines.length) await sleep(OUT_MS);
      }
      this.write("\r\n");
    } else {
      this.write(out + "\r\n");
    }
  }
}

export function AgentLogView({ hostId, active }: { hostId: string; active: boolean }) {
  const busy = useApp((s) => (s.agentRunning[hostId] ?? 0) > 0);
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
    term.write(HIDE_CURSOR); // no cursor: nothing can be typed here (shown only while a command is typed out)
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
    const w = new Writer(term, (n) => {
      if (!disposed) setCount(n);
    });
    // Events that arrive before the replay are held and applied after it, in order.
    let pending: AgentExec[] | null = [];
    const replay = (e: AgentExec) => w.put(e, e.finished === null && Date.now() - e.started < FRESH_MS);
    const live = (e: AgentExec) => w.put(e, true);
    const un = onTauriEvent<AgentExec>("agent-exec", (ev) => {
      if (disposed || ev.payload.hostId !== hostId) return;
      if (pending) pending.push(ev.payload);
      else live(ev.payload);
    });
    const unClear = onTauriEvent<string>("agent-exec-cleared", (ev) => {
      if (!disposed && ev.payload === hostId) setGen((g) => g + 1);
    });
    api
      .agentExecList(hostId)
      .then((list) => {
        if (disposed) return;
        list.forEach(replay);
        pending?.forEach(live);
        pending = null;
      })
      .catch((e) => {
        if (disposed) return;
        toast(errMsg(e), "error");
        pending?.forEach(live);
        pending = null;
      });

    return () => {
      disposed = true;
      w.dispose();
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
    <div className={"term-view agent-glow" + (busy ? " busy" : "")} style={{ display: active ? "flex" : "none" }}>
      <div
        className="term-wrap"
        onContextMenu={(e) =>
          menu.open(e, [
            { label: "复制", icon: <Copy />, hint: "Ctrl+Shift+C", disabled: !termRef.current?.hasSelection(), onSelect: copySel },
            "sep",
            { label: "打开终端", icon: <SquareTerminal />, onSelect: () => void showTerminal(hostId) },
            { label: "清空记录", icon: <Eraser />, disabled: count === 0, onSelect: () => void clear() },
            "sep",
            { label: "关闭", icon: <X />, onSelect: () => useApp.getState().closeAgentTab() },
          ])
        }
      >
        <div className="term-host" ref={hostRef} />
        {count === 0 && <Empty sm className="term-empty" text="暂无 Agent 命令" />}
      </div>
      <div className="term-toolbar">
        <button className="term-tool" onClick={() => void showTerminal(hostId)}>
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
