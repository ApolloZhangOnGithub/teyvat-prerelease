import { i18n } from "#tui_localizations";

export async function pauseHandler(args: any, ctx: any) {
  const handler = (globalThis as any).__genshinPauseHandler;
  if (handler) {
    await handler(args, ctx);
    return;
  }
  // PROPOSAL 044 Stage B：attach 纯客户端模式下，把 /p 经 RPC 转发给后端 Worker 执行
  const rs = (globalThis as any).__genshinRemoteSession;
  if (process.env.PAIMON_ATTACH_SID && rs && typeof rs.runSlashCommand === "function") {
    try {
      const argStr = typeof args === "string" ? args.trim() : "";
      const res = await rs.runSlashCommand(argStr ? `/p ${argStr}` : "/p");
      for (const m of (res?.messages || [])) {
        ctx.ui?.notify?.(m.text, m.level || "info");
      }
      if (!res?.messages?.length && res?.heartState?.kind) {
        ctx.ui?.notify?.(`heart: ${res.heartState.kind}`, "info");
      }
    } catch (e: any) {
      ctx.ui?.notify?.(i18n(`远程 /p 失败: ${e?.message || e}`, `Remote /p failed: ${e?.message || e}`), "warning");
    }
    return;
  }
  ctx.ui.notify(i18n("心跳未就绪", "heartbeat not ready"), "warning");
}
