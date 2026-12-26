// Agent page: MCP server config + client setup snippets, tool list, host policies, audit log.
import { usePrivacy } from "../../lib/privacy";
import { AlertTriangle, Copy, Eye, EyeOff, Link, Pencil, RefreshCw, Search, ShieldCheck } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Dialog, Empty, Field, SearchBox, Toggle, toast } from "../../components/ui";
import { type AgentPolicy, type AuditEntry, type Host, type McpSettings, api, errMsg } from "../../lib/api";
import { copyText } from "../../lib/clipboard";
import { fmtTime } from "../../lib/format";
import { lsGet, lsSet } from "../../lib/storage";
import { useApp } from "../../store";
import { copyHostAddr } from "../hosts/hostMenu";
import { PolicyPicker } from "../hosts/PolicyPicker";
import { useContextMenu } from "../terminal/ContextMenu";
import "./agent.css";

const TOOLS: { name: string; desc: string }[] = [
  { name: "list_hosts", desc: "列出服务器" },
  { name: "run_command", desc: "执行命令" },
  { name: "batch_run", desc: "多机执行" },
  { name: "host_status", desc: "主机状态" },
  { name: "list_dir", desc: "列出目录" },
  { name: "read_file", desc: "读取文件" },
  { name: "write_file", desc: "写入文件" },
  { name: "list_terminals", desc: "列出终端" },
  { name: "read_terminal", desc: "读取终端输出" },
  { name: "send_terminal", desc: "向终端输入" },
];

const POLICY: Record<AgentPolicy, { label: string; cls: string }> = {
  deny: { label: "禁止", cls: "t-faint" },
  readonly: { label: "只读", cls: "t-ok" },
  ask: { label: "每次询问", cls: "" },
  auto: { label: "自动", cls: "t-warn" },
  full: { label: "完全", cls: "t-err" },
};

const RESULT_LABEL: Record<string, string> = {
  "allowed: policy": "允许",
  "approved: user": "已批准",
  "denied: policy": "禁止访问",
  "denied: readonly": "只读拒绝",
  "denied: user": "用户拒绝",
};

function resultCls(r: string) {
  if (r.startsWith("allowed") || r.startsWith("approved") || r === "ok") return "t-ok";
  if (r.startsWith("denied") || r.startsWith("error")) return "t-err";
  return "t-muted";
}

const mask = (t: string) => (t.length > 8 ? t.slice(0, 4) + "•".repeat(12) + t.slice(-2) : "•".repeat(12));

const DEFAULT_BIND = "127.0.0.1";
const CLIENT_HOST_KEY = "msp.mcp.clientHost";

type BindMode = "loopback" | "custom";

interface NormalizedMcpSettings extends McpSettings {
  bindAddress: string;
  allowlist: string;
}

function cleanHost(addr: string): string {
  const t = addr.trim();
  return t.startsWith("[") && t.endsWith("]") ? t.slice(1, -1).trim() : t;
}

function normalizeMcpSettings(s: McpSettings): NormalizedMcpSettings {
  return {
    ...s,
    bindAddress: cleanHost(s.bindAddress ?? "") || DEFAULT_BIND,
    allowlist: s.allowlist ?? "",
  };
}

function isLoopbackHost(addr: string): boolean {
  const h = cleanHost(addr).toLowerCase();
  if (!h || h === "localhost" || h === "::1" || h === "0:0:0:0:0:0:0:1") return true;
  return /^127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/.test(h);
}

function isWildcardHost(addr: string): boolean {
  const h = cleanHost(addr).toLowerCase();
  return h === "0.0.0.0" || h === "::" || h === "0:0:0:0:0:0:0:0" || h === "*";
}

function isValidBindInput(addr: string): boolean {
  const h = cleanHost(addr);
  if (!h || isWildcardHost(h) || /[\s/?#@]/.test(h)) return false;
  if (h.includes(":")) {
    try {
      new URL(`http://[${h}]`);
      return true;
    } catch {
      return false;
    }
  }
  const octets = h.split(".");
  return octets.length === 4 && octets.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

function formatHostPort(host: string, port: number): string {
  const h = cleanHost(host) || DEFAULT_BIND;
  return `${h.includes(":") ? `[${h}]` : h}:${port}`;
}

function buildMcpUrl(host: string, port: number): string {
  return `http://${formatHostPort(host, port)}/mcp`;
}


export function AgentView() {
  return (
    <div className="page">
      <div className="page-header">
        <h1>Agent</h1>
      </div>
      <div className="page-body">
        <div className="agent-inner">
          <McpCard />
          <ToolsCard />
          <PolicyCard />
          <AuditCard />
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- MCP status + guide

function McpCard() {
  const priv = usePrivacy();
  const [saved, setSaved] = useState<NormalizedMcpSettings | null>(null);
  const [draft, setDraft] = useState<NormalizedMcpSettings | null>(null);
  const [bindMode, setBindMode] = useState<BindMode>("loopback");
  const [lastCustomBind, setLastCustomBind] = useState("");
  const [clientHost, setClientHost] = useState(() => lsGet(CLIENT_HOST_KEY) ?? "");
  const [running, setRunning] = useState<number | null>(null);
  const [runningBind, setRunningBind] = useState<string | null>(null);
  const [reveal, setReveal] = useState(false);
  const [busy, setBusy] = useState(false);
  // Stored settings are unreadable: the form shows defaults and saving overwrites the bad row.
  const [loadError, setLoadError] = useState<string | null>(null);
  const shownError = useRef<string | null>(null);
  const loadSeq = useRef(0);

  const load = async () => {
    const seq = ++loadSeq.current;
    try {
      const r = await api.mcpSettingsGet();
      if (seq !== loadSeq.current) return;
      const next = normalizeMcpSettings(r.settings);
      const isDefaultLoopback = next.bindAddress === DEFAULT_BIND;
      setSaved(next);
      setDraft(next);
      setBindMode(isDefaultLoopback ? "loopback" : "custom");
      if (!isDefaultLoopback) setLastCustomBind(next.bindAddress);
      setRunning(r.runningPort);
      setRunningBind(r.runningBindAddress ? cleanHost(r.runningBindAddress) : null);
      setLoadError(r.error ?? null);
      if (r.error && shownError.current !== r.error) {
        shownError.current = r.error;
        toast(r.error, "error");
      }
    } catch (e) {
      if (seq !== loadSeq.current) return;
      toast(errMsg(e), "error");
    }
  };
  useEffect(() => {
    load();
    return () => {
      loadSeq.current++;
    };
  }, []);

  const persist = async (next: NormalizedMcpSettings) => {
    const payload: NormalizedMcpSettings = {
      ...next,
      bindAddress: cleanHost(next.bindAddress) || DEFAULT_BIND,
      allowlist: next.allowlist.trim(),
    };
    setBusy(true);
    setDraft(payload);
    try {
      await api.mcpSettingsSave(payload);
      const listen = formatHostPort(payload.bindAddress, payload.port);
      const shownListen = isLoopbackHost(payload.bindAddress) ? listen : priv.addr(listen);
      toast(payload.enabled ? `MCP 服务已监听 ${shownListen}` : "已保存", "success");
    } catch (e) {
      toast(errMsg(e), "error");
    } finally {
      setBusy(false);
      await load();
    }
  };

  if (!draft || !saved) return null;

  const effectiveDraftBind = bindMode === "loopback" ? DEFAULT_BIND : cleanHost(draft.bindAddress);
  const effectiveDraftAllowlist = draft.allowlist.trim();
  const portValid = Number.isInteger(draft.port) && draft.port > 0 && draft.port < 65536;
  const bindValid = bindMode === "loopback" || isValidBindInput(draft.bindAddress);
  const remoteDraftNeedsAllowlist = bindMode === "custom" && effectiveDraftBind.length > 0 && !isLoopbackHost(effectiveDraftBind);
  const canSave = portValid && bindValid && (!remoteDraftNeedsAllowlist || effectiveDraftAllowlist.length > 0);
  const dirty =
    !!loadError ||
    draft.port !== saved.port ||
    draft.token !== saved.token ||
    draft.enabled !== saved.enabled ||
    effectiveDraftBind !== saved.bindAddress ||
    effectiveDraftAllowlist !== saved.allowlist.trim();

  const activePort = running ?? saved.port;
  const activeBind = running && runningBind ? runningBind : saved.bindAddress;
  const activeListen = formatHostPort(activeBind, activePort);
  const displayListen = isLoopbackHost(activeBind) ? activeListen : priv.addr(activeListen);

  const wildcardActive = isWildcardHost(activeBind);
  const fallbackHost = cleanHost(activeBind).includes(":") ? "::1" : DEFAULT_BIND;
  const cleanedClientHost = cleanHost(clientHost);
  const clientHostInvalid =
    cleanedClientHost.length > 0 && (!isValidBindInput(cleanedClientHost) || isWildcardHost(cleanedClientHost));
  const effectiveClientHost = wildcardActive
    ? cleanedClientHost.length > 0 && !clientHostInvalid
      ? cleanedClientHost
      : fallbackHost
    : activeBind;

  const reachableUrl = buildMcpUrl(effectiveClientHost, activePort);
  const displayClientHost = isLoopbackHost(effectiveClientHost) ? effectiveClientHost : priv.addr(effectiveClientHost);
  const displayReachableUrl = buildMcpUrl(displayClientHost, activePort);

  const draftNonLoopback = bindMode === "custom" && effectiveDraftBind.length > 0 && !isLoopbackHost(effectiveDraftBind);
  const savedNonLoopback = !isLoopbackHost(saved.bindAddress);
  const draftWildcard = bindMode === "custom" && isWildcardHost(effectiveDraftBind);
  const hasAllowlist = effectiveDraftAllowlist.length > 0;
  let remoteWarning: string | null = null;
  if (draftNonLoopback) {
    if (draftWildcard) {
      remoteWarning = hasAllowlist ? "将监听全部网卡，请确认防火墙与白名单规则。" : "将监听全部网卡且未设白名单，建议限制来源 IP。";
    } else {
      remoteWarning = hasAllowlist ? "已启用非本机监听，仅白名单来源 IP 可访问。" : "非本机监听未设白名单，建议限制来源 IP。";
    }
  } else if (savedNonLoopback) {
    remoteWarning = "当前仍为非本机监听，保存后将切回仅本机。";
  }

  const clientHostHint = wildcardActive
    ? clientHostInvalid
      ? isWildcardHost(cleanedClientHost)
        ? <span className="t-err">客户端地址不能为 {cleanedClientHost}，请填本机 LAN 或 Tailscale IP</span>
        : <span className="t-err">请输入有效 IPv4 或 IPv6 地址，不含协议和端口</span>
      : cleanedClientHost.length === 0
        ? <span className="t-warn">{cleanHost(activeBind)} 不可直连，已回退 {fallbackHost}，远程接入请填本机 IP</span>
        : undefined
    : undefined;

  const cli = (u: string, t: string) => `claude mcp add --transport http myshellplus ${u} --header "Authorization: Bearer ${t}"`;
  const json = (u: string, t: string) =>
    JSON.stringify({ mcpServers: { myshellplus: { type: "http", url: u, headers: { Authorization: `Bearer ${t}` } } } }, null, 2);
  const shown = reveal ? saved.token : mask(saved.token);
  const toml = (u: string, t: string) => `[mcp_servers.myshellplus]
url = "${u}"
http_headers = { Authorization = "Bearer ${t}" }`;

  const switchBindMode = (mode: BindMode) => {
    if (mode === bindMode) return;
    if (mode === "loopback") {
      if (draft.bindAddress.trim() && cleanHost(draft.bindAddress) !== DEFAULT_BIND) {
        setLastCustomBind(draft.bindAddress);
      }
      setBindMode("loopback");
      setDraft({ ...draft, bindAddress: DEFAULT_BIND });
    } else {
      setBindMode("custom");
      setDraft({ ...draft, bindAddress: lastCustomBind });
    }
  };

  const updateClientHost = (v: string) => {
    setClientHost(v);
    lsSet(CLIENT_HOST_KEY, v);
  };

  const writeCodex = async () => {
    setBusy(true);
    try {
      const path = await api.mcpWriteCodex();
      toast(`已写入 ${path}，重启 Codex 生效${saved.enabled ? "" : "（MCP 服务未启用）"}`, "success");
    } catch (e) {
      toast(errMsg(e), "error");
    } finally {
      setBusy(false);
    }
  };

  const regen = async () => {
    try {
      await persist({ ...saved, token: await api.mcpNewToken() });
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };

  const saveDraft = () => {
    if (!canSave || busy) return;
    void persist({ ...draft, bindAddress: effectiveDraftBind, allowlist: effectiveDraftAllowlist });
  };

  return (
    <>
      <section className="agent-sec">
        <div className="section-title">
          <span className="grow">MCP 服务</span>
          <span className="agent-status">
            <span className={"dot" + (running ? " ok" : "")} />
            {running ? `运行中 · ${displayListen}` : "未运行"}
          </span>
          {dirty && (
            <button className="btn primary sm" disabled={!canSave || busy} onClick={saveDraft}>
              保存
            </button>
          )}
        </div>
        <div className="agent-card">
          <div className="agent-strip">
            <div className="grp">
              <Toggle on={draft.enabled} disabled={busy} onChange={(v) => persist({ ...saved, enabled: v })} />
              <span className="lbl">启用</span>
            </div>
            <span className="agent-sep" />
            <div className="grp">
              <span className="lbl">端口</span>
              <input
                className="input mono num agent-port"
                inputMode="numeric"
                value={draft.port || ""}
                onChange={(e) => setDraft({ ...draft, port: Number(e.target.value.replace(/\D/g, "")) || 0 })}
              />
            </div>
            <span className="agent-sep" />
            <div className="grp grow">
              <span className="lbl">Token</span>
              <input className="input mono" readOnly value={shown} />
              <button className="icon-btn md" title={reveal ? "隐藏" : "显示"} onClick={() => setReveal(!reveal)}>
                {reveal ? <EyeOff /> : <Eye />}
              </button>
              <button className="icon-btn md" title="复制" onClick={() => void copyText(saved.token, "令牌")}>
                <Copy />
              </button>
              <button className="icon-btn md" disabled={busy} title="重新生成（旧 Token 立即失效）" onClick={regen}>
                <RefreshCw />
              </button>
            </div>
          </div>

          <div className="agent-fields">
            <Field
              label="绑定地址"
              hint={
                bindMode === "custom" && draft.bindAddress.trim() !== "" && !bindValid ? (
                  <span className="t-err">请输入有效 IPv4 或 IPv6 地址，不含协议和端口</span>
                ) : undefined
              }
            >
              <div className="seg">
                <button type="button" className={bindMode === "loopback" ? "on" : ""} disabled={busy} onClick={() => switchBindMode("loopback")}>
                  仅本机
                </button>
                <button type="button" className={bindMode === "custom" ? "on" : ""} disabled={busy} onClick={() => switchBindMode("custom")}>
                  自定义
                </button>
              </div>
              {bindMode === "loopback" ? (
                <span className="mono muted agent-bind-static">{DEFAULT_BIND}</span>
              ) : (
                <input
                  className="input sm mono agent-bind-input"
                  value={draft.bindAddress}
                  placeholder="192.168.1.10"
                  spellCheck={false}
                  disabled={busy}
                  onChange={(e) => {
                    setLastCustomBind(e.target.value);
                    setDraft({ ...draft, bindAddress: e.target.value });
                  }}
                />
              )}
            </Field>

            <Field label="IP 白名单" top={draft.allowlist.includes("\n")} hint="逗号分隔 IP 或 CIDR，远程绑定必须填写，不能用 /0">
              {draft.allowlist.includes("\n") ? (
                <textarea
                  className="textarea mono agent-allowlist"
                  rows={2}
                  value={draft.allowlist}
                  placeholder="192.168.1.0/24, 100.64.0.0/10"
                  spellCheck={false}
                  disabled={busy}
                  onChange={(e) => setDraft({ ...draft, allowlist: e.target.value })}
                />
              ) : (
                <input
                  className="input sm mono"
                  value={draft.allowlist}
                  placeholder="192.168.1.0/24, 100.64.0.0/10"
                  spellCheck={false}
                  disabled={busy}
                  onChange={(e) => setDraft({ ...draft, allowlist: e.target.value })}
                />
              )}
            </Field>

            {wildcardActive && (
              <Field label="客户端地址" hint={clientHostHint}>
                <input
                  className="input sm mono agent-bind-input"
                  value={clientHost}
                  placeholder="192.168.1.10"
                  spellCheck={false}
                  onChange={(e) => updateClientHost(e.target.value)}
                />
              </Field>
            )}

            <Field label="可达地址">
              <span className="mono selectable ellipsis agent-url" title={displayReachableUrl}>
                {displayReachableUrl}
              </span>
              <button className="icon-btn sm" title="复制地址" onClick={() => void copyText(reachableUrl, "地址")}>
                <Copy />
              </button>
            </Field>
          </div>

          {remoteWarning && (
            <div className="agent-warn" role="alert">
              <AlertTriangle />
              <span>{remoteWarning}</span>
            </div>
          )}
        </div>
      </section>

      <section className="agent-sec">
        <div className="section-title">
          <span>接入</span>
        </div>
        <div className="code-label">Claude Code</div>
        <CodeBox display={cli(displayReachableUrl, shown)} value={cli(reachableUrl, saved.token)} />
        <div className="code-label">JSON 配置</div>
        <CodeBox display={json(displayReachableUrl, shown)} value={json(reachableUrl, saved.token)} />
        <div className="code-head">
          <span className="code-label">Codex</span>
          <button className="btn sm" disabled={busy} onClick={writeCodex}>
            写入配置
          </button>
        </div>
        <CodeBox display={toml(displayReachableUrl, shown)} value={toml(reachableUrl, saved.token)} />
      </section>
    </>
  );
}

function CodeBox(props: { display: string; value: string }) {
  return (
    <div className="code-box">
      <pre>{props.display}</pre>
      <button className="icon-btn" title="复制" onClick={() => void copyText(props.value)}>
        <Copy />
      </button>
    </div>
  );
}

// ---------------------------------------------------------------- tools


function ToolsCard() {
  const menu = useContextMenu();
  return (
    <section className="agent-sec">
      <div className="section-title">
        <span>工具</span>
      </div>
      <div className="agent-tools">
        {TOOLS.map((t) => (
          <div key={t.name} onContextMenu={(e) => menu.open(e, [{ label: "复制工具名", icon: <Copy />, onSelect: () => void copyText(t.name, "工具名") }])}>
            <span className="mono ellipsis">{t.name}</span>
            <span className="d ellipsis">{t.desc}</span>
          </div>
        ))}
      </div>
      {menu.node}
    </section>
  );
}

// ---------------------------------------------------------------- policies

async function savePolicy(h: Host, agentPolicy: AgentPolicy): Promise<boolean> {
  try {
    await api.hostSave({ ...h, agentPolicy });
    await useApp.getState().refreshHosts();
    return true;
  } catch (e) {
    toast(errMsg(e), "error");
    return false;
  }
}

function PolicyDialog({ host, onClose }: { host: Host; onClose: () => void }) {
  const priv = usePrivacy();
  const [value, setValue] = useState<AgentPolicy>(host.agentPolicy ?? "ask");
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (value === (host.agentPolicy ?? "ask")) return onClose();
    setBusy(true);
    const ok = await savePolicy(host, value);
    setBusy(false);
    if (ok) onClose();
  };
  return (
    <Dialog
      title={`Agent 权限 · ${priv.text(host.name, host.host)}`}
      width={420}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            取消
          </button>
          <button className="btn primary" disabled={busy} onClick={save}>
            保存
          </button>
        </>
      }
    >
      <PolicyPicker value={value} onChange={setValue} />
    </Dialog>
  );
}

function PolicyCard() {
  const hosts = useApp((s) => s.hosts);
  const menu = useContextMenu();
  const priv = usePrivacy();
  const [editing, setEditing] = useState<string | null>(null);
  const editHost = editing ? hosts.find((h) => h.id === editing) : undefined;
  const setPolicy = (h: Host, agentPolicy: AgentPolicy) => void savePolicy(h, agentPolicy);
  return (
    <section className="agent-sec">
      <div className="section-title">
        <span>权限</span>
      </div>
      {hosts.length === 0 ? (
        <Empty sm text="暂无服务器" />
      ) : (
        <div className="agent-table-wrap">
          <table className="table agent-policy">
            <colgroup>
              <col className="c-name" />
              <col className="c-group" />
              <col />
              <col className="c-policy" />
            </colgroup>
            <thead>
              <tr>
                <th>名称</th>
                <th>分组</th>
                <th>地址</th>
                <th>权限</th>
              </tr>
            </thead>
            <tbody>
              {hosts.map((h) => {
                const p = POLICY[h.agentPolicy] ?? POLICY.ask;
                return (
                  <tr
                    key={h.id}
                    className="click"
                    title="编辑权限"
                    onClick={(e) => e.currentTarget.contains(e.target as Node) && setEditing(h.id)}
                    onContextMenu={(e) =>
                      menu.open(e, [
                        { label: "编辑权限…", icon: <Pencil />, onSelect: () => setEditing(h.id) },
                        "sep",
                        ...(Object.keys(POLICY) as AgentPolicy[]).map((k) => ({
                          label: `设为${POLICY[k].label}`,
                          icon: <ShieldCheck />,
                          disabled: (h.agentPolicy ?? "ask") === k,
                          onSelect: () => setPolicy(h, k),
                        })),
                        "sep",
                        { label: "复制地址", icon: <Link />, onSelect: () => void copyHostAddr(h) },
                      ])
                    }
                  >
                    <td title={priv.text(h.name, h.host)}>{priv.text(h.name, h.host)}</td>
                    <td className="muted">{h.groupName || "-"}</td>
                    <td className="mono muted" title={`${h.username}@${priv.addr(h.host)}:${h.port}`}>
                      {h.username}@{priv.addr(h.host)}:{h.port}
                    </td>
                    <td className={p.cls}>{p.label}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {menu.node}
      {editHost && <PolicyDialog key={editHost.id} host={editHost} onClose={() => setEditing(null)} />}
    </section>
  );
}

// ---------------------------------------------------------------- audit

type SourceFilter = "all" | "agent" | "user";

function AuditCard() {
  const hosts = useApp((s) => s.hosts);
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [filter, setFilter] = useState<SourceFilter>("all");
  const [q, setQ] = useState("");
  const menu = useContextMenu();

  const load = async () => {
    try {
      setEntries(await api.auditList(500));
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  useEffect(() => {
    load();
    const t = setInterval(() => {
      if (document.visibilityState === "visible") load();
    }, 5000);
    return () => clearInterval(t);
  }, []);

  const hostName = useMemo(() => new Map(hosts.map((h) => [h.id, h.name])), [hosts]);
  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return entries.filter((e) => {
      if (filter !== "all" && e.source !== filter) return false;
      if (!needle) return true;
      const hn = e.hostId ? hostName.get(e.hostId) ?? "" : "";
      return [e.action, e.detail, e.result, hn].some((s) => s.toLowerCase().includes(needle));
    });
  }, [entries, filter, q, hostName]);

  return (
    <section className="agent-sec">
      <div className="section-title">
        <span className="grow">审计日志</span>
        <div className="seg">
          {(
            [
              ["all", "全部"],
              ["agent", "Agent"],
              ["user", "用户"],
            ] as [SourceFilter, string][]
          ).map(([v, l]) => (
            <button key={v} className={filter === v ? "on" : ""} onClick={() => setFilter(v)}>
              {l}
            </button>
          ))}
        </div>
        <SearchBox size="sm" className="agent-search" value={q} onChange={setQ} />
        <button className="icon-btn" title="刷新" onClick={load}>
          <RefreshCw />
        </button>
      </div>
      {rows.length === 0 ? (
        <Empty sm text="没有记录" />
      ) : (
        <div className="agent-table-wrap tall">
          <table className="table agent-audit">
            <colgroup>
              <col className="c-time" />
              <col className="c-src" />
              <col className="c-host" />
              <col className="c-action" />
              <col />
              <col className="c-result" />
            </colgroup>
            <thead>
              <tr>
                <th>时间</th>
                <th>来源</th>
                <th>服务器</th>
                <th>操作</th>
                <th>内容</th>
                <th>结果</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((e) => {
                const hn = e.hostId ? hostName.get(e.hostId) ?? e.hostId : "-";
                return (
                  <tr
                    key={e.id}
                    onContextMenu={(ev) => {
                      if (window.getSelection()?.toString().trim()) return;
                      menu.open(ev, [
                        { label: "复制内容", icon: <Copy />, disabled: !e.detail, onSelect: () => void copyText(e.detail, "内容") },
                        {
                          label: "复制整行",
                          icon: <Copy />,
                          onSelect: () => void copyText([fmtTime(e.ts), e.source, hn, e.action, e.detail, e.result].join("\t")),
                        },
                        "sep",
                        { label: "只看此服务器", icon: <Search />, disabled: !e.hostId, onSelect: () => setQ(hn) },
                        { label: "刷新", icon: <RefreshCw />, onSelect: () => void load() },
                      ]);
                    }}
                  >
                    <td className="agent-time">{fmtTime(e.ts)}</td>
                    <td className={e.source === "agent" ? "" : "t-muted"}>{e.source === "agent" ? "Agent" : "用户"}</td>
                    <td title={hn}>{hn}</td>
                    <td className="mono t-muted" title={e.action}>
                      {e.action}
                    </td>
                    <td className="mono selectable" title={e.detail}>
                      {e.detail}
                    </td>
                    <td className={resultCls(e.result)} title={e.result}>
                      {RESULT_LABEL[e.result] ?? e.result}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {menu.node}
    </section>
  );
}
