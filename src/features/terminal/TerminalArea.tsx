// Terminal tabs + xterm sessions, command prediction, AI command bar.
import {
  Activity, ArrowRightToLine, Bot, ChevronDown, Eraser, FolderOpen, ListX, PanelRight, Pencil, Plus, RotateCw, SquareTerminal, X,
  XCircle,
} from "lucide-react";
import { type CSSProperties, useEffect, useMemo, useRef, useState } from "react";
import { Confirm, Empty, SearchBox, toast } from "../../components/ui";
import { hostMenuItems, useHostDialogs } from "../hosts/hostMenu";
import { isMobile } from "../../lib/platform";
import { nameIsAddr, usePrivacy } from "../../lib/privacy";
import { api, errMsg } from "../../lib/api";
import { AGENT_TAB, type TermTab, useApp } from "../../store";
import { AgentLogView, installAgentTabWatcher } from "./AgentLogView";
import { installAiPredictWatcher } from "./config";
import { ConnectDialog } from "./ConnectDialog";
import { type MenuItem, useContextMenu } from "./ContextMenu";
import { closeTerminal, isPending, openTerminal, reopenTerminal, showTerminal } from "./open";
import { XTermView } from "./XTermView";
import "./terminal.css";

export function TerminalArea() {
  const tabs = useApp((s) => s.tabs);
  const agentHost = useApp((s) => s.agentHost);
  const activeTab = useApp((s) => s.activeTab);
  const view = useApp((s) => s.view);
  const setActiveTab = useApp((s) => s.setActiveTab);
  const [picker, setPicker] = useState(false);

  useEffect(() => installAiPredictWatcher(), []);
  useEffect(() => installAgentTabWatcher(), []);

  const connecting = view === "terminal" ? tabs.find((t) => t.id === activeTab && t.connect) : undefined;

  /** Close a session; if it was active, activate a neighbour. */
  const closeTab = (id: string) => {
    const { activeTab, tabs: vis } = useApp.getState();
    const idx = vis.findIndex((t) => t.id === id);
    const rest = vis.filter((t) => t.id !== id);
    closeTerminal(id);
    if (activeTab === id && rest.length) setActiveTab(rest[Math.min(idx, rest.length - 1)].id);
  };

  /** Ctrl+Tab / Ctrl+Shift+Tab: cycle through sessions. */
  const switchTab = (delta: number) => {
    const vis = useApp.getState().tabs;
    if (vis.length < 2) return;
    const idx = vis.findIndex((t) => t.id === useApp.getState().activeTab);
    setActiveTab(vis[(idx + delta + vis.length) % vis.length].id);
  };

  const menu = useContextMenu();
  const hostDialogs = useHostDialogs();
  const [renaming, setRenaming] = useState<string | null>(null);
  /** Bulk close waiting for confirmation (it would end several live sessions). */
  const [closing, setClosing] = useState<{ label: string; ids: string[] } | null>(null);

  /** Close several tabs; ask first when more than one of them is a live session. */
  const closeMany = (label: string, ids: string[]) => {
    if (liveCount(ids) > 1) setClosing({ label, ids });
    else ids.forEach(closeTab);
  };
  const liveCount = (ids: string[]) => useApp.getState().tabs.filter((x) => ids.includes(x.id) && x.alive).length;
  /** Dialog-opening items end with "…". */
  const closeLabel = (label: string, ids: string[]) => (liveCount(ids) > 1 ? label + "…" : label);

  const tabMenu = (t: TermTab): MenuItem[] => {
    const { tabs: all, hosts } = useApp.getState();
    const h = hosts.find((x) => x.id === t.hostId);
    const idx = all.findIndex((x) => x.id === t.id);
    const connecting = !!t.connect && !t.connect.error;
    const side = (p: "monitor" | "files") => {
      setActiveTab(t.id);
      useApp.getState().setPanelHost(t.hostId);
      useApp.getState().setSidePanel(p);
    };
    const others = all.filter((x) => x.id !== t.id).map((x) => x.id);
    const right = all.slice(idx + 1).map((x) => x.id);
    const every = all.map((x) => x.id);
    const own = {
      open: [{ label: "重新连接", icon: <RotateCw />, disabled: connecting || isPending(t.id), onSelect: () => void reopenTerminal(t.id) }],
      edit: [{ label: "重命名", icon: <Pencil />, onSelect: () => setRenaming(t.id) }],
      own: [
        { label: "服务器状态", icon: <Activity />, onSelect: () => side("monitor") },
        { label: "文件", icon: <FolderOpen />, onSelect: () => side("files") },
      ],
      tail: [
        { label: "关闭", icon: <X />, hint: "Ctrl+Shift+W", onSelect: () => closeTab(t.id) },
        { label: closeLabel("关闭其他", others), icon: <XCircle />, disabled: !others.length, onSelect: () => closeMany("关闭其他", others) },
        { label: closeLabel("关闭右侧", right), icon: <ArrowRightToLine />, disabled: !right.length, onSelect: () => closeMany("关闭右侧", right) },
        { label: closeLabel("关闭所有", every), icon: <ListX />, onSelect: () => closeMany("关闭所有", every) },
      ] as MenuItem[],
    };
    // The host was deleted: only the session's own items are left.
    if (!h) return [...own.open, "sep", ...own.edit, "sep", ...own.own, "sep", ...own.tail];
    return hostMenuItems(h, { ...hostDialogs.optsFor(h), extra: own, onOpen: () => setActiveTab(t.id) });
  };

  const agentTabMenu = (hostId: string): MenuItem[] => [
    { label: "打开终端", icon: <SquareTerminal />, onSelect: () => void showTerminal(hostId) },
    {
      label: "清空记录",
      icon: <Eraser />,
      onSelect: () => void api.agentExecClear(hostId).catch((e) => toast(errMsg(e), "error")),
    },
    "sep",
    { label: "关闭", icon: <X />, onSelect: () => useApp.getState().closeAgentTab() },
  ];

  const addBtn = (
    <div className="term-add">
      <button className={"icon-btn" + (picker ? " active" : "")} title="新建终端" onClick={() => setPicker(!picker)}>
        <Plus />
      </button>
      {picker && <HostPicker onClose={() => setPicker(false)} />}
    </div>
  );

  // Tabs shrink to their min width first; only then does the strip overflow and get a list button.
  const listRef = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  const [listOpen, setListOpen] = useState(false);
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const check = () => setOverflow(el.scrollWidth > el.clientWidth + 1);
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [tabs.length, agentHost]);
  useEffect(() => {
    if (!overflow) setListOpen(false);
  }, [overflow]);

  return (
    <div className="term-area">
      <div className="tabs term-tabs">
        <div
          className="term-tablist"
          ref={listRef}
          onWheel={(e) => {
            if (e.deltaY && !e.deltaX) e.currentTarget.scrollLeft += e.deltaY;
          }}
        >
          {tabs.map((t) => (
            <TabItem
              key={t.id}
              tab={t}
              active={t.id === activeTab}
              renaming={renaming === t.id}
              onRenamed={() => setRenaming(null)}
              onSelect={() => setActiveTab(t.id)}
              onClose={() => closeTab(t.id)}
              onMenu={(e) => menu.open(e, tabMenu(t))}
            />
          ))}
          {agentHost && (
            <AgentTabItem
              hostId={agentHost}
              active={activeTab === AGENT_TAB}
              onMenu={(e) => menu.open(e, agentTabMenu(agentHost))}
            />
          )}
        </div>
        {overflow && (
          <div className="term-add">
            <button
              className={"icon-btn" + (listOpen ? " active" : "")}
              title={`全部会话（${tabs.length}）`}
              onClick={() => setListOpen(!listOpen)}
            >
              <ChevronDown />
            </button>
            {listOpen && (
              <TabList
                tabs={tabs}
                activeTab={activeTab}
                onSelect={(id) => {
                  setActiveTab(id);
                  setListOpen(false);
                }}
                onCloseTab={closeTab}
                onClose={() => setListOpen(false)}
              />
            )}
          </div>
        )}
        {addBtn}
        {isMobile && (
          <div className="term-add">
            <button
              className="icon-btn"
              title="面板"
              disabled={!activeTab}
              onClick={() => {
                const s = useApp.getState();
                const t = s.tabs.find((x) => x.id === s.activeTab);
                if (t) s.setPanelHost(t.hostId);
                s.setSidePanel("monitor");
              }}
            >
              <PanelRight />
            </button>
          </div>
        )}
      </div>
      {menu.node}
      {hostDialogs.node}
      {closing && (
        <Confirm
          title={closing.label}
          message={`将断开 ${liveCount(closing.ids)} 个会话。`}
          confirmText="关闭"
          danger
          onCancel={() => setClosing(null)}
          onConfirm={() => {
            const ids = closing.ids;
            setClosing(null);
            ids.forEach(closeTab);
          }}
        />
      )}

      <div className="term-stack">
        {tabs.map((t) =>
          isPending(t.id) ? (
            <div key={t.id} className="term-view" style={{ display: t.id === activeTab ? "flex" : "none" }} />
          ) : (
            <XTermView
              key={t.id}
              tab={t}
              active={t.id === activeTab && view === "terminal"}
              onClose={() => closeTab(t.id)}
              onSwitch={switchTab}
            />
          ),
        )}
        {agentHost && <AgentLogView hostId={agentHost} active={activeTab === AGENT_TAB && view === "terminal"} />}
        {connecting?.connect && <ConnectDialog key={connecting.id + connecting.connect.started} tab={connecting} />}
        {tabs.length === 0 && !agentHost && <EmptyState onNew={() => setPicker(true)} />}
      </div>
    </div>
  );
}

function TabItem(props: {
  tab: TermTab;
  active: boolean;
  renaming: boolean;
  onRenamed: () => void;
  onSelect: () => void;
  onClose: () => void;
  onMenu: (e: React.MouseEvent) => void;
}) {
  const { tab, active } = props;
  const host = useApp((s) => s.hosts.find((h) => h.id === tab.hostId));
  const color = host?.color;
  const priv = usePrivacy();
  const addr = host?.host ?? "";
  const title = priv.text(tab.title, addr);
  const showAddr = !!addr && !nameIsAddr(tab.title, addr);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (active) ref.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active]);
  return (
    <div
      ref={ref}
      className={"tab term-tab" + (active ? " active" : "")}
      style={color ? ({ "--host-color": color } as CSSProperties) : undefined}
      title={title + (showAddr ? ` ${priv.addr(addr)}` : "") + (tab.connect && !tab.connect.error ? "（连接中）" : tab.alive ? "" : "（已断开）")}
      onMouseDown={(e) => {
        if (e.button === 1) e.preventDefault(); // no autoscroll on middle click
      }}
      onAuxClick={(e) => {
        if (e.button === 1) props.onClose();
      }}
      onClick={props.onSelect}
      onContextMenu={props.onMenu}
    >
      <span className={"dot " + (tab.connect && !tab.connect.error ? "warn" : tab.alive ? "ok" : "err")} />
      {props.renaming ? (
        <input
          className="term-tab-rename"
          autoFocus
          defaultValue={tab.title}
          onFocus={(e) => e.currentTarget.select()}
          onClick={(e) => e.stopPropagation()}
          onBlur={(e) => {
            const v = e.currentTarget.value.trim();
            if (v && v !== tab.title) useApp.getState().updateTab(tab.id, { title: v });
            props.onRenamed();
          }}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter") e.currentTarget.blur();
            else if (e.key === "Escape") {
              e.currentTarget.value = tab.title;
              e.currentTarget.blur();
            }
          }}
        />
      ) : (
        <span className="ellipsis term-tab-name">{title}</span>
      )}
      {showAddr && <span className="ellipsis term-tab-addr">{priv.addr(addr)}</span>}
      <span className="grow" />
      <button
        className="icon-btn term-tab-close"
        title="关闭 (Ctrl+Shift+W)"
        onClick={(e) => {
          e.stopPropagation();
          props.onClose();
        }}
      >
        <X />
      </button>
    </div>
  );
}

/** The Agent log tab: follows the host the agent is working on; glows while a command runs. */
function AgentTabItem(props: { hostId: string; active: boolean; onMenu: (e: React.MouseEvent) => void }) {
  const host = useApp((s) => s.hosts.find((h) => h.id === props.hostId));
  const busy = useApp((s) => (s.agentRunning[props.hostId] ?? 0) > 0);
  const priv = usePrivacy();
  const name = host ? priv.text(host.name, host.host) : "Agent";
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (props.active) ref.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [props.active]);
  const close = () => useApp.getState().closeAgentTab();
  return (
    <div
      ref={ref}
      className={"tab term-tab agent-glow" + (props.active ? " active" : "") + (busy ? " busy" : "")}
      style={host?.color ? ({ "--host-color": host.color } as CSSProperties) : undefined}
      title={`Agent · ${name}${busy ? " · 执行中" : ""}`}
      onMouseDown={(e) => {
        if (e.button === 1) e.preventDefault();
      }}
      onAuxClick={(e) => {
        if (e.button === 1) close();
      }}
      onClick={() => useApp.getState().setActiveTab(AGENT_TAB)}
      onContextMenu={props.onMenu}
    >
      <Bot className="term-tab-icon" />
      <span className="ellipsis term-tab-name">{name}</span>
      <span className="term-tab-addr">Agent</span>
      <span className="grow" />
      <button
        className="icon-btn term-tab-close"
        title="关闭"
        onClick={(e) => {
          e.stopPropagation();
          close();
        }}
      >
        <X />
      </button>
    </div>
  );
}

/** Dropdown of every open session, shown when the tab strip overflows. */
function TabList(props: {
  tabs: TermTab[];
  activeTab: string | null;
  onSelect: (id: string) => void;
  onCloseTab: (id: string) => void;
  onClose: () => void;
}) {
  const hosts = useApp((s) => s.hosts);
  const priv = usePrivacy();
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const el = boxRef.current;
      if (el && !el.parentElement!.contains(e.target as Node)) props.onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") props.onClose();
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [props.onClose]);

  useEffect(() => {
    boxRef.current?.querySelector(".selected")?.scrollIntoView({ block: "nearest" });
  }, []);

  return (
    <div ref={boxRef} className="term-overflow">
      {props.tabs.map((t) => {
        const h = hosts.find((x) => x.id === t.hostId);
        const addr = h?.host ?? "";
        const showAddr = !!addr && !nameIsAddr(t.title, addr);
        return (
          <div
            key={t.id}
            className={"list-row" + (t.id === props.activeTab ? " selected" : "")}
            style={h?.color ? ({ "--host-color": h.color } as CSSProperties) : undefined}
            onClick={() => props.onSelect(t.id)}
          >
            <span className={"dot " + (t.connect && !t.connect.error ? "warn" : t.alive ? "ok" : "err")} />
            <span className="ellipsis grow">{priv.text(t.title, addr)}</span>
            {showAddr && <span className="meta ellipsis mono term-overflow-addr">{priv.addr(addr)}</span>}
            <button
              className="icon-btn term-tab-close"
              title="关闭"
              onClick={(e) => {
                e.stopPropagation();
                props.onCloseTab(t.id);
              }}
            >
              <X />
            </button>
          </div>
        );
      })}
    </div>
  );
}

/** Connection state → [dot/text class, label]; idle hosts have no entry. */
const CONN_LABEL: Record<string, [string, string]> = {
  connected: ["ok", "已连接"],
  connecting: ["warn", "连接中"],
  error: ["err", "失败"],
};
/** Picker order: connected, then connecting, then the rest. */
const connRank = (s?: string) => (s === "connected" ? 0 : s === "connecting" ? 1 : 2);

function HostPicker(props: { onClose: () => void }) {
  const hosts = useApp((s) => s.hosts);
  const conn = useApp((s) => s.conn);
  const priv = usePrivacy();
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const boxRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const list = useMemo(() => {
    const k = q.trim().toLowerCase();
    const sorted = [...hosts].sort(
      (a, b) =>
        connRank(conn[a.id]?.state) - connRank(conn[b.id]?.state) ||
        a.groupName.localeCompare(b.groupName) ||
        a.sort - b.sort ||
        a.name.localeCompare(b.name),
    );
    if (!k) return sorted;
    return sorted.filter((h) =>
      [h.name, h.host, h.username, h.groupName, ...h.tags].some((s) => s.toLowerCase().includes(k)),
    );
  }, [hosts, conn, q]);

  useEffect(() => setSel(0), [q]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const el = boxRef.current;
      if (el && !el.parentElement!.contains(e.target as Node)) props.onClose();
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [props.onClose]);

  useEffect(() => {
    listRef.current?.children[sel]?.scrollIntoView({ block: "nearest" });
  }, [sel]);

  const pick = (id: string | undefined) => {
    if (!id) return;
    props.onClose();
    openTerminal(id);
  };

  return (
    <div ref={boxRef} className="host-picker">
      <SearchBox
        flat
        autoFocus
        placeholder="搜索服务器"
        value={q}
        onChange={setQ}
        onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setSel((s) => Math.min(s + 1, list.length - 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setSel((s) => Math.max(s - 1, 0));
            } else if (e.key === "Enter") {
              e.preventDefault();
              pick(list[sel]?.id);
            } else if (e.key === "Escape") {
              e.preventDefault();
              props.onClose();
            }
          }}
      />
      <div className="host-picker-list" ref={listRef}>
        {list.map((h, i) => {
          const st = CONN_LABEL[conn[h.id]?.state ?? ""];
          return (
          <div
            key={h.id}
            className={"list-row" + (i === sel ? " selected" : "")}
            style={h.color ? ({ "--host-color": h.color } as CSSProperties) : undefined}
            onMouseEnter={() => setSel(i)}
            onClick={() => pick(h.id)}
          >
            <span className="host-picker-state" title={st?.[1] ?? "未连接"}>
              <span className={"dot" + (st ? " " + st[0] : "")} />
            </span>
            <span className="ellipsis grow">{priv.text(h.name, h.host)}</span>
            {st && <span className={"host-picker-status " + st[0]}>{st[1]}</span>}
            <span className="meta ellipsis mono host-picker-addr">
              {h.username}@{priv.addr(h.host)}
              {h.port !== 22 ? `:${h.port}` : ""}
            </span>
          </div>
          );
        })}
        {list.length === 0 && <Empty sm text={hosts.length ? "无匹配服务器" : "还没有服务器"} />}
      </div>
    </div>
  );
}

function EmptyState(props: { onNew: () => void }) {
  return (
    <Empty
      className="term-empty"
      text={isMobile ? "还没有终端" : "双击左侧服务器开始"}
      action={
        <button className="btn sm" onClick={props.onNew}>
          <Plus />
          新建终端
        </button>
      }
    />
  );
}
