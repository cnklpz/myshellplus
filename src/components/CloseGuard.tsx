// Asks before the window closes while something is running. The backend holds the close and sends
// "close-requested"; closing again goes through (see close_guard.rs).
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useState } from "react";
import { api, errMsg } from "../lib/api";
import { useTauriEvent } from "../lib/events";
import { Dialog, toast } from "./ui";

interface Running {
  terminals: number;
  tunnels: number;
  transfers: number;
}

export function CloseGuard() {
  const [running, setRunning] = useState<Running | null>(null);
  useTauriEvent<Running>("close-requested", (e) => setRunning(e.payload));
  if (!running) return null;

  const stay = () => {
    setRunning(null);
    api.closeCancel().catch((e) => toast(errMsg(e), "error"));
  };
  const parts = [
    running.terminals > 0 && `${running.terminals} 个会话`,
    running.tunnels > 0 && `${running.tunnels} 条隧道`,
    running.transfers > 0 && `${running.transfers} 个传输`,
  ].filter(Boolean);
  return (
    <Dialog
      title="退出 MyShell+"
      width={420}
      className="close-guard"
      holdFocus
      onClose={stay}
      footer={
        <>
          <button className="btn" onClick={stay}>取消</button>
          <button
            className="btn danger solid"
            onClick={() => getCurrentWindow().close().catch((e) => toast(errMsg(e), "error"))}
          >
            退出
          </button>
        </>
      }
    >
      <div className="muted">将中断 {parts.join("、")}。</div>
    </Dialog>
  );
}
