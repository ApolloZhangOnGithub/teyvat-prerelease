#!/bin/bash
# 用 runtime 里的 pi 副本，不动用户全局安装的 pi。

# ── HOME 空回退（2026-09-07 alice 阿里云容器发现：shell 未导出 HOME → 下面 PAIMON_* 全错 → "runtime not installed" 误报）──
# getent passwd（Linux）取真实 home；macOS 无 getent（但几乎总导 HOME）用 /Users/$USER 兜底；最终兜底 /root。
if [ -z "${HOME:-}" ]; then
  export HOME="$(getent passwd "$(id -u)" 2>/dev/null | cut -d: -f6)"
fi
if [ -z "${HOME:-}" ]; then
  [ -n "${USER:-}" ] && export HOME="/Users/$USER"
fi
if [ -z "${HOME:-}" ]; then
  export HOME="/root"
fi

# ── 路径常量（唯一真相源）──
export PAIMON_HOME="$HOME/.teyvat"
export PAIMON_RUNTIME="$HOME/.local/lib/teyvat/runtime"
export PAIMON_EXT="$HOME/.local/lib/teyvat/extensions/teyvat"
export PAIMON_CLI="$PAIMON_EXT/god.frontend.cli"
export PAIMON_CONFIG="$PAIMON_HOME/config"

# ── 运行时自包含（2026-09-05：不依赖用户 shell PATH / 网络配置）──
# bun/node 的自装路径前置到 PATH——launcher 是唯一入口，应保证 bun/node 可找到，
# 用户终端 PATH 里没有 ~/.bun/bin 时 genshin 命令（whoami/update/agent 启动）不再报 "bun: not found"。
[ -d "$HOME/.bun/bin" ] && PATH="$HOME/.bun/bin:$PATH"
[ -d "$HOME/.local/share/node24/bin" ] && PATH="$HOME/.local/share/node24/bin:$PATH"

# git 访问 GitHub 的代理自包含：检测本机 Clash 等代理监听端口自动 export（Linux 无代理直连 GitHub 被墙）
# 2026-09-09（用户实测：Clash Verge 监听 7892/17897——原硬编码 7897/7890 探测不到 → 裸连波动 HTTP2 framing/超时）：
# 改智能检测——①从代理进程（clash/mihomo/verge）实际监听端口发现（lsof/ss）②常见端口交集优先
# ③无进程则常见端口列表 /dev/tcp 探测。不能硬编码单一端口。
_detect_proxy() {  # 2026-09-16（用户报"genshin 2b 进入 agent 刷 [proxy] 垃圾"）：只在 update 需要 git 访问 GitHub 时调用，不再全局无条件探测（进入 agent 根本不访问网络）
_proxy_port=""
_proxy_found=""
if command -v lsof >/dev/null 2>&1; then
  # 2026-09-13：lsof -sTCP:LISTEN 每行以 "(LISTEN)" 结尾，原 ':[0-9]+$' 永远匹配不到 → 进程监听端口发现从未生效，只剩固定端口探测
  _proxy_found=$(lsof -iTCP -sTCP:LISTEN -P 2>/dev/null | grep -iE "clash|mihomo|verge" | grep -oE ':[0-9]+ +\(LISTEN\)' | grep -oE '[0-9]+' | sort -u | tr '\n' ' ')
elif command -v ss >/dev/null 2>&1; then
  _proxy_found=$(ss -tlnp 2>/dev/null | grep -iE "clash|mihomo|verge" | grep -oE ':[0-9]+' | grep -oE '[0-9]+' | sort -u | tr '\n' ' ')
fi
# 常见代理端口优先（进程监听的 ∩ 常见列表；17897=Clash Verge 另一常见端口——2026-09-15 windows agent WSL 实测补充）
# 2026-09-16（windows agent WSL 实测）：用户已显式设置代理 env 时**跳过整个探测**——
# 此前探测会覆盖用户的显式配置（实测：显式导出 HTTPS_PROXY=17897，launcher 仍去连死端口 7890）。
# 鸡生蛋提醒：本修复装在 launcher 里，而装 launcher 要靠 update 用旧 launcher 跑——旧版用户卡 update 时
# 逃生口：HTTPS_PROXY=http://127.0.0.1:<活代理端口> git -C ~/.local/lib/teyvat/update-prerelease pull --ff-only --autostash
if [ -z "${https_proxy:-}${HTTPS_PROXY:-}${http_proxy:-}${HTTP_PROXY:-}" ]; then
for _p in 17897 7892 7897 7890 7891 7898 1080 10809 8888 2080; do
  case " $_proxy_found " in *" $_p "*) _proxy_port=$_p; break;; esac
done
# 无交集 → 进程端口任取（排除 control/dns 等非代理端口）
if [ -z "$_proxy_port" ] && [ -n "$_proxy_found" ]; then
  for _p in $_proxy_found; do
    case "$_p" in 9090|9091|1053|53|80|443|8080) continue;; esac
    _proxy_port=$_p; break
  done
fi
# 无进程 → 常见端口 /dev/tcp 探测。
# 2026-09-16（windows agent WSL 量化实测）：WSL 里连 127.0.0.1 没人监听的端口不是秒拒 ECONNREFUSED，
# 而是挂到 TCP 超时（单次 ≥6s 实测）——列表前两个是死端口就会卡 4 分钟像死机。
# 修：①探测按活概率排序（17897/7892 优先）②每个探测加 timeout 1s（WSL 有 timeout；macOS 无 timeout 但本地拒绝秒回无需）③全失败打日志不走无声卡死。
if [ -z "$_proxy_port" ]; then
  for _p in 17897 7892 7897 7890 7891 7898 1080 10809 8888 2080; do
    if command -v timeout >/dev/null 2>&1; then
      timeout 1 bash -c "exec 3<>/dev/tcp/127.0.0.1/$_p" 2>/dev/null && { _proxy_port=$_p; break; }
    else
      (exec 3<>/dev/tcp/127.0.0.1/$_p) 2>/dev/null && { exec 3>&- 3<&-; _proxy_port=$_p; break; }
    fi
  done
  [ -z "$_proxy_port" ] && echo "  [proxy] 代理候选端口全部超时/未命中，走裸连（有代理环境请确认 Clash 已启动）"
fi
if [ -z "${https_proxy:-}" ] && [ -n "$_proxy_port" ]; then
  export https_proxy="http://127.0.0.1:$_proxy_port" http_proxy="http://127.0.0.1:$_proxy_port"
fi
fi # 用户已设代理 env 时跳过整个探测块
}

RUNTIME_CLI="$PAIMON_RUNTIME/node_modules/@earendil-works/pi-coding-agent/dist/cli.js"
# ── 启动器快照（防"运行中被就地编辑"竞态）──────────────────────────────
# agent/edit 工具就地改写 ~/.local/bin/genshin（同 inode）时，正在运行的 bash 在退出
# 时会重新解析文件尾部，读到半截内容 → "unexpected EOF" 类语法错误（2026-08-15 实测）。
# 首次执行把自身快照到稳定路径并 exec：运行期与源文件彻底解耦，退出不再重读源文件。
# 注意：_snap 必须在 if 块外定义——exec 后的进程 PAIMON_LAUNCHER_SNAPSHOT=1 会跳过
# 整个 if 块，若 _snap 只在块内定义，后续 attach/headless/full-restart 分支的
# bash "$_snap" 会变成 bash "" → 秒退（2026-08-20 实测：support-01 headless 守护没起来的根因）。
_snap="$PAIMON_HOME/RuntimeCache/genshin-launcher.snapshot.sh"
if [ -z "$PAIMON_LAUNCHER_SNAPSHOT" ] && [ -f "$0" ]; then
  mkdir -p "$(dirname "$_snap")" 2>/dev/null
  # 快照复用优化（2026-09-05）：源文件未变时跳过重建——每次 genshin 启动省 cat+bash-n 开销（~1-2s）
  if [ -f "$_snap" ] && [ "$_snap" -nt "$0" ] && bash -n "$_snap" 2>/dev/null; then
    PAIMON_LAUNCHER_SNAPSHOT=1 exec bash "$_snap" "$@"
  fi
  _snaptmp="${_snap}.tmp.$$"
  # 必须原子替换（temp+mv）：cat 直写 $_snap 会在同一 inode 上截断重写——其他正在跑的
  # 会话的 bash 还在按 fd 读这个文件，读到新写入的半截内容（源文件被 edit 工具就地改写时
  # 的快照）→ 退出时尾部语法错误，且 EXIT trap 的 kitty pop/stty sane 不执行 →
  # kitty 序列泄漏（2026-08-15 实测：launcher 死于 849 行 + ^[[99;5:3u 泄漏同根）。
  # mv 换新 inode：运行中的会话继续读旧 inode 的完整文件，互不干扰。
  if cat "$0" > "$_snaptmp" 2>/dev/null && bash -n "$_snaptmp" 2>/dev/null; then
    chmod +x "$_snaptmp" 2>/dev/null
    if mv -f "$_snaptmp" "$_snap" 2>/dev/null; then
      PAIMON_LAUNCHER_SNAPSHOT=1 exec bash "$_snap" "$@"
    fi
  fi
  rm -f "$_snaptmp" 2>/dev/null
fi
export PAIMON_CODING_AGENT_DIR="$PAIMON_HOME/agent"
# 让 pi-dist 的 getAgentDir() 也指向 ~/.teyvat/agent，而不是默认的 ~/.pi/agent，
# 避免原生 pi /model 切换影响 genshin 的模型配置。
export PI_CODING_AGENT_DIR="$PAIMON_CODING_AGENT_DIR"
# 2026-08-18 修复 0.3.0 更名遗留：APP_NAME=genshin → pi 读 GENSHIN_CODING_AGENT_DIR（非 PI_/PAIMON_）。
# 此前变量名失配导致 getAgentDir() 回落默认 ~/.pi/agent，/m 读 ~/.pi/agent/models.json（漏 qwen 等新模型）。
export GENSHIN_CODING_AGENT_DIR="$PAIMON_CODING_AGENT_DIR"
export PI_CODING_AGENT_SESSION_DIR="$PAIMON_HOME/sessions"
export NODE_PATH="$PAIMON_RUNTIME/node_modules"
MEMORY_DIR="$PAIMON_HOME/MemoryData"
PLIST="$MEMORY_DIR/plist.json"
mkdir -p "$MEMORY_DIR"

if [ ! -f "$RUNTIME_CLI" ]; then
  echo "Error: teyvat runtime not installed. Run bash install.sh first."
  exit 1
fi

# ── i18n: 简体中文 or English ──
PAIMON_SETTINGS="$PAIMON_CONFIG/settings.json"
PAIMON_LANG=""
[ -f "$PAIMON_SETTINGS" ] && PAIMON_LANG=$(node --input-type=commonjs -e "try{console.log(JSON.parse(require('fs').readFileSync('$PAIMON_SETTINGS','utf8')).lang||'')}catch{console.log('')}" 2>/dev/null)
if [ -z "$PAIMON_LANG" ]; then
  case "${LANG:-}${LC_ALL:-}" in *zh_CN*) PAIMON_LANG="zh";; *) PAIMON_LANG="en";; esac
fi
export PAIMON_LANG

# 统一确认函数：只有 Y 通过
_confirm() {
  local prompt_zh="$1"
  local prompt_en="$2"
  if [ "$PAIMON_LANG" = "zh" ]; then
    read -p "$prompt_zh (Y 确认，其他取消) " CONFIRM
  else
    read -p "$prompt_en (Y to confirm) " CONFIRM
  fi
  case "$CONFIRM" in y|Y) return 0;; *) return 1;; esac
}

# 统一双语消息函数（PAIMON_LANG=zh 时输出中文，否则英文）
_l() {
  local zh="$1"; local en="$2"
  if [ "$PAIMON_LANG" = "zh" ]; then echo "$zh"; else echo "$en"; fi
}

# 日志轮转（2026-09-11 prime-agent）：LogData 之前没有任何上限——单个 console.log 长到 337MB、LogData 累计 966MB。
# 规则：单个日志超过 32MB 就改名成 <name>.1（覆盖上一代，只留一代），下次写入从新文件开始。
# 用 mv 而不是 truncate：已经在写的进程跟着自己的 inode 走，不会被截断写坏（轮转只在启动新进程前调用）。
_rotate_log() {
  local f="$1" cap_mb="${2:-32}" sz
  [ -f "$f" ] || return 0
  sz=$(stat -f %z "$f" 2>/dev/null); [ -n "$sz" ] || sz=$(wc -c < "$f" 2>/dev/null)
  sz=$(echo "$sz" | tr -d ' ')
  case "$sz" in ''|*[!0-9]*) return 0;; esac
  [ "$sz" -gt $(( cap_mb * 1024 * 1024 )) ] || return 0
  mv -f "$f" "$f.1" 2>/dev/null || : > "$f"
}

# ── 单一真相源：把 DEEPSEEK_API_KEY 强制对齐到 models.json 里配的字面量 key ──
# 2026-08-14 提速：仅在实际启动 agent 的路径调用（列表/帮助等日常路径不再为它起 node 子进程）
__sync_dsk() {
  __DSK=$(node --input-type=commonjs -e "try{const j=JSON.parse(require('fs').readFileSync('$PAIMON_CONFIG/models.json','utf8'));const k=j.providers&&j.providers.deepseek&&j.providers.deepseek.apiKey;if(typeof k==='string'&&!k.startsWith('\$')&&k.trim())process.stdout.write(k.trim());}catch(e){}" 2>/dev/null)
  [ -n "$__DSK" ] && export DEEPSEEK_API_KEY="$__DSK"
}
[ -f "$PLIST" ] || echo '[]' > "$PLIST"

PAIMON_LIST_JS="$PAIMON_CLI/list.cjs"

# Parse flags
MODE=""
STANDALONE=0
ORIG=("$@")
# genshin n [agent [msg]] — note command (before flag loop to avoid env interference)
# 无 agent → 列出所有非 archive agent 的 notes
if [ "$1" = "n" ]; then
  shift
  if [ -z "$1" ]; then
    exec node "$HOME/.local/lib/teyvat/extensions/teyvat/god.frontend.cli/note.cjs"
  fi
  NID=$(echo "$1" | node --input-type=commonjs -e "const fs=require('fs');const list=JSON.parse(fs.readFileSync('$HOME/.teyvat/MemoryData/plist.json','utf8'));const n=process.argv[1];const p=list.find(x=>x.name===n||x.id===n);if(p)console.log(p.id)" "$1" 2>/dev/null)
  [ -z "$NID" ] && { echo "agent not found: $1"; exit 1; }
  shift; exec node "$HOME/.local/lib/teyvat/extensions/teyvat/god.frontend.cli/note.cjs" "$NID" "$@"
fi
# genshin b / backup — teyvat 云备份（2026-09-12 用户指派）
# 必须放在 flag 循环前：要透传子命令（config/init/now/status）与 --endpoint= 等参数，
# 否则 --endpoint= 会被 flag 循环当作未知 POS 参数误吞。
if [ "$1" = "b" ] || [ "$1" = "backup" ]; then
  shift
  # 注意：此处必须用 L20 已定义的 $PAIMON_CLI（不能用 $PAIMON_CLI_TS——那个在 L277 子命令路由区才定义，
  # 在此处展开为空 → bun "" → 只打印 usage。2026-09-12 修）
  cd "$PAIMON_EXT/.." && exec bun "$PAIMON_CLI/cli.ts" backup ${@+"$@"}
fi
POS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --archive|-a) MODE="archive"; shift;;
    --archived|-A) MODE="archived"; shift;;
    --unarchive|-ua) MODE="unarchive"; shift;;
    --org|-o) MODE="org"; shift;;
    --note|-n) MODE="note"; shift;;
    n) MODE="note"; shift;;
    --kill|-k) MODE="kill"; shift;;
    --tmux|-t) MODE="tmux"; shift;;
    --mobile|-m) MODE="mobile"; shift;;

    --metaconsciousness|-mc) MODE="mc"; shift;;
    --hippocampus|-hc) MODE="hc"; shift;;
    --web|-w) MODE="web"; shift;;
    --detail|-D) export PAIMON_DETAIL=1; shift;;
    --silent) export PAIMON_SILENT=1; shift;;
    --settings|-s) MODE="settings"; shift;;
    --help|-h)
      node "$PAIMON_LIST_JS" "$PLIST" "$MEMORY_DIR" "$PAIMON_LANG" help
      exit 0;;
    --version|-v)
      if [ -z "$2" ] || [ "${2:0:1}" = "-" ]; then
        # genshin -v: show available versions
        echo ""
        if [ -f "$PAIMON_HOME/agent/version.json" ]; then
          node --input-type=commonjs -e "
            const fs=require('fs'),h=require('os').homedir(),lang=process.env.PAIMON_LANG||'en',zh=lang==='zh';
            const cur=JSON.parse(fs.readFileSync(h+'/.teyvat/agent/version.json','utf8'));
            const C=zh?'当前':'current', H=zh?'通道':'channels', N=zh?'(无)':' (none)';
            // 2026-09-07：prerelease 双号（ISSUE 138）——prerelease 显示实际 dev 号（用户关心内容对应哪个 dev，alpha 是发布管道内部号）。
            const dispVer = (cur.channel==='prerelease' && cur.pinnedDev) ? cur.pinnedDev : cur.genshin;
            console.log('  '+C+': ' + dispVer + ' (' + (cur.channel||'minutely') + ', pi v'+cur.pi+')');
            console.log('');
            console.log('  '+H+':');
            const pad = (s,n) => s + ' '.repeat(Math.max(0, n - s.length));
            const rows=[];
            const isCur = (ch) => (cur.channel||'minutely') === ch ? ' ◀' : '';
            // minutely
            rows.push(['minutely', cur.genshin, isCur('minutely')]);
            // dev-stable: 从 git tag 读取
            let devAdded = false;
            try {
              let repoRoot = '';
              try {
                const nmLink = require('path').join('$PAIMON_EXT', 'node_modules');
                const realNm = require('fs').realpathSync(nmLink);
                const coreDir = require('path').dirname(realNm);
                repoRoot = require('child_process').execSync('git rev-parse --show-toplevel', {cwd: coreDir, encoding:'utf8', timeout:2000}).trim();
              } catch {}
              if (repoRoot) {
                const gitTags = require('child_process').execSync('git tag -l dev-stable-* | sort -rV | head -6', {cwd: repoRoot, encoding:'utf8', timeout:2000}).trim().split('\n').filter(Boolean);
                for (const t of gitTags.slice(0,5)) {
                  const v = t.replace('dev-stable-','');
                  rows.push(['dev-stable', v, isCur('dev-stable')]);
                  devAdded = true;
                }
              }
            } catch {}
            if (!devAdded) {
              try {
                const svf=h+'/.teyvat/agent/version-stable.json';
                if(fs.existsSync(svf)){const sv=JSON.parse(fs.readFileSync(svf,'utf8'));rows.push(['dev-stable', sv.genshin, isCur('dev-stable')])}
                else {rows.push(['dev-stable', N, ''])}
              } catch {rows.push(['dev-stable', N, ''])}
            }
            // prerelease: 远程 git 源——2026-09-08 修：本机跑 minutely 从不 checkout prerelease → 本地目录永远空 → 永远 (无) 假象。改查远程 prerelease 仓库 package.json（同 release 行远程机制）；本地 update-prerelease 作 fallback
            // ISSUE 138 双号：alpha 号 + 对应 pinnedDev 号都显示（用户关心内容对应哪个 dev）
            let preVer = '', preDev = '';
            try { const _pj = JSON.parse(require('child_process').execSync('curl -s -m 6 https://raw.githubusercontent.com/ApolloZhangOnGithub/teyvat-prerelease/main/package.json',{encoding:'utf8',timeout:8000}).trim()); preVer = _pj.version || ''; preDev = _pj.pinnedDev || ''; } catch {}
            if (!preVer) try { const pp = h + '/.local/lib/teyvat/update-prerelease/package.json'; if (fs.existsSync(pp)) { const _pj = JSON.parse(fs.readFileSync(pp,'utf8')); preVer = _pj.version || ''; preDev = _pj.pinnedDev || ''; } } catch {}
            rows.push(['prerelease', (preVer || N) + (preVer && preDev ? '  → ' + preDev : ''), isCur('prerelease')])
            // release: npm + GitHub  ⚠️ npm 分发已废弃（2026-09-05 用户定稿，见 Versioning WIKI）——优先 git 源
            let relVer = '';
            try{relVer=require('child_process').execSync('npm view teyvat version 2>/dev/null',{encoding:'utf8',timeout:3000}).trim()}catch{}
            if(!relVer) try{relVer=require('child_process').execSync('npm view pi-coding-master version 2>/dev/null',{encoding:'utf8',timeout:3000}).trim()}catch{}
            if(!relVer) try{const rv=require('child_process').execSync('git ls-remote --tags https://github.com/ApolloZhangOnGithub/teyvat-release.git 2>/dev/null',{encoding:'utf8',timeout:5000});const tags=rv.split('\\n').map(l=>l.replace(/.*refs\\/tags\\//,'')).filter(t=>t.startsWith('v')).sort().reverse();relVer=tags[0]||''}catch{}
            rows.push(['release', relVer||N, ''])
            const nw=Math.max(...rows.map(r=>r[0].length),10), vw=Math.max(...rows.map(r=>r[1].length),8);
            for(const r of rows) console.log('    '+pad(r[0],nw)+'  '+pad(r[1],vw)+'  '+r[2]);
          " 2>/dev/null
        else
          echo "  genshin version unknown"
        fi
        echo ""
        exit 0
      fi
      # genshin -v dev-stable: use dev-stable channel
      VCHANNEL="$2"; shift; shift;;
    --standalone) STANDALONE=1; shift;;
    --*)
      case "${ORIG[0]}" in
        config|provider|p|doctor|im|daemon|attach|update|rename|clone|c|login|logout|unbind|whoami|d|devices|sync|help|h|version|v)
          POS+=("$1"); shift;;
        *)
          __sync_dsk; exec node "$RUNTIME_CLI" "${ORIG[@]}";;
      esac;;
    *) POS+=("$1"); shift;;
  esac
done
set -- "${POS[@]+"${POS[@]}"}"

NAME="$1"
[ "$MODE" != "note" ] && shift 2>/dev/null

# ── 子命令路由 ──
PAIMON_CLI_TS="$PAIMON_CLI/cli.ts"
case "$NAME" in
  help|h)
    node "$PAIMON_LIST_JS" "$PLIST" "$MEMORY_DIR" "$PAIMON_LANG" help
    exit 0;;
  version|v)
    exec "$0" --version "$@";;
  doctor)
    cd "$PAIMON_EXT/.." && bun "$PAIMON_CLI_TS" doctor "$@"
    exit $?;;
  config)
    # 2026-09-07：config 子命令（genshin config provider <name> --base-url <url> [--token <key>]——自动配 OpenAI 兼容 provider）
    cd "$PAIMON_EXT/.." && bun "$PAIMON_CLI_TS" config "$@"
    exit $?;;
  provider|p)
    # 2026-09-16（用户）：provider 从 config provider 独立——用 provider（list）/ add / remove；add与remove 均带 Y/n 确认
    cd "$PAIMON_EXT/.." && bun "$PAIMON_CLI_TS" provider "$@"
    exit $?;;
  rename)
    cd "$PAIMON_EXT/.." && bun "$PAIMON_CLI_TS" rename "$@"
    exit $?;;
  clone|c)
    cd "$PAIMON_EXT/.." && bun "$PAIMON_CLI_TS" clone "$@"
    exit $?;;
  login|logout|unbind|whoami)
    cd "$PAIMON_EXT/.." && bun "$PAIMON_CLI_TS" "$NAME" "$@"
    exit $?;;
  d|devices)
    # [2026-09-05] 设备管理（devices.cjs）：无参=列表；rn <id> <名>=改名；<name|编号|id>=查看该设备 genshin 快照（不做远程执行）
    node "$PAIMON_CLI/devices.cjs" "$@"
    exit $?;;
  im)
    # [2026-09-13] IM 前端入口：--local=起本机后端（god.backend.im，:8790）+开 localhost；无参=开公网网页
    # 前端 god.frontend.im（index.html 本机版 / im.html 公网版）；后端 god.backend.im（2026-09-16 从 I.Ecosystems/im.server 迁入）
    if [ "$1" = "--local" ]; then
      IM_SRV="$PAIMON_EXT/god.backend.im/im.mjs"
      if [ ! -f "$IM_SRV" ]; then
        echo "$(_l "  god.backend.im 未部署（runtime 缺 god.backend.im/im.mjs）——先 make 部署" "  god.backend.im not deployed (runtime missing god.backend.im/im.mjs) — run make first")"
        exit 1
      fi
      if ! curl -s --max-time 1 "http://127.0.0.1:8790/" >/dev/null 2>&1; then
        # [2026-12-18] 优先用 im-daemon.mjs；缺时 setsid 直接后台拉起 im.mjs
        if [ -f "$(dirname "$IM_SRV")/im-daemon.mjs" ]; then
          node "$(dirname "$IM_SRV")/im-daemon.mjs" "$IM_SRV" "$PAIMON_HOME/LogData/im-server.log" >/dev/null 2>&1
        else
          perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' -- node "$IM_SRV" >> "$PAIMON_HOME/LogData/im-server.log" 2>&1 &
        fi
        sleep 1
      fi
      IM_URL="http://127.0.0.1:8790/"
    else
      IM_URL="${IM_PUBLIC_URL:-https://sync.paimon.beer/im/}"
    fi
    case "$(uname)" in
      Darwin) open "$IM_URL" 2>/dev/null || echo "  $IM_URL";;
      *) xdg-open "$IM_URL" >/dev/null 2>&1 || echo "  $IM_URL";;
    esac
    echo "$(_l "  IM: $IM_URL" "  IM: $IM_URL")"
    exit $?;;
  daemon)
    # [2026-12-18] PROPOSAL 043 阶段 1：teyvat 中心 daemon 控制面（god.frontend.cli/daemon.cjs）
    DAEMON_JS="$PAIMON_CLI/daemon.cjs"
    DAEMON_SOCK="$PAIMON_HOME/RuntimeCache/daemon.sock"
    DAEMON_PIDF="$PAIMON_HOME/RuntimeCache/daemon.pid"
    _daemon_pid() { cat "$DAEMON_PIDF" 2>/dev/null; }
    case "$1" in
      start)
        _dp="$(_daemon_pid)"
        if [ -S "$DAEMON_SOCK" ] && [ -n "$_dp" ] && kill -0 "$_dp" 2>/dev/null; then
          echo "$(_l "  teyvat daemon 已在运行 (PID $_dp)" "  teyvat daemon is already running (PID $_dp)")"
          exit 0
        fi
        mkdir -p "$PAIMON_HOME/LogData/_daemon" 2>/dev/null
        perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' -- node "$DAEMON_JS" >> "$PAIMON_HOME/LogData/_daemon/daemon.log" 2>&1 &
        for _w in $(seq 1 30); do [ -S "$DAEMON_SOCK" ] && break; sleep 0.1; done
        _dp="$(_daemon_pid)"
        if [ -S "$DAEMON_SOCK" ]; then
          echo "$(_l "  teyvat daemon 已启动 (PID $_dp)" "  teyvat daemon started (PID $_dp)")"
          exit 0
        else
          echo "$(_l "  teyvat daemon 启动失败，见 $PAIMON_HOME/LogData/_daemon/daemon.log" "  teyvat daemon failed to start — see $PAIMON_HOME/LogData/_daemon/daemon.log")"
          exit 1
        fi;;
      stop)
        _dp="$(_daemon_pid)"
        if [ -n "$_dp" ] && kill -0 "$_dp" 2>/dev/null; then
          kill "$_dp" 2>/dev/null
          for _w in $(seq 1 25); do kill -0 "$_dp" 2>/dev/null || break; sleep 0.1; done
          kill -0 "$_dp" 2>/dev/null && kill -9 "$_dp" 2>/dev/null
          echo "$(_l "  teyvat daemon 已停止" "  teyvat daemon stopped")"
        else
          echo "$(_l "  teyvat daemon 未运行" "  teyvat daemon is not running")"
        fi
        rm -f "$DAEMON_SOCK" 2>/dev/null; exit 0;;
      status)
        _dp="$(_daemon_pid)"
        if [ -S "$DAEMON_SOCK" ] && [ -n "$_dp" ] && kill -0 "$_dp" 2>/dev/null; then
          echo "$(_l "  teyvat daemon 运行中 (PID $_dp)" "  teyvat daemon running (PID $_dp)")"
          exit 0
        else
          echo "$(_l "  teyvat daemon 未运行" "  teyvat daemon is not running")"
          exit 1
        fi;;
      restart)
        # 2026-12-21（用户定稿，ISSUE 295）：平滑重启 —— 保留 worker（dev-01/debug-01 不断）、daemon 自身换进程。
        # 权限：目前只允许 dev-01(af5c5269) / debug-01(6395131c) 调用（PAIMON_AGENT_ID 白名单）。
        case "${PAIMON_AGENT_ID:-}" in
          af5c5269|6395131c) ;;
          *)
            echo "$(_l "  daemon restart 仅限 dev-01 / debug-01 调用（当前 PAIMON_AGENT_ID=${PAIMON_AGENT_ID:-无}）" "  daemon restart is restricted to dev-01 / debug-01 (PAIMON_AGENT_ID=${PAIMON_AGENT_ID:-none})")"
            exit 1;;
        esac
        node --input-type=commonjs -e '
          const net=require("net"), path=require("path"), os=require("os"), fs=require("fs");
          const home=process.env.PAIMON_HOME||path.join(os.homedir(),".teyvat");
          const sock=path.join(home,"RuntimeCache","daemon.sock");
          if(!fs.existsSync(sock)){ console.error("  daemon 未运行"); process.exit(1); }
          const c=net.connect(sock); let buf="";
          c.on("connect",()=>{ c.write(JSON.stringify({id:"restart",type:"daemon_restart"})+"\n"); });
          c.on("data",(d)=>{ buf+=d; const i=buf.indexOf("\n"); if(i<0) return; try{ const o=JSON.parse(buf.slice(0,i)); if(o.type==="response"){ console.log("  teyvat daemon 正在平滑重启（保留 worker）…"); try{c.end();}catch(e){} process.exit(o.success?0:1); } }catch(e){} });
          c.on("error",(e)=>{ console.error("  daemon restart 失败: "+e.message); process.exit(1); });
          setTimeout(()=>{ console.error("  daemon restart 超时"); process.exit(1); }, 5000);
        '
        exit $?;;
      *)
        echo "  usage: genshin daemon start|stop|status|restart"; exit 1;;
    esac;;
  attach)
    # [2026-12-18] PROPOSAL 043 阶段 2：genshin attach <name|sid> [--text] [--create]
    #   默认 = TUI 客户端（RemoteSession：环境变量 PAIMON_ATTACH_SID 被 main.js override 读 → 走 RemoteSession）
    #   --text = 纯文本客户端（attach.cjs，阶段 2 第一步）；无参 = 列 daemon session（同样走 attach.cjs）
    _at_text=0; _at_target=""
    for _a in "$@"; do
      case "$_a" in
        --text) _at_text=1;;
        --*) ;;
        "") ;;
        *) [ -z "$_at_target" ] && _at_target="$_a";;
      esac
    done
    if [ "$_at_text" = "1" ] || [ -z "$_at_target" ]; then
      node "$PAIMON_CLI/attach.cjs" "$@"
      exit $?
    fi
    # name|sid → sid（同 list.cjs 源：plist.json 非 archive）
    _at_id=$(node --input-type=commonjs -e "
      const fs=require('fs');
      const all=JSON.parse(fs.readFileSync('$PLIST','utf8'));
      const arg=process.argv[1];
      const na=all.filter(x=>!x.archived);
      // 非 archive 优先；找不到再允许 archived 按 id 匹配（genshin <name> 已确认过的 agent 走 attach 时不再拦）
      const hit=na.find(x=>x.id===arg||x.name===arg)||all.find(x=>x.id===arg);
      if(hit) console.log(hit.id);
    " "$_at_target" 2>/dev/null)
    if [ -z "$_at_id" ]; then
      echo "$(_l "未找到 agent: $_at_target (attach 需要完整名字或 ID)" "Agent not found: $_at_target (attach needs full name or ID)")"
      exit 1
    fi
    # daemon 没跑 → 自动 start（同 genshin daemon start 的起法）
    if [ ! -S "$PAIMON_HOME/RuntimeCache/daemon.sock" ]; then
      echo "$(_l "  daemon 未运行，自动启动…" "  daemon not running — starting…")"
      mkdir -p "$PAIMON_HOME/LogData/_daemon" 2>/dev/null
      perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' -- node "$PAIMON_CLI/daemon.cjs" >> "$PAIMON_HOME/LogData/_daemon/daemon.log" 2>&1 &
      for _w in $(seq 1 50); do [ -S "$PAIMON_HOME/RuntimeCache/daemon.sock" ] && break; sleep 0.1; done
    fi
    [ -f "$PAIMON_HOME/config/env-keys.sh" ] && . "$PAIMON_HOME/config/env-keys.sh"
    __sync_dsk 2>/dev/null || true
    _at_name=$(node --input-type=commonjs -e "try{const j=JSON.parse(require('fs').readFileSync(process.argv[1]+'/identity.json','utf8'));if(j&&j.name)console.log(j.name)}catch(e){}" "$PAIMON_HOME/IdentityData/$_at_id" 2>/dev/null)
    [ -z "$_at_name" ] && _at_name="$_at_id"
    _at_ver=$(node --input-type=commonjs -e "try{const j=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));if(j&&j.genshin)console.log(j.genshin)}catch(e){}" "$PAIMON_HOME/agent/version.json" 2>/dev/null)
    export PAIMON_ATTACH_SID="$_at_id"
    export PAIMON_AGENT_ID="$_at_id"
    export PAIMON_AGENT_NAME="$_at_name"
    [ -n "$_at_ver" ] && export PAIMON_CURRENT_VERSION="$_at_ver"
    # PROPOSAL 044 Stage C：纯前端 TUI 客户端 —— 不加载 -e index.ts，零器官装配，直连 daemon.sock
    exec node "$RUNTIME_CLI" -ne --session-dir "$PAIMON_HOME/SessionData/$_at_id"
    ;;
  sync)
    # [云同步已废弃 2026-09-05，PROPOSAL 036 替代] agent 单机存活，不做跨机状态同步；代码保留不删。
    echo "$(_l "  云同步已废弃（agent 单机存活，机间走 social 通讯）。" "  Cloud sync deprecated (agents live per-machine; cross-device via social).")"
    exit $?;;
  update)
    echo ""
    echo -e "  \033[1mgenshin update\033[0m"
    echo "  ─────────────────────────────────"
    SOURCE_DIR="$HOME/.local/lib/teyvat/source"
    FORCE=0
    [ "$1" = "--force" ] || [ "$1" = "-f" ] && FORCE=1
    # ── update 动画：spinner（git pull/clone 阶段无输出时给转圈反馈——2026-09-15 用户要求，复用 install-prerelease 模式）──
    _tt_spinner() { # $1=pid $2=label——转圈直到进程结束（带计秒，用户 2026-09-23 要求）
      local pid=$1 label="$2" chars='⠋⠙⠹⠸⠼⠴⠦⠧⠇⠠' i=0 _t0=$(date +%s)
      printf "  \033[2m%s  " "$label"
      while kill -0 "$pid" 2>/dev/null; do
        local _el=$(( $(date +%s) - _t0 )) _ts="${_el}s"
        [ "$_el" -ge 60 ] && _ts="$((_el/60))m$((_el%60))s"
        printf "\r  \033[36m%s\033[2m %s (%s)\033[0m" "${chars:i%10:1}" "$label" "$_ts"
        i=$((i+1)); sleep 0.08
      done
      printf "\r                                                     \r"
    }
    _tt_run_bg() { # $1=label 其余=命令——后台跑 + spinner，吞输出（成功/失败由退出码）
      local label="$1"; shift
      "$@" >/dev/null 2>&1 &
      local pid=$!
      _tt_spinner "$pid" "$label"
      wait "$pid"
    }
    # 2026-09-22（#10 imac agent）：git pull 带 --force 出口——本地脏改动冲突时备份+丢弃+干净拉取，
    # 非 force 则列冲突文件 + 友好两个出口（不再吐截断的原始 git 输出）。
    _pull_update() { # $1=repo dir —— 返回 0 成功 / 1 失败
      local dir="$1"
      if [ "$FORCE" = "1" ]; then
        if [ -n "$(git -C "$dir" status --porcelain 2>/dev/null)" ]; then
          local bak="$dir/.local-changes-$(date +%Y%m%d-%H%M%S).diff"
          git -C "$dir" diff > "$bak" 2>/dev/null
          echo -e "  \033[33m*\033[0m 本地改动已备份到 $bak"
          # 2026-09-23：autostash pop 冲突后仓库是 **unmerged** 态（merge 冲突标记），
          # git checkout -- . 解决不了（报 "path ... is unmerged"）。改用 reset --hard HEAD 一并丢弃。
          git -C "$dir" merge --abort 2>/dev/null
          git -C "$dir" reset --hard HEAD 2>/dev/null
          git -C "$dir" clean -fd 2>/dev/null
        fi
        _tt_run_bg "拉取更新中" git -C "$dir" pull --ff-only
        return $?
      fi
      # 2026-09-25（ISSUE 282 二次加固——采纳阿里云 agent 的实测发现）：
      # 发布镜像是**只读副本**，但它会被运行时/update **自动改写**（实测：apps.json 的 `generated` 时间戳、
      # .last-deployed-head）→ 每跑一轮仓库就脏 → 下次 pull 就因「本地改动 + 未完成合并」卡死
      # （这正是本次 UU(unmerged) 的成因）。所以**不能只清一次冲突态，而要每次 pull 前都把工作区对齐 HEAD**。
      # 改动先备份到 .diff（发布镜像的本地改动无价值，但保留退路），再 merge --abort + reset --hard + clean -fd。
      # 注：clean 不带 -x（不动 .gitignore 里的文件）；apps.json 的改动仅为时间戳，丢弃无副作用（对方实测）。
      if [ -n "$(git -C "$dir" status --porcelain 2>/dev/null)" ]; then
        local _bak="$dir/.local-changes-$(date +%Y%m%d-%H%M%S).diff"
        git -C "$dir" diff > "$_bak" 2>/dev/null
        echo -e "  \033[33m*\033[0m 本地改动已备份到 $_bak（发布镜像为只读副本，工作区将被重置）"
        git -C "$dir" merge --abort 2>/dev/null
        git -C "$dir" reset --hard HEAD 2>/dev/null
        git -C "$dir" clean -fd 2>/dev/null
      fi
      if _tt_run_bg "拉取更新中" git -C "$dir" pull --ff-only --autostash; then
        return 0
      fi
      echo -e "  \033[31mERROR\033[0m 更新与本地改动冲突，autostash 无法自动合并。"
      echo -e "  本地改动/冲突文件："
      git -C "$dir" status --porcelain 2>/dev/null | head -20
      echo -e "  两个出口："
      echo -e "    \033[1mgenshin update --force\033[0m —— 备份本地改动到 .diff 后，放弃本地改动、用上游新版"
      echo -e "    或：自行 git 处理后再 update（保留本地改动）"
      return 1
    }
    VER_JSON="$HOME/.teyvat/agent/version.json"
    CHANNEL="minutely"
    [ -f "$VER_JSON" ] && CHANNEL=$(node -e "try{console.log(JSON.parse(require('fs').readFileSync('$VER_JSON','utf8')).channel)}catch{console.log('minutely')}" 2>/dev/null)
    # 2026-09-09（用户定稿：dev/minutely 线 genshin update 应显示无需更新）：
    # minutely = dev 源码自动构建线——每次 make dev-minutely 自动部署已最新，手动 update 无意义。
    # 不跑源码 pull/install（Windows WSL 等环境跑 dev 线 update 会误走源码逻辑/失败）。
    if [ "$CHANNEL" = "minutely" ]; then
      echo "  channel: minutely (dev 自动构建线——已自动部署最新)"
      echo -e "  \033[32mOK\033[0m minutely 无需更新（每次 dev 构建自动部署；要换通道请用发布线安装）"
      rm -f "$HOME/.teyvat/RuntimeCache/update-check.json" 2>/dev/null
      exit 0
    fi
    _detect_proxy  # 2026-09-16：只在 update（git 访问 GitHub）时探测代理——进入 agent 不访问网络，不探测不刷日志
    if [ "$CHANNEL" = "release" ]; then
      # ⚠️ npm 分发已废弃（2026-09-05 用户定稿）——release 改走 git tag（teyvat-release 仓库）
      echo "  channel: release (git tag)"
      UP_DIR="$HOME/.local/lib/teyvat/update-release"
      mkdir -p "$UP_DIR"
      if [ ! -d "$UP_DIR/.git" ]; then
        git clone https://github.com/ApolloZhangOnGithub/teyvat-release.git "$UP_DIR" 2>&1 | tail -2
      else
        _tt_run_bg "拉取 release 更新中" git -C "$UP_DIR" pull --ff-only
      fi
      echo -e "  \033[32mOK\033[0m release 源已更新（$UP_DIR）——运行其中的 C.deploy/install.sh 完成部署"
    elif [ "$CHANNEL" = "prerelease" ] || [ "$CHANNEL" = "beta" ]; then
      # prerelease/beta 通道（2026-09-05 起纯 git，不走 npm）：拉 teyvat-prerelease → 手动 install.sh
      # （install.sh 已支持 core/ 包结构：PKG_ROOT 检测到 core/ 即按 prerelease 布局部署）
      #
      # ⚠️ 2026-09-07 错误警示（LESSON 067）：wsl-compatibility-researcher-01 曾把本分支擅自改成
      #   "teyvat-dev fetch tags + checkout" 方案（计划 A：C.deploy 并回 dev 仓库 + git tag），
      #   并物理迁移 C.deploy → A.core/deploy/。用户从未拍板此方案（仅授权"研究实现"），
      #   且 ISSUE 138（debug-01 实施）已验证合成仓库路线可用。已回滚复原，**不要改回 tag 方案、
      #   不要物理迁移目录结构**——发布通道改动前必须先经用户确认。详见 LESSON 067。
      echo "  channel: $CHANNEL (teyvat-prerelease, git)"
      UP_DIR="$HOME/.local/lib/teyvat/update-prerelease"
      mkdir -p "$UP_DIR"
      if [ ! -d "$UP_DIR/.git" ]; then
        if ! git clone https://github.com/ApolloZhangOnGithub/teyvat-prerelease.git "$UP_DIR"; then
          echo -e "  \033[31mERROR\033[0m prerelease clone 失败（网络/代理问题？）"
          exit 1
        fi
      else
        _pull_update "$UP_DIR" || exit 1
      fi
      # 触发部署（postinstall 语义等价物）：显式跑包内 install.sh。install.sh 防裸跑要求 make 环境
      # （PAIMON_VIA_MAKE=1 + MAKELEVEL）——prerelease 消费方无 make，这里显式伪装
      # PAIMON_VER 从包内 package.json 读（version.json 只有 PAIMON_VER 非空才更新）
      PKG_VER=$(node -e "console.log(require('$UP_DIR/package.json').version)" 2>/dev/null)
      # update 遥测（2026-09-09）：部署前旧版本 + 触发者（agent env 有 PAIMON_AGENT_ID=agent 触发；否则 user）
      OLD_VER=$(node -e "try{console.log(JSON.parse(require('fs').readFileSync('$VER_JSON','utf8')).genshin)}catch(e){console.log('unknown')}" 2>/dev/null)
      UP_TRIGGER="user"; [ -n "${PAIMON_AGENT_ID:-}" ] && UP_TRIGGER="agent"
      # 部署判断用 git HEAD 而非版本号（同版本号重发合法——prerelease 是 dev 滚动；HEAD 变化=有新提交才部署）
      NEW_HEAD=$(git -C "$UP_DIR" rev-parse HEAD 2>/dev/null)
      OLD_HEAD=""
      [ -f "$UP_DIR/.last-deployed-head" ] && OLD_HEAD=$(cat "$UP_DIR/.last-deployed-head" 2>/dev/null)
      if [ -n "$NEW_HEAD" ] && [ "$NEW_HEAD" = "$OLD_HEAD" ]; then
        echo -e "  \033[32mOK\033[0m 无新提交 ($PKG_VER)，跳过部署"
        rm -f "$HOME/.teyvat/RuntimeCache/update-check.json" 2>/dev/null
        exit 0
      fi
      PKG_PINNED=$(node -e "console.log(require('$UP_DIR/package.json').pinnedDev||'')" 2>/dev/null)
      # 2026-09-16（用户报"拉取有动画但之后卡着闪烁光标"）：install.sh 输出被 `| tail -5` 吞掉——
      # install.sh 里 pip/npm 自动装依赖慢时（网络/下载），用户看不到任何进度 → 以为卡死。
      # 修：install.sh 阶段挂 spinner（输出重定向日志，失败时显示日志尾部）——不再无声卡死。
      ( cd "$UP_DIR" && PAIMON_VIA_MAKE=1 MAKELEVEL=1 PAIMON_CHANNEL=prerelease PAIMON_VER="$PKG_VER" PAIMON_PINNED_DEV="$PKG_PINNED" bash deploy/install.sh > "$UP_DIR/.update-install.log" 2>&1 ) &
      _inst_pid=$!
      _tt_spinner "$_inst_pid" "部署更新中"
      wait "$_inst_pid" && _inst_ok=1 || _inst_ok=0
      if [ "$_inst_ok" = "1" ]; then
        echo "$NEW_HEAD" > "$UP_DIR/.last-deployed-head"
        echo -e "  \033[32mOK\033[0m prerelease $PKG_VER 已更新并部署"
        rm -f "$HOME/.teyvat/RuntimeCache/update-check.json" 2>/dev/null
        # update 遥测管线（2026-09-09——本地日志 + server 上报绑定账号；失败静默不阻塞）
        _TEL="$HOME/.local/lib/teyvat/extensions/teyvat/god.frontend.cli/telemetry-update.sh"
        [ -x "$_TEL" ] && bash "$_TEL" "$OLD_VER" "$PKG_VER" "$CHANNEL" "$UP_TRIGGER" || true
      else
        echo -e "  \033[31mERROR\033[0m prerelease 更新失败（部署日志尾部：）"
        tail -8 "$UP_DIR/.update-install.log" 2>/dev/null
        exit 1
      fi
    elif [ -d "$SOURCE_DIR/.git" ]; then
      echo "  channel: $CHANNEL (source: $SOURCE_DIR)"
      cd "$SOURCE_DIR" || { echo "  ERROR: 进不去 $SOURCE_DIR"; exit 1; }
      _pull_update "$SOURCE_DIR" || exit 1
      # 2026-09-11（prime-agent）：原来是硬编码 `Codebase/deploy/install.sh` —— 那是 Continents 重构**之前**的布局，
      # 现在源码树是 A.core/ + C.deploy/（见 C.deploy/bootstrap.sh）；照旧路径必然 "No such file"，
      # 也就是 source 通道的 `genshin update` 一直是坏的。改为按候选探测 + 找不到就明确报错。
      _INST=""
      for _cand in "C.deploy/install.sh" "deploy/install.sh" "Codebase/deploy/install.sh"; do
        [ -f "$SOURCE_DIR/$_cand" ] && { _INST="$SOURCE_DIR/$_cand"; break; }
      done
      [ -n "$_INST" ] || { echo "  ERROR: 在 $SOURCE_DIR 里找不到 install.sh（试过 C.deploy/ deploy/ Codebase/deploy/）"; exit 1; }
      PAIMON_CHANNEL="$CHANNEL" bash "$_INST"
    else
      echo "  ERROR: cannot locate source. reinstall with bootstrap.sh"
      exit 1
    fi
    exit $?;;
  uninstall)
    echo ""
    echo -e "  \033[1mgenshin uninstall\033[0m"
    echo "  ─────────────────────────────────"
    echo "  will remove:"
    echo "    ~/.local/bin/genshin            (launcher)"
    echo "    ~/.local/bin/mobile            (mobile cli)"
    echo "    ~/.local/bin/identity          (identity cli)"
    echo "    ~/.local/lib/teyvat/extensions (extensions)"
    echo "    ~/.local/lib/teyvat/runtime    (runtime)"
    echo ""
    echo -e "  \033[33mnot removed:\033[0m"
    echo "    ~/.teyvat/                     (agent data, config)"
    echo "    ~/.local/lib/teyvat/source     (source code)"
    echo ""
    read -p "  continue? [y/N] " CONFIRM
    if [ "$CONFIRM" != "y" ] && [ "$CONFIRM" != "Y" ]; then
      echo "  cancelled"
      exit 0
    fi
    rm -f "$HOME/.local/bin/genshin" "$HOME/.local/bin/mobile" "$HOME/.local/bin/mobile-runner.mjs" "$HOME/.local/bin/identity"
    rm -rf "$HOME/.local/lib/teyvat/extensions" "$HOME/.local/lib/teyvat/extensions-stable" "$HOME/.local/lib/teyvat/runtime"
    echo -e "  \033[32mOK\033[0m uninstalled. agent data preserved in ~/.teyvat/"
    echo "  to reinstall: bash <(curl -fsSL https://paimon.beer/install-dev)"   # 2026-09-11 更正：旧的 raw.githubusercontent .../Codebase/deploy/bootstrap.sh 已 404（实测），teyvat-dev 里没有该路径；paimon.beer/install-dev 实测 200
    exit 0;;
  archive|a)    MODE="archive"; NAME="$1"; shift 2>/dev/null;;
  unarchive|ua) MODE="unarchive"; NAME="$1"; shift 2>/dev/null;;
  archived|A)   MODE="archived"; NAME="";;
  kill|k)       MODE="kill"; NAME="$1"; shift 2>/dev/null;;
  tmux|t)       MODE="tmux"; NAME="$1"; shift 2>/dev/null;;
  meta|mc)      MODE="mc"; NAME="$1"; shift 2>/dev/null;;
  hippo|hc)     MODE="hc"; NAME="$1"; shift 2>/dev/null;;
  god|g)        MODE="god"; NAME="$1"; shift 2>/dev/null;;
  mobile|m)     MODE="mobile"; NAME="$1"; shift 2>/dev/null;;

  settings|s)   MODE="settings"; NAME="";;
  note|n)       exec node "$PAIMON_CLI/note.cjs" "$@";;
  org|o)        MODE="org"; NAME="$1"; shift 2>/dev/null;;
  bg)           MODE="bg"; NAME="$1"; shift 2>/dev/null;;
  web|w)        MODE="web"; NAME="";;
esac

# genshin god <sub> — 人类专属工具入口，跳过名字验证
# genshin god m/mobile → 手机 TUI
# genshin god h/health → 开发者 Health Dashboard
if [ "$MODE" = "god" ]; then
  case "$NAME" in
    m|mobile)  exec bun "$PAIMON_EXT/god.frontend.cli/mobile.ts";;
    h|health)  shift; exec bun "$PAIMON_EXT/god.frontend.cli/health.ts" "$@";;
    *)         echo "Usage: genshin god <m|mobile|h|health>"; exit 1;;
  esac
fi
# 向后兼容: genshin m g 仍可使用
if [ "$MODE" = "mobile" ] && { [ "$NAME" = "god" ] || [ "$NAME" = "g" ]; }; then
  exec bun "$PAIMON_EXT/god.frontend.cli/mobile.ts"
fi

# 阻止非法名字（纯数字走序号路径，不在这里拦；分组编号 1o/1f/1b/1a 及兼容 f1/o1 走分组路由，也不拦；org 模式有自己的验证）
# 2026-12-20（用户：social call 激活失败「genshin bg 未拉起」）：8 位 hex 的 agent sid（如 6395131c）也被当名字校验拦了（名字必须字母开头）——bg/attach 等命令本来就接受 sid，放行
if [ -n "$NAME" ] && [ "$MODE" != "org" ] && [ "$MODE" != "note" ] && [ "$MODE" != "note" ] && [[ ! "$NAME" =~ ^[0-9]+$ ]] && [[ ! "$NAME" =~ ^([0-9]+[ofba]|[ofba][0-9]+)$ ]] && [[ ! "$NAME" =~ ^[0-9a-f]{8}$ ]]; then
  if [ "${NAME:0:1}" = "-" ]; then
    echo "$(_l "Error: 未知选项 '$NAME'。用 genshin -h 查看用法。" "Error: unknown option '$NAME'. Use genshin -h for usage.")"
    exit 1
  fi
  if [ "${NAME:0:1}" = "/" ]; then
    echo "$(_l "Error: '$NAME' 是路径，不是名字。" "Error: '$NAME' is a path, not a name.")"
    exit 1
  fi
  # 只允许 [a-zA-Z0-9_-.]，必须字母开头，必须含数字
  if [[ ! "$NAME" =~ ^[a-zA-Z][a-zA-Z0-9_.\-]*$ ]]; then
    echo "$(_l "Error: 名字只能用英文字母、数字、下划线、点、横杠，且必须字母开头。" "Error: names may only use letters, digits, underscore, dot, dash, and must start with a letter.")"
    echo "$(_l "  示例: genshin alice_$(date +%Y%m%d)" "  e.g. genshin alice_$(date +%Y%m%d)")"
    exit 1
  fi
  if [[ ! "$NAME" =~ [0-9] ]]; then
    echo "$(_l "Error: 名字必须含数字（防止和命令混淆）。建议加日期后缀。" "Error: the name must contain a digit (to avoid clashing with commands). Add a date suffix.")"
    echo "$(_l "  示例: genshin ${NAME}_$(date +%Y%m%d)" "  e.g. genshin ${NAME}_$(date +%Y%m%d)")"
    exit 1
  fi
fi
# ── web UI ──
# ── web UI（TUI Web 版：I.Ecosystems/web-tui.server）──
if [ "$MODE" = "web" ]; then
  # 2026-09-16：原入口指向已不存在的 universe.infotech/cloud.servers/genshin-server；
  # 改为 I.Ecosystems/web-tui.server（内核 rpc 常驻 + 浏览器 TUI 界面；详见该目录 .SPEC/README）
  PAIMON_SERVER_DIR="${PAIMON_SERVER_DIR:-$PAIMON_EXT/I.Ecosystems/web-tui.server}"
  if [ ! -f "$PAIMON_SERVER_DIR/server.mjs" ]; then
    echo "Error: web-tui server not found at $PAIMON_SERVER_DIR"
    exit 1
  fi
  PAIMON_WEB_PORT="${PAIMON_WEB_PORT:-${PAIMON_PORT:-8791}}"
  lsof -t -i :"$PAIMON_WEB_PORT" 2>/dev/null | xargs kill 2>/dev/null || true
  sleep 0.5
  cd "$PAIMON_SERVER_DIR" && PAIMON_WEB_PORT="$PAIMON_WEB_PORT" nohup node server.mjs </dev/null > "$HOME/.teyvat/LogData/web-tui.log" 2>&1 &
  SERVER_PID=$!
  disown $SERVER_PID 2>/dev/null
  for i in $(seq 1 20); do
    curl -s -m 1 "http://127.0.0.1:$PAIMON_WEB_PORT/api/agents" >/dev/null 2>&1 && break
    sleep 0.5
  done
  echo "genshin web（TUI Web 版）: http://127.0.0.1:$PAIMON_WEB_PORT (pid $SERVER_PID)"
  open "http://127.0.0.1:$PAIMON_WEB_PORT"
  exit 0
fi

# ── archive 管理 ──
# ── settings ──
PAIMON_SETTINGS_JS="$PAIMON_CLI/settings.cjs"
if [ "$MODE" = "settings" ]; then
  node "$PAIMON_SETTINGS_JS" "$PAIMON_SETTINGS" "$PAIMON_LANG"
  exit 0
fi

PAIMON_LIST_SCRIPT="$(dirname "$RUNTIME_CLI")/../../../.."

if [ "$MODE" = "archived" ]; then
  if [ -n "$NAME" ]; then echo "$(_l "用法: genshin -A  (不接受额外参数)" "Usage: genshin -A  (no extra arguments)")"; exit 1; fi
  node "$PAIMON_LIST_JS" "$PLIST" "$MEMORY_DIR" "$PAIMON_LANG" archived
  exit 0
fi
if [ "$MODE" = "archive" ] || [ "$MODE" = "unarchive" ]; then
  if [ -z "$NAME" ]; then echo "$(_l "用法: genshin --$MODE <名字|序号|1-5|*> " "Usage: genshin --$MODE <name|index|1-5|*> ")"; exit 1; fi
  PAIMON_ARCHIVE_JS="$PAIMON_CLI/archive.cjs"
  node "$PAIMON_ARCHIVE_JS" "$PLIST" "$MODE" "$NAME" "$@" || exit 1
  exit 0
fi

# -- bg: 直接以 [B] 后台 headless 启动（O→B；2026-09-13 用户：此前 [B] 只能"先进前台再 Ctrl+C"，离线 agent 没有直拉路径）--
# 实现 = /h 守护链复刻：写 detached 标记 + PAIMON_HEADLESS_DAEMON=1 setsid 重启 launcher 快照（传正常启动参数）——
# 守护实例首轮即走 headless 分支（while 循环 + full-reboot 拉起 + fifo 全套都有），本进程退出释放终端。
if [ "$MODE" = "bg" ]; then
  if [ -z "$NAME" ]; then echo "$(_l "用法: genshin bg <名字|ID>  (把离线 [O] 的 agent 直接拉成后台 [B]，不进前台)" "Usage: genshin bg <name|ID>  (start an offline agent directly as background [B])")"; exit 1; fi
  _bg_hit=$(node --input-type=commonjs -e "
    const list=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).filter(x=>!x.archived);
    const arg=process.argv[2];
    const hit=list.find(x=>x.id===arg || x.name===arg);
    if(hit) console.log(hit.id + '\t' + hit.name);
  " "$PLIST" "$NAME" 2>/dev/null)
  ID="${_bg_hit%%	*}"
  BG_RESOLVED_NAME="${_bg_hit#*	}"
  [ -z "$BG_RESOLVED_NAME" ] && BG_RESOLVED_NAME="$NAME"
  if [ -z "$ID" ]; then echo "$(_l "未找到agent: $NAME (bg 需要完整名字或 ID)" "Agent not found: $NAME (bg needs full name or ID)")"; exit 1; fi
  BG_RC="$PAIMON_HOME/RuntimeCache/$ID"
  # PROPOSAL 044 Stage D：非 --standalone 时优先通过中心 daemon 拉起常驻 Worker（保留 --standalone 回退）
  if [ "${STANDALONE:-0}" != "1" ]; then
    _dq_bg=$(node "$PAIMON_CLI/daemon-query.cjs" "$ID" 2>/dev/null)
    if [ "$_dq_bg" = "alive" ]; then
      echo "$(_l " $BG_RESOLVED_NAME 已在 daemon 后台运行 — 随时用 genshin $BG_RESOLVED_NAME 进入" " $BG_RESOLVED_NAME is already running in daemon — attach with genshin $BG_RESOLVED_NAME")"
      exit 0
    fi
    BG_PID=$(grep -oE '[0-9]+' "$BG_RC/main.pid" 2>/dev/null | head -1)
    if [ -n "$BG_PID" ] && ps -p "$BG_PID" >/dev/null 2>&1; then
      echo "$(_l " $BG_RESOLVED_NAME 已在运行（[F] 前台或 [B] 后台）—— bg 只用于拉起离线 [O] 的 agent" " $BG_RESOLVED_NAME is already running — bg is only for offline agents")"
      exit 0
    fi
    if [ ! -S "$PAIMON_HOME/RuntimeCache/daemon.sock" ]; then
      mkdir -p "$PAIMON_HOME/LogData/_daemon" 2>/dev/null
      perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' -- node "$PAIMON_CLI/daemon.cjs" >> "$PAIMON_HOME/LogData/_daemon/daemon.log" 2>&1 &
      for _w in $(seq 1 50); do [ -S "$PAIMON_HOME/RuntimeCache/daemon.sock" ] && break; sleep 0.1; done
    fi
    if [ -S "$PAIMON_HOME/RuntimeCache/daemon.sock" ]; then
      _bg_res=$(node --input-type=commonjs -e '
        const net = require("net");
        const sock = process.argv[1], sid = process.argv[2], name = process.argv[3];
        const c = net.createConnection(sock);
        let buf = "";
        const timer = setTimeout(() => { console.log("ERR:timeout"); c.destroy(); process.exit(1); }, 15000);
        c.on("connect", () => c.write(JSON.stringify({ id: "bg1", type: "session_create", sid, name }) + "\n"));
        c.on("data", (d) => {
          buf += d.toString("utf8");
          let i;
          while ((i = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
            if (!line) continue;
            try {
              const o = JSON.parse(line);
              if (o.type === "response" && o.id === "bg1") {
                clearTimeout(timer);
                if (o.success) console.log("OK:" + ((o.data && o.data.pid) || ""));
                else console.log("ERR:" + (o.error || "failed"));
                c.end(); process.exit(o.success ? 0 : 1);
              }
            } catch (e) { /* ignore partial */ }
          }
        });
        c.on("error", (e) => { clearTimeout(timer); console.log("ERR:" + e.message); process.exit(1); });
      ' "$PAIMON_HOME/RuntimeCache/daemon.sock" "$ID" "$BG_RESOLVED_NAME" 2>/dev/null)
      case "$_bg_res" in
        OK:*)
          _dpid="${_bg_res#OK:}"
          echo "$(_l " ✓ $BG_RESOLVED_NAME 已在 daemon 后台运行（[B]，pid ${_dpid:-?}）— attach 进前台用 genshin $BG_RESOLVED_NAME" " ✓ $BG_RESOLVED_NAME is running in daemon ([B], pid ${_dpid:-?}) — attach with genshin $BG_RESOLVED_NAME")"
          exit 0;;
      esac
    fi
  fi
  BG_PID=$(grep -oE '[0-9]+' "$BG_RC/main.pid" 2>/dev/null | head -1)
  if [ -n "$BG_PID" ] && ps -p "$BG_PID" >/dev/null 2>&1; then
    echo "$(_l " $BG_RESOLVED_NAME 已在运行（[F] 前台或 [B] 后台）—— bg 只用于拉起离线 [O] 的 agent" " $BG_RESOLVED_NAME is already running — bg is only for offline agents")"
    exit 0
  fi
  mkdir -p "$BG_RC" 2>/dev/null
  echo "{\"ts\":\"$(date -u +%FT%TZ)\",\"reason\":\"bg-launch\"}" > "$BG_RC/detached"
  rm -rf "$BG_RC/main.lock" 2>/dev/null
  rm -f "$BG_RC/main.pid" 2>/dev/null
  echo "$(_l " 正在把 $BG_RESOLVED_NAME 直接拉起为后台 headless（[B]，standalone 守护循环）…" " Starting $BG_RESOLVED_NAME as standalone background headless ([B])…")"
  PAIMON_HEADLESS_DAEMON=1 perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' -- bash "$_snap" "$BG_RESOLVED_NAME" </dev/null >/dev/null 2>&1 &
  sleep 1.5
  BG_NEWPID=$(grep -oE '[0-9]+' "$BG_RC/main.pid" 2>/dev/null | head -1)
  if [ -n "$BG_NEWPID" ] && ps -p "$BG_NEWPID" >/dev/null 2>&1; then
    echo "$(_l " ✓ $BG_RESOLVED_NAME 已后台运行（[B]，pid $BG_NEWPID）— genshin 列表可见，attach 进前台用 genshin $BG_RESOLVED_NAME" " ✓ $BG_RESOLVED_NAME is running in background ([B], pid $BG_NEWPID) — attach with genshin $BG_RESOLVED_NAME")"
  else
    echo "$(_l " ⚠ 后台启动信号已发但未确认进程 — 查看 ~/.teyvat/LogData/$ID/console.log" " ⚠ Launch attempted but not confirmed — check console.log")"
  fi
  exit 0
fi

# -- org: 组织管理 ──
if [ "$MODE" = "org" ]; then
  PAIMON_ORG_JS="$PAIMON_CLI/organization.cjs"
  if [ -z "$NAME" ]; then
    # genshin -o 无参数 → 列出所有组织
    node "$PAIMON_ORG_JS" "$PLIST" || exit 1
  else
    # genshin -o <name|id> [leave] [agent] → 创建/查看/加入/退出
    node "$PAIMON_ORG_JS" "$PLIST" "$NAME" "$@" || exit 1
  fi
  exit 0
fi

# -- mobile --
if [ "$MODE" = "mobile" ]; then
  if [ -z "$NAME" ]; then echo "$(_l "用法: genshin m <名字|序号>  (genshin m g = 你自己的手机)" "Usage: genshin m <name|index>  (genshin m g = your own phone)")"; exit 1; fi
  # 数字→active 序号，名字→ID
  ID=$(node --input-type=commonjs -e '
    const fs=require("fs"),{execSync}=require("child_process");
    const list=JSON.parse(fs.readFileSync(process.argv[1],"utf8")).filter(p=>!p.archived);
    const now=Date.now();
    let ps="";try{ps=execSync("ps aux",{encoding:"utf8"})}catch{}
    for(const p of list){p._active=ps.split("\n").some(l=>l.includes("genshin:")&&l.includes("(main,")&&l.includes(p.id));p._ago=Math.round((now-new Date(p.lastEnded||p.lastSeen).getTime())/60000)}
    list.sort((a,b)=>(b._active?1:0)-(a._active?1:0)||a._ago-b._ago);
    const active=list.filter(p=>p._active);
    const arg=process.argv[2];
    let p;
    if(/^[0-9]+$/.test(arg)){p=active[parseInt(arg)-1];}
    else{p=list.find(x=>x.name===arg||x.id===arg);}
    if(p)console.log(p.id+"::"+p.name);
  ' "$PLIST" "$NAME")
  if [ -z "$ID" ]; then echo "$(_l "没找到 $NAME" "Not found: $NAME")"; exit 1; fi
  AGENT_NAME=$(echo "$ID" | cut -d: -f3-)
  ID=$(echo "$ID" | cut -d: -f1)
  node "$PAIMON_CLI/mobile.cjs" "$ID" "$AGENT_NAME"
  exit 0
fi

# -- sessions --
if [ "$MODE" = "sessions" ]; then
  if [ -z "$NAME" ]; then echo "$(_l "用法: genshin -S <名字|ID>" "Usage: genshin -S <name|ID>")"; exit 1; fi
  ID=$(node --input-type=commonjs -e '
    const list=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).filter(x=>!x.archived);
    const arg=process.argv[2];
    if(/^[0-9]+$/.test(arg)) {
      const n=Date.now();
      let ps=""; try{ps=require("child_process").execSync("ps aux",{encoding:"utf8",timeout:2000})}catch{}
      list.forEach(x=>{x._active=ps.split("\n").some(l=>l.includes("genshin:")&&l.includes("(main,")&&l.includes(x.id));x._ago=Math.round((n-new Date(x.lastEnded||x.lastSeen).getTime())/60000)});
      list.sort((a,b)=>(b._active?1:0)-(a._active?1:0)||a._ago-b._ago);
      // separate active/offline numbering
      let ai=0, oi=0;
      const matches=[];
      for(const x of list){
        x._aid=x._active?(++ai):0; x._oid=!x._active?(++oi):0;
        if(x._aid===parseInt(arg)||x._oid===parseInt(arg)) matches.push(x);
      }
      if(matches.length===0) process.exit(1);
      console.log(matches.map(x=>x.id+"::"+x.name+"::"+(x._active?"active":"offline")).join("||"));
    } else { const p=list.find(x=>x.name===arg||x.id===arg); if(p)console.log(p.id+"::"+p.name); }
  ' "$PLIST" "$NAME")
  if [ -z "$ID" ]; then echo "$(_l "没找到 $NAME" "Not found: $NAME")"; exit 1; fi
  IFS='||' read -ra MATCHES <<< "$ID"
  if [ ${#MATCHES[@]} -gt 1 ]; then
    echo "$(_l "序号 $NAME 有歧义:" "Index $NAME is ambiguous:")"
    for i in "${!MATCHES[@]}"; do
      m="${MATCHES[$i]}"
      MID="${m%%::*}"; m="${m#*::}"
      MNAME="${m%%::*}"; MSTATE="${m##*::}"
      echo "  [$((i+1))] $MNAME ($MSTATE)"
    done
    read -p "$(_l "选一个 [1-${#MATCHES[@]}]: " "Pick one [1-${#MATCHES[@]}]: ")" C
    if [ -n "$C" ] && [ "$C" -ge 1 ] 2>/dev/null && [ "$C" -le ${#MATCHES[@]} ]; then
      m="${MATCHES[$((C-1))]}"; ID="${m%%::*}"; ACTUAL_NAME="${m#*::}"; ACTUAL_NAME="${ACTUAL_NAME%%::*}"
    else echo "$(_l "取消" "Cancelled")"; exit 1; fi
  else
    m="${MATCHES[0]}"; ID="${m%%::*}"; ACTUAL_NAME="${m#*::}"; ACTUAL_NAME="${ACTUAL_NAME%%::*}"
  fi
  SESS_DIR="$PAIMON_HOME/SessionData/$ID"
  if [ ! -d "$SESS_DIR" ]; then echo "$(_l "$ACTUAL_NAME (#$ID) 没有 session 数据。" "$ACTUAL_NAME (#$ID) has no session data.")"; exit 1; fi
  echo "$(_l "$ACTUAL_NAME (#$ID) 的 session 历史：" "Session history of $ACTUAL_NAME (#$ID):")"
  echo ""
  for f in "$SESS_DIR"/*.jsonl; do
    [ -f "$f" ] || continue
    bn=$(basename "$f" .jsonl)
    ts=$(echo "$bn" | cut -d_ -f1 | sed 's/T/ /')
    size=$(wc -c < "$f" | tr -d ' ')
    echo "  $ts  ($(node -e "console.log((Math.round($size/1024))+'K')"))"
  done | sort -r
  echo ""
  echo "$(_l "总: $(ls "$SESS_DIR"/*.jsonl 2>/dev/null | wc -l | tr -d ' ') 个 session" "Total: $(ls "$SESS_DIR"/*.jsonl 2>/dev/null | wc -l | tr -d ' ') sessions")"
  exit 0
fi

# 2026-09-07（dev-01 报告 "genshin k 1b 找不到 B 组 agent"）：kill/tmux/mc/hc 的编号解析统一收敛。
# 修复两处不一致：①只认纯数字 ^[0-9]+$，不支持分组 1f/1b/1a（1b 被当名字 ps 查找必然失败）
# ②活跃判定用 ps aux 且排序漏 F前B后，与 list.cjs/ENTRY（main.pid + F前B后）不同源 → B 组序号错位。
# 本函数与 ENTRY 同口径：main.pid 90s 活跃窗口 + _b(active&&detached) + 排序(F前B后+ago) + 分组路由。
_resolve_active_arg() {
  # 2026-09-13（用户实测 genshin 1b 进错 agent）：group-map 只在 list.cjs 的 `filter==='list'` 分支写，
  # 而 launcher 所有调用传的是 help/archived → 正常使用中 group-map 从不刷新，编号解析读到陈旧映射
  # （现场：group-map 里 4 个 active 全记成 b 组，dev-01 占 b1 → 1b 命中 dev-01）。
  # 修：解析前先用同一真相源刷新一次 group-map，保证与当前列表一致。
  node "$PAIMON_LIST_JS" "$PLIST" "$MEMORY_DIR" "$PAIMON_LANG" list >/dev/null 2>&1
  # 2026-09-12（ISSUE 186 单一真相源）：优先读 list.cjs 写的 genshin-group-map.json
  # fallback 到旧逻辑（group-map 不存在时，如首次使用）
  node --input-type=commonjs -e "
    const fs=require('fs');
    const arg=process.argv[1];
    const PH='$PAIMON_HOME';
    const gmFile=PH+'/RuntimeCache/genshin-group-map.json';
    // 优先读 list.cjs 落盘的分组映射（单一真相源——与列表显示完全一致）
    let gm=null;
    try{gm=JSON.parse(fs.readFileSync(gmFile,'utf8'));}catch{}
    if(gm){
      const entries=Object.entries(gm);
      let m=arg.match(/^(\d+)([fboa])$/),sw=false;
      if(!m){m=arg.match(/^([fboa])(\d+)$/);sw=!!m;}
      let hit=null;
      if(m){
        const n=parseInt(sw?m[2]:m[1],10),g=sw?m[1]:m[2];
        const match=entries.find(([id,v])=>v.g===g&&v.n===n);
        if(match)hit=match[1].name;
      }else if(/^\d+$/.test(arg)){
        const n=parseInt(arg,10);
        const hits=entries.filter(([id,v])=>v.n===n&&(v.g==='f'||v.g==='b'));
        if(hits.length===1)hit=hits[0][1].name;
        else if(hits.length>1)console.log('__AMBIG__'+hits.map(([id,v])=>v.n+v.g+'='+v.name).join('|'));
      }else{
        const byName=entries.find(([id,v])=>v.name===arg);
        if(byName)hit=byName[1].name;
      }
      if(hit)console.log(hit);
    }else{
      // fallback：旧逻辑（group-map 不存在）
      const list=JSON.parse(fs.readFileSync('$PLIST','utf8')).filter(p=>!p.archived);
      const now=Date.now();
      for(const p of list){let a=false;try{const pf=PH+'/MemoryData/'+p.id+'/main.pid';const st=fs.statSync(pf);if(now-st.mtimeMs<=90000){const pid=parseInt(fs.readFileSync(pf,'utf8').trim(),10);if(pid){process.kill(pid,0);a=true;}}}catch{}p._active=a;p._b=a&&(fs.existsSync(PH+'/RuntimeCache/'+p.id+'/detached')||fs.existsSync(PH+'/MemoryData/'+p.id+'/paused')||fs.existsSync(PH+'/RuntimeCache/'+p.id+'/paused')||fs.existsSync(PH+'/RuntimeCache/'+p.id+'/main-hibernate'));p._fb=a&&fs.existsSync(PH+'/RuntimeCache/'+p.id+'/detached')?1:0;p._ago=Math.round((now-new Date(p.lastEnded||p.lastSeen).getTime())/60000);}
      list.sort((a,b)=>(b._active?1:0)-(a._active?1:0)||((a._fb||0)-(b._fb||0))||a._ago-b._ago);
      const F=list.filter(p=>p._active&&!p._b),B=list.filter(p=>p._active&&p._b);
      let m=arg.match(/^(\d+)([fba])$/),sw=false;if(!m){m=arg.match(/^([fba])(\d+)$/);sw=!!m;}
      let hit=null;
      if(m){const n=parseInt(sw?m[2]:m[1],10)-1,g=sw?m[1]:m[2];const pool={f:F,b:B,a:[...F,...B]}[g];hit=pool?.[n];}
      else if(/^\d+$/.test(arg)){const n=parseInt(arg,10)-1;const hits=[];if(F[n])hits.push(['f',F[n]]);if(B[n])hits.push(['b',B[n]]);if(hits.length===1)hit=hits[0][1];else if(hits.length>1)console.log('__AMBIG__'+hits.map(([g,p])=>(n+1)+g+'='+p.name).join('|'));}
      if(hit)console.log(hit.name);
    }
  " "$NAME"
}

# -- kill --
if [ "$MODE" = "kill" ]; then
  if [ -z "$NAME" ]; then echo "$(_l "用法: genshin -k <名字|ID|序号>" "Usage: genshin -k <name|ID|index>")"; exit 1; fi
  # 数字/分组编号 => 运行中 agent（_resolve_active_arg：1f/1b/1a 分组 + 纯数字 F/B 跨组歧义提示）
  if [[ "$NAME" =~ ^[0-9]+$ || "$NAME" =~ ^[0-9]+[fbao]$ || "$NAME" =~ ^[fbao][0-9]+$ ]]; then
    TARGET=$(_resolve_active_arg "$NAME")
    if [[ "$TARGET" == __AMBIG__* ]]; then
      echo "$(_l "序号有歧义（F 组/B 组同号），请用分组编号指定：" "Index ambiguous (front/background), use group-index:")"
      IFS='|' read -r -a cands <<< "${TARGET#__AMBIG__}"
      for c in "${cands[@]}"; do g="${c%%=*}"; nm="${c#*=}"; echo "  genshin $g   → $nm"; done
      exit 1
    fi
    if [ -z "$TARGET" ]; then echo "$(_l "没有第 $NAME 个运行中的 agent" "No running agent #$NAME")"; exit 1; fi
    NAME="$TARGET"
  fi
  AGENT_ID=$(node --input-type=commonjs -e "const fs=require('fs'); const list=JSON.parse(fs.readFileSync(process.argv[1],'utf8')); const n=process.argv[2]; const p=list.find(x=>x.name===n||x.id===n); if(p)console.log(p.id)" "$PLIST" "$NAME" 2>/dev/null)
  # 2026-12-18 PROPOSAL 044 Stage A：若该 agent 在中心 daemon 中运行，走 daemon session_stop（绝不盲杀父 daemon 进程！）
  if [ -n "$AGENT_ID" ] && [ -S "$PAIMON_HOME/RuntimeCache/daemon.sock" ]; then
    _kdq=$(node "$PAIMON_CLI/daemon-query.cjs" "$AGENT_ID" 2>/dev/null)
    if [ "$_kdq" = "alive" ]; then
      if _confirm "杀掉 $NAME（daemon session）?" "Kill $NAME (daemon session)?"; then
        node --input-type=commonjs -e "
          const net=require('node:net');
          const c=net.createConnection(process.argv[1]);
          const t=setTimeout(()=>{try{c.destroy()}catch(e){};process.exit(1)},3000);
          c.on('connect',()=>c.write(JSON.stringify({id:'k1',type:'session_stop',sid:process.argv[2]})+'\n'));
          c.on('data',(d)=>{if(String(d).includes('\"k1\"')){clearTimeout(t);c.end();process.exit(0);}});
          c.on('error',()=>{clearTimeout(t);process.exit(1);});
        " "$PAIMON_HOME/RuntimeCache/daemon.sock" "$AGENT_ID" 2>/dev/null
        rm -f "$PAIMON_HOME/RuntimeCache/$AGENT_ID/wake-restart" "$PAIMON_HOME/RuntimeCache/$AGENT_ID/restart-session.json" "$PAIMON_HOME/RuntimeCache/$AGENT_ID/detached" "$PAIMON_HOME/MemoryData/$AGENT_ID/main.pid" 2>/dev/null
        echo "$(_l "已停止 daemon session: $NAME" "Stopped daemon session: $NAME")"
      else
        echo "$(_l "取消" "Cancelled")"
      fi
      exit 0
    fi
  fi
  # 非 daemon 旧路径：精确固定串匹配 cmdline "genshin:<name>(main," 或 "(main,<id>,"（避免正则元字符如 . 误匹配）
  PID=$(ps -eo pid=,command= | grep -F -e "genshin:${NAME}(main," -e "(main,${NAME}," | grep -v grep | awk '{print $1}' | head -1)
  if [ -z "$PID" ]; then
    _KNOWN=$(node --input-type=commonjs -e "
      const fs=require('fs');
      try{
        const gm=JSON.parse(fs.readFileSync(process.argv[1]+'/RuntimeCache/genshin-group-map.json','utf8'));
        const hit=Object.values(gm).find(v=>v.name===process.argv[2]);
        if(hit)console.log(hit.g==='o'?'offline':hit.g);
      }catch{}
    " "$PAIMON_HOME" "$NAME" 2>/dev/null)
    if [ "$_KNOWN" = "offline" ]; then
      echo "$(_l "$NAME 已经是离线状态（没有运行中的进程），无需 kill" "$NAME is already offline (no running process) — nothing to kill")"
      exit 0
    fi
    echo "$(_l "没找到运行中的 $NAME" "No running agent found: $NAME")"; exit 1
  fi
  if _confirm "杀掉 $NAME?" "Kill $NAME?"; then
    PARENT_PID=$(ps -o ppid= -p "$PID" 2>/dev/null | tr -d ' ')
    PSTAT=$(ps -o stat= -p "$PID" 2>/dev/null | tr -d ' ')
    case "$PSTAT" in
      *Z*)
        kill -9 "$PID" 2>/dev/null;;
      *T*)
        kill -TERM "$PID" 2>/dev/null; sleep 0.4; kill -KILL "$PID" 2>/dev/null;;
      *)
        kill "$PID" 2>/dev/null;;
    esac
    # 父进程安全校验：仅当 PARENT_PID > 1 且确认为 launcher.sh / genshin-launcher.snapshot.sh 时才清理（绝不杀 daemon.cjs / shell / systemd）
    if [ -n "$PARENT_PID" ] && [ "$PARENT_PID" -gt 1 ] 2>/dev/null; then
      PCMD=$(ps -o command= -p "$PARENT_PID" 2>/dev/null)
      case "$PCMD" in
        *launcher.sh*|*genshin-launcher.snapshot.sh*)
          PPSTAT=$(ps -o stat= -p "$PARENT_PID" 2>/dev/null | tr -d ' ')
          case "$PPSTAT" in
            *Z*) kill -9 "$PARENT_PID" 2>/dev/null;;
            *T*) kill -TERM "$PARENT_PID" 2>/dev/null; sleep 0.4; kill -KILL "$PARENT_PID" 2>/dev/null;;
            *)   kill "$PARENT_PID" 2>/dev/null;;
          esac;;
      esac
    fi
    if [ -n "$AGENT_ID" ]; then
      rm -f "$PAIMON_HOME/RuntimeCache/$AGENT_ID/wake-restart" 2>/dev/null
      rm -f "$PAIMON_HOME/RuntimeCache/$AGENT_ID/restart-session.json" 2>/dev/null
      rm -f "$PAIMON_HOME/MemoryData/$AGENT_ID/main.pid" 2>/dev/null
      rm -f "$PAIMON_HOME/RuntimeCache/$AGENT_ID/main.pid" 2>/dev/null
      rm -rf "$PAIMON_HOME/RuntimeCache/$AGENT_ID/main.lock" 2>/dev/null
      rm -f "$PAIMON_HOME/RuntimeCache/$AGENT_ID/detached" 2>/dev/null
    fi
    echo "$(_l "已杀掉 $NAME" "Killed $NAME")"
  else
    echo "$(_l "取消" "Cancelled")"
  fi
  exit 0
fi

# -- tmux --
if [ "$MODE" = "tmux" ]; then
  if [ -z "$NAME" ]; then echo "$(_l "用法: genshin -t <名字|ID|序号>" "Usage: genshin -t <name|ID|index>")"; exit 1; fi
  # 数字/分组编号 => 运行中 agent（_resolve_active_arg：1f/1b/1a 分组 + 纯数字 F/B 跨组歧义提示）
  if [[ "$NAME" =~ ^[0-9]+$ || "$NAME" =~ ^[0-9]+[fbao]$ || "$NAME" =~ ^[fbao][0-9]+$ ]]; then
    TARGET=$(_resolve_active_arg "$NAME")
    if [[ "$TARGET" == __AMBIG__* ]]; then
      echo "$(_l "序号有歧义（F 组/B 组同号），请用分组编号指定：" "Index ambiguous (front/background), use group-index:")"
      IFS='|' read -r -a cands <<< "${TARGET#__AMBIG__}"
      for c in "${cands[@]}"; do g="${c%%=*}"; nm="${c#*=}"; echo "  genshin $g   → $nm"; done
      exit 1
    fi
    if [ -z "$TARGET" ]; then echo "$(_l "没有第 $NAME 个运行中的 agent" "No running agent #$NAME")"; exit 1; fi
    NAME="$TARGET"
  fi
  PS_LINE=$(ps aux | grep "genshin:.*${NAME}" | grep -v grep | head -1)
  if [ -z "$PS_LINE" ]; then
    # 没在跑 → tmux 新会话启动
    AGENT_ID=$(echo "$NAME" | node --input-type=commonjs -e "const fs=require('fs'); const list=JSON.parse(fs.readFileSync('$PLIST','utf8')); const n=process.argv[1]; const p=list.find(x=>x.name===n||x.id===n); if(p)console.log(p.id)" "$NAME" 2>/dev/null)
    if [ -z "$AGENT_ID" ]; then echo "$(_l "agent \"$NAME\" 不存在，先创建: genshin $NAME" "Agent \"$NAME\" does not exist; create it: genshin $NAME")"; exit 1; fi
    SESSION_NAME="genshin-${AGENT_ID}"
    if command -v tmux &>/dev/null; then
      # 2026-09-13：原写 "$0 -r $NAME"——launcher 没有 -r 选项，落到 unknown option 立即退出，tmux 会话秒退（用户看到"已启动"但 attach 时已不存在）
      tmux new-session -d -s "$SESSION_NAME" "$0 $NAME" 2>/dev/null && echo "$(_l "已启动 tmux 会话: $SESSION_NAME (agent: $NAME)" "Started tmux session: $SESSION_NAME (agent: $NAME)")" && echo "$(_l "连接: tmux attach -t $SESSION_NAME" "Attach: tmux attach -t $SESSION_NAME")" || echo "$(_l "tmux 启动失败" "Failed to start tmux")";
    else
      echo "$(_l "tmux 未安装。直接启动: genshin $NAME" "tmux not installed. Start directly: genshin $NAME")"
    fi
    exit 0
  fi
  TTY=$(echo "$PS_LINE" | awk '{print $7}')
  PID=$(echo "$PS_LINE" | awk '{print $2}')
  if [ "$TTY" = "??" ]; then
    echo "$(_l "$NAME 在后台运行（无终端），无法观看。PID: $PID" "$NAME is running in background (no tty), cannot watch. PID: $PID")"
  elif [ "$TTY" = "$(ps -o tty= -p $$ | tr -d ' ')" ]; then
    echo "$(_l "$NAME 就在当前终端运行中。" "$NAME is running in this terminal.")"
  else
    echo "$(_l "$NAME 在终端 $TTY 运行。PID: $PID" "$NAME is running in terminal $TTY. PID: $PID")"
  fi

  exit 0
fi

if [ -z "$NAME" ] && [ -z "$MODE" ]; then
  printf '\033[H\033[J'
  node "$PAIMON_LIST_JS" "$PLIST" "$MEMORY_DIR" "$PAIMON_LANG" list
  # 2026-09-11：更新提示（读后台检测缓存，不阻塞）
  _UC="$HOME/.teyvat/RuntimeCache/update-check.json"
  if [ -f "$_UC" ]; then
    _UV=$(node -e "try{const u=JSON.parse(require('fs').readFileSync('$_UC','utf8'));if(u.available&&u.current&&u.available!==u.current){const a=u.available.replace(/^v/,'').split(/[.-]/),c=u.current.replace(/^v/,'').split(/[.-]/);let newer=false;for(let i=0;i<Math.max(a.length,c.length);i++){const av=parseInt(a[i]||'0'),cv=parseInt(c[i]||'0');if(av>cv){newer=true;break}if(av<cv)break}if(newer)console.log(u.available+'|'+u.current)}}catch{}" 2>/dev/null)
    if [ -n "$_UV" ]; then
      _NEW="${_UV%%|*}"; _CUR="${_UV##*|}"
      echo ""
      echo -e "  \033[33m*\033[0m 新版本可用: \033[1m$_NEW\033[0m (当前 $_CUR)  运行 \033[1mgenshin update\033[0m 更新"
    fi
  fi
  # 2026-09-13（用户：这行是垃圾）——备份状态行**先禁用**；代码原文全部保留（恢复时删掉下面这行 `if false; then` 及其尾部 `fi` 即可）。
  if false; then
  # 2026-09-12：云备份状态行（用户定稿：genshin 裸命令看板常驻状态行；文案逐字照打）
  # 未配置态实时判 services.json（不读状态文件——否则新机永远不显示提示）；已配置读 backup-status.json
  _BS=$(node -e '
    const fs=require("fs"),os=require("os"),path=require("path");
    const P=process.env.PAIMON_HOME||path.join(os.homedir(),".teyvat");
    const zh=(process.env.PAIMON_LANG||"").indexOf("zh")>=0;
    const T=(a,b)=>zh?a:b;
    let conf=null;
    for(const f of [path.join(P,"UserAccount/services.json"), path.join(P,"config/services.json")]){
      try{ const j=JSON.parse(fs.readFileSync(f,"utf8")); if(j.backup&&j.backup.bucket){conf=j.backup;break;} }catch(e){}
    }
    if(!conf){ console.log(T("backup not configured!! · 运行 genshin b 配置","backup not configured!! · run genshin b to set up")); process.exit(0); }
    let st=null; try{ st=JSON.parse(fs.readFileSync(path.join(P,"RuntimeCache/backup-status.json"),"utf8")); }catch(e){}
    if(!st||!st.state){ console.log(T("已配置，尚无快照 · 运行 genshin b now","configured, no snapshot yet · run genshin b now")); process.exit(0); }
    if(st.state==="running"){ const t=String(st.started||"").replace("T"," ").slice(11,19); console.log(T("备份中… 开始于 "+t,"backing up… started "+t)); process.exit(0); }
    if(st.state==="failed"){ console.log(T("备份失败："+(st.error||"未知")+" · 运行 genshin b status","backup failed: "+(st.error||"unknown")+" · run genshin b status")); process.exit(0); }
    if(st.state==="ok"){ const t=String(st.last||"").replace("T"," ").slice(0,16); console.log(T("已备份 · "+(st.snapshots||0)+" 个快照 · 最近 "+t, "backed up · "+(st.snapshots||0)+" snapshots · last "+t)); process.exit(0); }
    console.log(T("已配置，尚无快照 · 运行 genshin b now","configured, no snapshot yet · run genshin b now"));
  ' 2>/dev/null)
  if [ -n "$_BS" ]; then echo ""; echo -e "  \033[33m*\033[0m $_BS"; fi
  fi  # ← if false 结束（备份状态行已禁用，2026-09-13）
  exit 0
fi

if [ -z "$NAME" ]; then
  # 无 agent 的 note 模式 → 列出所有非 archive agent 的 notes
  if [ "$MODE" = "note" ]; then
    exec node "$PAIMON_CLI/note.cjs"
  fi
  echo "Usage: genshin [-mc] <name>"
  exit 1
fi

# mc/tmux: 数字→运行中 agent（在 ENTRY 解析前）
if [ "$MODE" = "mc" ] || [ "$MODE" = "tmux" ] || [ "$MODE" = "hc" ]; then
  # 数字/分组编号 => 运行中 agent（_resolve_active_arg：1f/1b/1a 分组 + 纯数字 F/B 跨组歧义提示）
  if [[ "$NAME" =~ ^[0-9]+$ || "$NAME" =~ ^[0-9]+[fbao]$ || "$NAME" =~ ^[fbao][0-9]+$ ]]; then
    TARGET=$(_resolve_active_arg "$NAME")
    if [[ "$TARGET" == __AMBIG__* ]]; then
      echo "$(_l "序号有歧义（F 组/B 组同号），请用分组编号指定：" "Index ambiguous (front/background), use group-index:")"
      IFS='|' read -r -a cands <<< "${TARGET#__AMBIG__}"
      for c in "${cands[@]}"; do g="${c%%=*}"; nm="${c#*=}"; echo "  genshin $g   → $nm"; done
      exit 1
    fi
    if [ -z "$TARGET" ]; then echo "$(_l "没有第 $NAME 个运行中的 agent" "No running agent #$NAME")"; exit 1; fi
    NAME="$TARGET"
  fi
fi

# Resolve by index or name
mkdir -p "$PAIMON_HOME/RuntimeCache"
# 2026-09-13：进入 agent 的编号解析前也先刷新 group-map（同 _resolve_active_arg——避免读到陈旧映射：
# 用户实测 `genshin 1b` 进了 F 组第 1 个（dev-01）而不是 B 组第 1 个，因 group-map 陈旧且全被记为 b 组）。
if [[ "$NAME" =~ ^[0-9]+$ || "$NAME" =~ ^[0-9]+[ofba]$ || "$NAME" =~ ^[ofba][0-9]+$ ]]; then
  node "$PAIMON_LIST_JS" "$PLIST" "$MEMORY_DIR" "$PAIMON_LANG" list >/dev/null 2>&1
fi
ORDER_FILE="$PAIMON_HOME/RuntimeCache/genshin-order.json"
LAST_ORDER_FILE="$PAIMON_HOME/RuntimeCache/genshin-order-last.json"
ENTRY=$(node --input-type=commonjs -e "
  const fs = require('fs');
  const list = JSON.parse(fs.readFileSync('$PLIST','utf8')).filter(p=>!p.archived);
  const PAIMON_HOME = '$PAIMON_HOME';
  const arg = '$NAME';
  const gmFile = PAIMON_HOME + '/RuntimeCache/genshin-group-map.json';
  let gm = null;
  try { gm = JSON.parse(fs.readFileSync(gmFile, 'utf8')); } catch {}
  let e;
  if (gm) {
    // 2026-09-12（ISSUE 186）：单一真相源——从 list.cjs 写的 group-map 读分组序号
    const entries = Object.entries(gm);
    let grpMatch = arg.match(/^(\d+)([ofba])$/), sw = false;
    if (!grpMatch) { grpMatch = arg.match(/^([ofba])(\d+)$/); sw = !!grpMatch; }
    if (grpMatch) {
      const n = parseInt(sw ? grpMatch[2] : grpMatch[1], 10), g = sw ? grpMatch[1] : grpMatch[2];
      const match = entries.find(([id, v]) => v.g === g && v.n === n);
      if (match) e = list.find(p => p.id === match[0]);
    } else if (/^\d+$/.test(arg)) {
      const n = parseInt(arg, 10);
      const hits = entries.filter(([id, v]) => v.n === n && (v.g === 'f' || v.g === 'b' || v.g === 'o'));
      if (hits.length === 1) e = list.find(p => p.id === hits[0][0]);
      else if (hits.length > 1) console.log('__AMBIG__' + hits.map(([id, v]) => v.n + v.g + '=' + v.name).join('|'));
    } else {
      e = list.find(p => p.name === arg || p.id === arg); // 2026-09-13：8 位 id 之前只按 name 找 → 找不到就当新名字创建同名 agent
    }
  } else {
    // fallback：group-map 不存在时用旧逻辑
    const now = Date.now();
    for (const p of list) {
      let active = false;
      try { const pf = PAIMON_HOME + '/MemoryData/' + p.id + '/main.pid'; const st = fs.statSync(pf); if (now - st.mtimeMs <= 90000) { const pid = parseInt(fs.readFileSync(pf, 'utf8').trim(), 10); if (pid) { process.kill(pid, 0); active = true; } } } catch {}
      p._active = active;
      p._b = active && (fs.existsSync(PAIMON_HOME + '/RuntimeCache/' + p.id + '/detached') || fs.existsSync(PAIMON_HOME + '/MemoryData/' + p.id + '/paused') || fs.existsSync(PAIMON_HOME + '/RuntimeCache/' + p.id + '/paused') || fs.existsSync(PAIMON_HOME + '/RuntimeCache/' + p.id + '/main-hibernate'));
      p._fb = active && fs.existsSync(PAIMON_HOME + '/RuntimeCache/' + p.id + '/detached') ? 1 : 0;
      p._ago = Math.round((now - new Date(p.lastEnded || p.lastSeen).getTime()) / 60000);
    }
    list.sort((a, b) => (b._active ? 1 : 0) - (a._active ? 1 : 0) || ((a._fb || 0) - (b._fb || 0)) || a._ago - b._ago);
    let grpMatch = arg.match(/^(\d+)([ofba])$/), sw = false;
    if (!grpMatch) { grpMatch = arg.match(/^([ofba])(\d+)$/); sw = !!grpMatch; }
    if (grpMatch) {
      const n = parseInt(sw ? grpMatch[2] : grpMatch[1], 10) - 1, g = sw ? grpMatch[1] : grpMatch[2];
      const grps = { o: list.filter(p => !p._active), f: list.filter(p => p._active && !p._b), b: list.filter(p => p._active && p._b), a: list.filter(p => p._active) };
      e = grps[g]?.[n];
    } else if (/^\d+$/.test(arg)) {
      const n = parseInt(arg, 10) - 1;
      const fArr = list.filter(p => p._active && !p._b), bArr = list.filter(p => p._active && p._b), oArr = list.filter(p => !p._active);
      const hits = [];
      if (fArr[n]) hits.push(['f', fArr[n]]); if (bArr[n]) hits.push(['b', bArr[n]]); if (oArr[n]) hits.push(['o', oArr[n]]);
      if (hits.length === 1) e = hits[0][1];
      else if (hits.length > 1) console.log('__AMBIG__' + hits.map(([g, p]) => (n + 1) + g + '=' + p.name).join('|'));
    } else {
      e = list.find(p => p.name === arg);
    }
  }
  const order = list.map(p => p.id);
  fs.writeFileSync('$ORDER_FILE', JSON.stringify(order));
  if (e) console.log(JSON.stringify(e));
")

# 2026-08-20 歧义处理（用户定稿：不做交互菜单——弹菜单是垃圾）：输出候选 + 提示用分组编号重新输入（如 genshin 1f / 1o），退出
if [[ "$ENTRY" == __AMBIG__* ]]; then
  echo "$(_l "序号有歧义（多组同号），请用分组编号指定：" "Index ambiguous (multiple groups), use group-index:")"
  IFS='|' read -r -a cands <<< "${ENTRY#__AMBIG__}"
  for c in "${cands[@]}"; do
    g="${c%%=*}"; nm="${c#*=}"
    echo "  genshin $g   → $nm"
  done
  exit 1
fi

# check order change (number mode) — 暂时关闭，数字直接用上次保存的顺序
if false; then
  CURR_IDS=$(node --input-type=commonjs -e "console.log(JSON.parse(require('fs').readFileSync('$ORDER_FILE','utf8')).join(':'))")
  LAST_IDS=$(node --input-type=commonjs -e "console.log(JSON.parse(require('fs').readFileSync('$LAST_ORDER_FILE','utf8')).join(':'))")
  if [ "$CURR_IDS" != "$LAST_IDS" ]; then
    echo "顺序有变化，重新看了再选。当前列表："
    echo ""
    node "$PAIMON_LIST_JS" "$PLIST" "$MEMORY_DIR" "$PAIMON_LANG" active
    exit 1
  fi
fi
# save current as last
if [ -f "$ORDER_FILE" ]; then cp "$ORDER_FILE" "$LAST_ORDER_FILE"; fi

if [ -z "$ENTRY" ]; then
  # 检查重名（含已归档）
  EXISTING_NAME=$(node --input-type=commonjs -e '
    const list=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
    const p=list.find(x=>x.name===process.argv[2]);
    if(p)console.log(p.name+" (#"+p.id+")"+(p.archived?(process.env.PAIMON_LANG==="zh"?" 已归档":" (archived)"):""));
  ' "$PLIST" "$NAME")
  if [ -n "$EXISTING_NAME" ]; then
    echo "$(_l "$EXISTING_NAME 已存在。" "$EXISTING_NAME already exists.")"
    if echo "$EXISTING_NAME" | grep -qE "已归档|archived"; then
      echo "$(_l "用 genshin -ua|--unarchive 恢复。" "Restore with genshin -ua|--unarchive.")"
    fi
    exit 1
  fi
  if [[ "$NAME" =~ ^[0-9]+$ ]]; then
    echo "$(_l "序号 $NAME 尚不存在。运行 genshin 查看agents列表。" "Index $NAME does not exist. Run genshin to see the agent list.")"
    exit 1
  fi
  if [ -n "$MODE" ]; then
    echo "\"$NAME\" not found."
    exit 1
  fi
  # 命名规则已在上面统一校验（字母开头 + 含数字 + ASCII only）
  # 2026-08-14 提速：用 bash 目录检查替代 COUNT 的 node 子进程（MemoryData 下有非 plist 条目 = 已有 agent）
  if [ -n "$(ls -A "$MEMORY_DIR" 2>/dev/null | grep -v '^plist.json$' | head -1)" ]; then
    if [ "$PAIMON_LANG" = "zh" ]; then
    read -p "创建 \"$NAME\"? [Y/n] " CONFIRM
  else
    read -p "Create \"$NAME\"? [Y/n] " CONFIRM
  fi
    case "$CONFIRM" in y|Y) ;; *) exit 0;; esac
  fi
  ID=$(node --input-type=commonjs -e "console.log(require('crypto').randomBytes(4).toString('hex'))")
  mkdir -p "$PAIMON_HOME/SessionData/$ID" "$MEMORY_DIR/$ID" "$PAIMON_HOME/AgentWorkDir/Individual/$ID"
  node --input-type=commonjs -e '
    const fs = require("fs");
    const plist = process.argv[1], id = process.argv[2], name = process.argv[3];
    const list = JSON.parse(fs.readFileSync(plist, "utf8"));
    const nowIso = new Date().toISOString();
    list.push({id, name, kind:"coding-agent", deployment:"local", created:nowIso, lastSeen:nowIso, note:"", model:""});
    const tmp = plist + ".tmp." + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2));
    fs.renameSync(tmp, plist);
    const idDir = require("os").homedir() + "/.teyvat/IdentityData/" + id;
    fs.mkdirSync(idDir, {recursive:true});
    const idTmp = idDir + "/identity.json.tmp." + process.pid;
    fs.writeFileSync(idTmp, JSON.stringify({id, name, kind:"coding-agent", created:nowIso, lastSeen:nowIso, archived:false, note:"", model:""}, null, 2));
    fs.renameSync(idTmp, idDir + "/identity.json");
  ' "$PLIST" "$ID" "$NAME"
else
  ID=$(echo "$ENTRY" | node --input-type=commonjs -e "process.stdin.on('data',d=>{console.log(JSON.parse(d).id)})")
  NAME=$(echo "$ENTRY" | node --input-type=commonjs -e "process.stdin.on('data',d=>{console.log(JSON.parse(d).name)})")
fi

DATA_DIR="$MEMORY_DIR/$ID"
RUNTIME_DIR="$PAIMON_HOME/RuntimeCache/$ID"
mkdir -p "$DATA_DIR" "$RUNTIME_DIR" "$PAIMON_HOME/AgentWorkDir/Individual/$ID"  # AgentWorkDir 启动自动创建（2026-08-20）

# 确认（按模式区分提示）——2026-08-20 用户定稿：恢复无条件 Y/n 确认（删除 attached-back 跳过逻辑：
# 残留会误跳过确认导致"直接进入无提示"，用户实测痛批。attach 场景的确认由用户手动 Y 即可。）
if [ -t 0 ]; then
  case "$MODE" in
    mc) _confirm "查看 $NAME 的元意识？" "Watch MC $NAME?" || { echo "取消"; exit 0; } ;;
    hc) _confirm "查看 $NAME 的海马体？" "Watch HC $NAME?" || { echo "取消"; exit 0; } ;;
    tmux) _confirm "观看 $NAME?" "Watch $NAME?" || { echo "取消"; exit 0; } ;;
    *) _confirm "进入 $NAME?" "Enter $NAME?" || { echo "取消"; exit 0; } ;;
  esac
fi

# 确认后更新 lastSeen（参数走 process.argv + 原子写入，不拼接进 JS 字符串）
if [ -n "$ENTRY" ]; then
  node --input-type=commonjs -e '
    const fs = require("fs");
    const plist = process.argv[1], id = process.argv[2], ph = process.argv[3];
    const list = JSON.parse(fs.readFileSync(plist, "utf8"));
    const p = list.find(x => x.id === id);
    if (p && !p.archived) {
      p.lastSeen = new Date().toISOString();
      try {
        const idPath = ph + "/IdentityData/" + id + "/identity.json";
        const idData = JSON.parse(fs.readFileSync(idPath, "utf8"));
        idData.lastSeen = p.lastSeen;
        const idTmp = idPath + ".tmp." + process.pid;
        fs.writeFileSync(idTmp, JSON.stringify(idData, null, 2));
        fs.renameSync(idTmp, idPath);
      } catch { /* identity.json 缺失不阻断启动 */ }
      const pTmp = plist + ".tmp." + process.pid;
      fs.writeFileSync(pTmp, JSON.stringify(list, null, 2));
      fs.renameSync(pTmp, plist);
    }
  ' "$PLIST" "$ID" "$PAIMON_HOME"
fi

# ── 扩展：显式指定，不自动发现 ──
PAIMON_EXT_BASE="$HOME/.local/lib/teyvat/extensions"
EXT_DIR="$PAIMON_EXT"
if [ "$VCHANNEL" = "dev-stable" ] && [ -d "$PAIMON_EXT_BASE-stable/teyvat" ]; then
  EXT_DIR="$PAIMON_EXT_BASE-stable/teyvat"
fi
EXT_FLAGS="-ne -e $EXT_DIR/index.ts"

case "$MODE" in
  mc)
    TMUX_NAME="mc-$ID"
    if ! tmux has-session -t "$TMUX_NAME" 2>/dev/null; then
      echo "$(_l "$NAME 的元意识进程没有在运行。先用 genshin $NAME 启动主 session。" "$NAME's metaconsciousness process is not running. Start the main session with genshin $NAME first.")"
      exit 0
    fi
    echo "$(_l "按 Ctrl+B 再按 D 退出" "Press Ctrl+B then D to detach")"
    exec tmux attach -t "$TMUX_NAME"
    ;;
  note)
    if [ -z "$NAME" ]; then exec node "$PAIMON_CLI/note.cjs"; fi
    NID=$(echo "$NAME" | node --input-type=commonjs -e "const fs=require('fs'); const list=JSON.parse(fs.readFileSync('$PLIST','utf8')); const n=process.argv[1]; const p=list.find(x=>x.name===n||x.id===n); if(p)console.log(p.id)" "$NAME" 2>/dev/null)
    if [ -z "$NID" ]; then echo "$(_l "未找到agent: $NAME" "Agent not found: $NAME")"; exit 1; fi
    shift
    exec node "$PAIMON_CLI/note.cjs" "$NID" "$@"
    ;;
  hc)
    TMUX_NAME="hc-$ID"
    if ! tmux has-session -t "$TMUX_NAME" 2>/dev/null; then
      echo "$(_l " $NAME 的海马体进程尚未运行。先用 genshin $NAME 启动主 session。" " $NAME's hippocampus process is not running yet. Start the main session with genshin $NAME first.")"
      exit 0
    fi
    echo "$(_l "按 Ctrl+B 再按 D 退出" "Press Ctrl+B then D to detach")"
    exec tmux attach -t "$TMUX_NAME"
    ;;
  *)
    LOCKDIR="$RUNTIME_DIR/main.lock"
    PIDFILE="$RUNTIME_DIR/main.pid"
    # [2026-12-18 修订] 用户定稿：不要「接管」（不杀旧实例）—— 要「所有窗口都可以」：
    #   daemon 有该 agent 的 live session → 任意窗口都能 attach 一个 TUI 客户端（daemon 支持多 conns 广播）。
    #   没有 live session 且无旧实例在跑 → daemon session_create（attach create:true）+ TUI 客户端。
    #   旧 launcher 实例在跑（非 daemon，不能多窗口）→ 不杀它，落到下面老路径（提示已在前台运行中）。
    #   特例：PAIMON_HEADLESS_DAEMON=1（/h 转后台的 headless 守护实例）→ 不走这里（保留 headless 路径）
    if [ "${STANDALONE:-0}" != "1" ] && [ "${PAIMON_HEADLESS_DAEMON:-}" != "1" ] && [ -S "$PAIMON_HOME/RuntimeCache/daemon.sock" ]; then
      _dq=$(node "$PAIMON_CLI/daemon-query.cjs" "$ID" 2>/dev/null)
      if [ "$_dq" = "alive" ]; then
        exec bash "$_snap" attach "$ID"
      fi
      _oldpid=$(cat "$PIDFILE" 2>/dev/null)
      if [ -z "$_oldpid" ] || ! kill -0 "$_oldpid" 2>/dev/null; then
        exec bash "$_snap" attach "$ID"
      fi
    fi
    # 原子锁：mkdir 在 Unix 上天然原子，避免 check-then-write 竞态
    if ! mkdir "$LOCKDIR" 2>/dev/null; then
      # 锁已存在，检查持有者是否还活着
      OLD_PID=$(cat "$PIDFILE" 2>/dev/null)
      PROC_ALIVE=0
      if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
        # 2026-09-07（ISSUE 133）：kill -0 只查进程存在性——Ctrl+C/Ctrl+Z 遗留的 stopped(T)/僵死(Z)
        # 进程也返回成功 → 误报"已在前台运行中"（用户实测：Linux 上 agent 被挂起后 genshin 1o 进不去）。
        # 查真实状态：T/Z 视为异常残留 → 终止后清锁重新启动（agent 状态在磁盘，新实例正常恢复）。
        PSTAT=$(ps -o stat= -p "$OLD_PID" 2>/dev/null | tr -d ' ')
        case "$PSTAT" in
          *Z*)
            echo "  $(date '+%H:%M:%S') 检测到僵死进程 (PID $OLD_PID, zombie)，清理后重新启动…"
            kill -9 "$OLD_PID" 2>/dev/null; PSTAT="" ;;
          *T*)
            echo "  $(date '+%H:%M:%S') 检测到挂起残留进程 (PID $OLD_PID, stopped——可能 Ctrl+C/Ctrl+Z 遗留)。"
            echo "  终止残留进程后重新启动（agent 运行状态在磁盘，不受影响）…"
            kill -TERM "$OLD_PID" 2>/dev/null; sleep 0.4; kill -KILL "$OLD_PID" 2>/dev/null; PSTAT="" ;;
        esac
        [ -n "$PSTAT" ] && PROC_ALIVE=1
      fi
      if [ "$PROC_ALIVE" = "1" ]; then
        # ── attach 分支（2026-08-20，PROPOSAL 034 阶段 4）：agent 在后台 headless 运行（/h 后）──
        # 用户重新 genshin xxx → 恢复到前台 TUI（清 detached 标记 + 杀 headless 进程 + 重新启动）：
        # 同一 SESSION_DIR，session/记忆/意图栈延续，TUI 渲染完整历史——"重新进入前台看到"。
        if [ -f "$RUNTIME_DIR/detached" ]; then
          # 2026-09-14：去掉 _l 字符串开头的字面量 \n——echo 不解释它，会原样打出“\n正在把…”（用户实测观感差）
          echo "$(_l "正在把 $NAME 恢复到前台 TUI（headless → 前台，将中断后台当前回合）…" "Restoring $NAME to foreground TUI (headless → TUI, current background turn will be interrupted)…")"
          rm -f "$RUNTIME_DIR/detached" 2>/dev/null
          # headless 守护是 setsid 新会话（进程组首进程）——杀整个进程组（launcher+node），
          # 否则只杀 launcher 会留孤儿 node 继续跑（2026-08-20）。
          # 2026-09-14（ISSUE 262）：组号必须取「node 的真实 pgid」而非 node pid——genshin bg 架构下
          # 进程组首是 daemon bash（setsid 会话首），node 的 pgid=daemon pid；用 node pid 当组号会打空。
          _opg=$(ps -o pgid= -p "$OLD_PID" 2>/dev/null | tr -d ' ')
          if [ -n "$_opg" ]; then kill -TERM -- "-$_opg" 2>/dev/null; fi
          kill -TERM "$OLD_PID" 2>/dev/null
          for _i in $(seq 1 20); do kill -0 "$OLD_PID" 2>/dev/null || break; sleep 0.05; done
          rm -rf "$LOCKDIR" 2>/dev/null
          rm -f "$PIDFILE" 2>/dev/null
          # 2026-08-20 用户需求：attach 回前台时给 agent 注入"用户已以前台模式进入"通知——
          # 写 attached-back 标记，TUI 进程启动（heart 第一回合）时检测并注入 display-shown 消息 + 清标记
          # 2026-09-14：macOS BSD date 不支持 %3N，会原样输出 “.3NZ”（标记 ts 出现 “2026-…T21:43:02.3NZ” 脏数据）——改为秒级
          echo "{\"ts\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"from\":\"attach\"}" > "$RUNTIME_DIR/attached-back" 2>/dev/null
          # 重新执行 launcher（锁已清）→ 正常 TUI 启动（session 延续）
          # 2026-08-20：必须用显式 agent 名——launcher.sh:189 的 shift 已把 agent 名从 $@ 移除，
          # 用 "$@" 会让 exec 的快照无 agent 名 → 启动失败（headless 守护没起来的根因）。
          # 2026-09-14（ISSUE 262）：改用**已解析的 $NAME**——原 ${ORIG[@]} 是原始参数（可能是序号 3b/1b），
          # re-exec 会**重新解析**，而此刻 agent 刚被杀、分组编号位移 → 同一命令落到**别的 agent**：
          # 实测 05:43 `genshin 3b`（attach dev-01）→ 第二实例解析 3b → lovely-paimon（弹第二个确认框，
          # 按 Y 会级联杀掉它的 headless）。exec 带 $NAME 则与当前状态无关，永远进同一个 agent。
          exec bash "$_snap" "$NAME"
        fi
        SESSION_ID=$(ps aux 2>/dev/null | grep "genshin:.*$ID" | head -1 | sed 's/.*(main,[^,]*,//' | sed 's/).*//')
        echo "$(_l "$NAME 已在前台运行中（PID $OLD_PID，session ${SESSION_ID:-?}）。如需重启: genshin kill $NAME 后重新启动。" "$NAME is already running in foreground (PID $OLD_PID, session ${SESSION_ID:-?}). To restart: genshin kill $NAME then start again.")"
        exit 1
      fi
      # 僵尸锁/异常残留已清：旧进程已死或已终止，拿走锁
      rm -rf "$LOCKDIR" 2>/dev/null
      mkdir "$LOCKDIR" 2>/dev/null || { echo "$(_l "ERROR: 无法获取锁" "ERROR: cannot acquire lock")"; exit 1; }
    fi
    echo $$ > "$PIDFILE"
    BLACKBOX="$EXT_DIR/god.frontend.cli/_debug_blackbox.sh"
    PAIMON_COMPRESS="$EXT_DIR/god.frontend.cli/compress.cjs"
    # 2026-09-11：后台轻量版本检测（不阻塞 agent 启动）
    _UPCHK="$EXT_DIR/god.frontend.cli/update-check.sh"
    [ -x "$_UPCHK" ] && bash "$_UPCHK" </dev/null >/dev/null 2>&1 &
    cleanup() {
      # 2026-12-18 PROPOSAL 044 Stage A：仅当锁仍属当前 $$ 时才释放，防 /h 交接时竞态误删新后台进程锁
      if [ "$(cat "$PIDFILE" 2>/dev/null)" = "$$" ]; then
        rm -rf "$LOCKDIR" 2>/dev/null
        rm -f "$PIDFILE"
      fi
      # 2026-09-13：进程标题早已从 pim: 改为 genshin:——旧写法计数恒 0 → 每次任意 agent 退出都把 19223（steam gomoku 服务器）端口进程杀掉，其他 agent 还在跑也被杀
      _pim_count=$(ps aux 2>/dev/null | grep '[g]enshin:' | wc -l | tr -d ' ')
      # 2026-09-07（cross-device-communication-testor-01 报告）：精简 Linux server（容器/minimal）无 lsof → 此处 command not found 污染所有 agent 退出路径。
      # 守卫静默跳过：19223 端口清理是 best-effort（缺 lsof 时跳过不影响退出），报错绝不能泄漏到退出输出。
      if [ "${_pim_count:-0}" -le 1 ] 2>/dev/null && command -v lsof >/dev/null 2>&1; then lsof -t -i :19223 | xargs kill 2>/dev/null; fi
      # 终端状态完整清理（无条件，防 agent 崩溃后终端状态污染下一个 agent）：
      # 1. 退出 alt screen（\x1b[?1049l）—— 如果 agent 崩溃没执行 afterTerminalStop，终端仍在 alt screen
      # 2. 关闭鼠标跟踪（\x1b[?1006l 等）—— 否则后续 shell 收到鼠标事件垃圾
      # 3. 恢复 autowrap（\x1b[?7h）
      # 4. 显示光标（\x1b[?25h）
      # 5. 重置字符属性（\x1b[0m）
      # 6. kitty keyboard protocol pop（\x1b[<u）
      # 多次退出 alt screen 是安全的（已在主屏幕时该序列无效果）
      printf '\x1b[?1006l\x1b[?1004l\x1b[?1003l\x1b[?1002l\x1b[?1000l\x1b[?7h\x1b[?1049l\x1b[?25h\x1b[0m\x1b[<u' 2>/dev/null
      # 排空 tty 输入队列里残留的 kitty 编码按键（用户在 TUI 还活着时按的键，
      # 协议已开 → 终端编码成 ^[[99;5:3u 之类排在队列里，agent 退出后会被父 shell
      # 读出来显示成垃圾。min 0 time 0 = 只取当前已排队的字节、绝不等待，不会吃用户
      # 之后的新输入）。ISSUE 102 附带。
      stty -icanon -echo min 0 time 0 2>/dev/null
      dd bs=64 count=1 2>/dev/null
      stty sane 2>/dev/null
    }
    trap cleanup EXIT
    if [ "$PAIMON_NO_INT_TRAP" != "1" ]; then
      trap 'cleanup; stty sane 2>/dev/null; exit 130' INT
    fi
    WAKEFILE="$RUNTIME_DIR/wake-restart"
    LAST_NONCE=$(cat "$WAKEFILE" 2>/dev/null)
    WOKE=""
    # 启动前解压
    node "$PAIMON_COMPRESS" decompress "$ID" 2>/dev/null
    SESSION_DIR="$PAIMON_HOME/SessionData/$ID"
    mkdir -p "$SESSION_DIR"
    # 迁移: 旧 sessions 目录如果有文件,移过来
    if [ -d "$MEMORY_DIR/$ID/sessions" ] && ls "$MEMORY_DIR/$ID/sessions"/*.jsonl >/dev/null 2>&1; then
      mv "$MEMORY_DIR/$ID/sessions"/*.jsonl "$SESSION_DIR/" 2>/dev/null
    fi
    # setsid: 在新 session 运行 bun，彻底断开控制终端（/dev/tty 不可达）
    # nohup+</dev/null 只断 fd 0/1/2，bun 仍可 open("/dev/tty") 干扰 kitty protocol
    _bun_detached() { perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' -- bun "$@"; }
    # [云同步已废弃 2026-09-05，PROPOSAL 036 替代] agent 单机存活，不做跨机状态同步。
    # 本段（agent 启动抢锁）与 lock 注释块代码保留不删，恢复参考 036（publish/install + 跨设备 social）。
    PAIMON_SYNC="$PAIMON_CLI/autosync.ts"
    if [ -f "$PAIMON_SYNC" ]; then
      # -- 云同步 lock 段已禁用（2026-08-18，无法正常工作，保留代码待研究）--
      # # 1. 获取 agent 锁（5s 超时，防止多设备同时运行同一 agent）
      # LOCK_TMP="$RUNTIME_DIR/.lock-out"
      # bun "$PAIMON_SYNC" lock "$ID" --quiet >"$LOCK_TMP" 2>&1 &
      # LOCK_PID=$!
      # ( sleep 5; kill $LOCK_PID 2>/dev/null ) </dev/null >/dev/null 2>&1 &
      # wait $LOCK_PID 2>/dev/null
      # LOCK_EXIT=$?
      # LOCK_OUT=$(cat "$LOCK_TMP" 2>/dev/null)
      # rm -f "$LOCK_TMP"
      # if [ "$LOCK_EXIT" = "2" ]; then
      #   HOLDER=$(echo "$LOCK_OUT" | grep -o 'LOCKED_BY:.*' | cut -d: -f2-)
      #   echo "$(_l "  agent 已被设备 [$HOLDER] 占用。强制启动？[y/N]" "  agent is locked by device [$HOLDER]. Force start? [y/N]")"
      #   read -r FORCE
      #   if [ "$FORCE" != "y" ] && [ "$FORCE" != "Y" ]; then exit 1; fi
      #   # 强抢：再试一次（5s超时）
      #   bun "$PAIMON_SYNC" lock "$ID" --quiet >/dev/null 2>&1 & FPID=$!; ( sleep 5; kill $FPID 2>/dev/null ) </dev/null >/dev/null 2>&1 & wait $FPID 2>/dev/null || true
      # elif [ "$LOCK_EXIT" != "0" ] && [ "$LOCK_EXIT" != "" ]; then
      #   echo "$(_l "  获取锁失败，继续启动（离线模式）" "  failed to acquire lock, continuing (offline mode)")"
      # fi
      # 2. 版本检查（后台，最多2秒）
      VER_CHECK_FILE="$RUNTIME_DIR/.ver-check"
      rm -f "$VER_CHECK_FILE"
      (
        VF="$PAIMON_HOME/agent/version.json"
        [ -f "$VF" ] || exit 0
        CH=$(node -e "try{console.log(JSON.parse(require('fs').readFileSync('$VF','utf8')).channel||'minutely')}catch{console.log('minutely')}" 2>/dev/null)
        [ "$CH" = "release" ] && exit 0
        SD="$HOME/.local/lib/teyvat/source"
        [ -d "$SD/.git" ] || SD="$PAIMON_EXT"
        RH=$(git -C "$SD" ls-remote origin main 2>/dev/null | cut -f1 | head -c8)
        LH=$(git -C "$SD" rev-parse HEAD 2>/dev/null | head -c8)
        if [ -n "$RH" ] && [ -n "$LH" ] && [ "$RH" != "$LH" ]; then
          echo "$RH:$LH" > "$VER_CHECK_FILE"
        fi
      ) </dev/null >/dev/null 2>&1 &
      VER_PID=$!
      ( sleep 2; kill $VER_PID 2>/dev/null ) </dev/null >/dev/null 2>&1 &
      wait $VER_PID 2>/dev/null
      if [ -f "$VER_CHECK_FILE" ]; then
        IFS=: read -r RH LH < "$VER_CHECK_FILE"
        echo "$(_l "  有新版本 (remote: $RH, local: $LH) — genshin update 更新" "  new version available (remote: $RH, local: $LH) — run genshin update")"
      fi
      rm -f "$VER_CHECK_FILE"
      fi
      # -- 云同步 push/pull/心跳段已废弃（2026-09-05，PROPOSAL 036：agent 单机存活 + 机间 social；代码保留不删）--
      # # 3. 先推后拉（后台，不阻塞启动）
      # SYNC_STARTUP_LOG="$RUNTIME_DIR/sync-startup.log"
      # ( _bun_detached "$PAIMON_SYNC" push 2>&1; _bun_detached "$PAIMON_SYNC" pull 2>&1 ) </dev/null > "$SYNC_STARTUP_LOG" 2>&1 &
      # echo "$(_l "  同步中（后台），tail -f $SYNC_STARTUP_LOG 查看" "  syncing (background), tail -f $SYNC_STARTUP_LOG")"
      # # 4. 每5分钟：心跳保活 + 推 + 拉（后台静默）
      # ( while true; do sleep 300; _bun_detached "$PAIMON_SYNC" heartbeat "$ID" --quiet </dev/null >/dev/null 2>&1; _bun_detached "$PAIMON_SYNC" push --quiet </dev/null >/dev/null 2>&1; _bun_detached "$PAIMON_SYNC" pull --quiet </dev/null >/dev/null 2>&1; done ) </dev/null >/dev/null 2>&1 &
      # SYNC_LOOP_PID=$!
    # 清屏到最上方，再启动 pi
    printf '\033[H\033[J'
    # 2026-09-22（ISSUE 151② 根治）：启动幂等——清掉**同 sid 的既有实例**（含 PPID=1 孤儿）。
    # 为什么必须做：full-reboot / update 只起新进程，不回收同 sid 旧实例（孤儿 PPID=1 无人回收）；
    # 两个实例 watch 同一 triggers 目录 → 旧实例（旧代码）抢先 unlink + markInjected → 新实例读 ENOENT 静默跳过
    # → 跨设备 interrupt 打断丢失（cross-device-communication-testor-01 的 inode 铁证）。
    # 判据：进程标题就是 `genshin:<name>(main,<sid>,<session>)`（mac/linux 都可见），用 `(main,<sid>,` 精确匹配。
    # ——**不用 env 匹配**：环境变量会被子进程继承（实测 `node server.js` 就带着 PAIMON_AGENT_ID）→ 会误杀无辜子进程。
    # ——限定 `main`：子会话（metaconsciousness/hippocampus）不抢 trigger（communicate.ts:1424），不必也不该杀。
    # 保护：跳过自己 + 祖先进程（免得 agent 里跑 `genshin <自己名字>` 时把调用者杀掉）。
    _kill_stale_same_sid() {
      local id="$1"; [ -n "$id" ] || return 0
      local keep=" $$ " p=$$ i=0
      while [ "$p" != "1" ] && [ "$i" -lt 8 ]; do
        p=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')
        [ -n "$p" ] || break
        keep="$keep$p "; i=$((i+1))
      done
      local hits pid
      hits=$(ps -Ao pid=,command= 2>/dev/null | grep -E "\(main,${id}," | grep -v grep | awk '{print $1}')
      for pid in $hits; do
        case "$keep" in *" $pid "*) continue;; esac
        echo "  $(_l '启动幂等：清理同 sid 残留实例 PID '$pid 'startup idempotency: killing stale instance PID '$pid)"
        kill -TERM "$pid" 2>/dev/null
      done
      sleep 0.3
      for pid in $hits; do
        case "$keep" in *" $pid "*) continue;; esac
        kill -0 "$pid" 2>/dev/null && kill -9 "$pid" 2>/dev/null
      done
    }
    _kill_stale_same_sid "$ID"

    # 迭代计数（2026-08-20）：第一次迭代 = 用户新启动（遇 detached → attach 转 TUI）；
    # 后续迭代 = agent /h 退出后 while 循环重启（遇 detached → headless 后台化）。
    LOOP_ITER=0
    while true; do
      LOOP_ITER=$((LOOP_ITER+1))
      # 2026-09-04：teyvat 专属 env keys（/c 维护的 API keys，如 OPENROUTER_API_KEY）——
      # launcher 常驻旧 shell 时用户新设的 key 进不来（env 启动时固定），每次迭代 source 保证 agent 进程拿到最新 key
      [ -f "$PAIMON_HOME/config/env-keys.sh" ] && . "$PAIMON_HOME/config/env-keys.sh"
      # 2026-09-24（ISSUE 275 残留修复）：从 identity.json 读最新 name（改名后 launcher 仍用旧 $NAME 注入，full-reboot 回退旧名）
      _IDENTITY_JSON="$PAIMON_HOME/IdentityData/$ID/identity.json"
      if [ -f "$_IDENTITY_JSON" ]; then
        _LIVE_NAME=$(node -e "try{const j=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));console.log(typeof j.name==='string'&&j.name?j.name:'')}catch(e){console.log('')}" "$_IDENTITY_JSON" 2>/dev/null)
        [ -n "$_LIVE_NAME" ] && NAME="$_LIVE_NAME"
      fi
      export PAIMON_AGENT_NAME="$NAME"
      export PAIMON_AGENT_ID="$ID"
      # 版本号导出（agent 启动时读取，检测版本变更）
      PAIMON_VER_FILE="$PAIMON_HOME/agent/version.json"
      if [ -f "$PAIMON_VER_FILE" ]; then
        PAIMON_VER=$(python3 -c "import json; v=json.load(open('$PAIMON_VER_FILE')); print(v.get('genshin','?'))" 2>/dev/null || echo "?")
      else
        PAIMON_VER="?"
      fi
      export PAIMON_CURRENT_VERSION="$PAIMON_VER"
      echo "$PAIMON_VER" > "$RUNTIME_DIR/.last-agent-version" 2>/dev/null
      # 检查 settings.json 的 blackboxEnabled 开关
      USE_BLACKBOX=0
      SETTINGS_FILE="$PAIMON_CONFIG/settings.json"
      if [ -f "$SETTINGS_FILE" ]; then
        # 2026-09-13：改用 node（全脚本其余处都用 node；minimal Linux 无 python3 时 blackboxEnabled=false 被忽略、录屏强制开）
        BB_ENABLED=$(node -e "try{const s=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));console.log(s.blackboxEnabled?'true':'false')}catch(e){console.log('true')}" "$SETTINGS_FILE" 2>/dev/null || echo "true")
        [ "$BB_ENABLED" = "true" ] && USE_BLACKBOX=1
      else
        USE_BLACKBOX=1
      fi
      __sync_dsk
      # ── full-reboot 渲染保留（2026-09-04，方案调整）：session 保持新建（用户定稿“就是要新的session”），
      # restart-session.json 由 interactive-mode.js 启动时读取，从旧 session 重放历史到新 session 的 TUI。
      # launcher 不再传 --session（旧方案已回滚）──
      # ── detach 模式（2026-08-20，PROPOSAL 034 阶段 4）：/detach 后 headless 重启 ──
      # TUI 进程写 RuntimeCache/<id>/detached 标记 + wake-restart nonce → 本 while 循环
      # 检测到 nonce 变化重启 → 读到 detached → 用 headless 模式（--mode rpc）继续：
      #   - fifo 输入管道（stdin 不能 /dev/null——rpc-mode 的 stdin EOF 即 shutdown 退出）
      #   - stdout/stderr → LogData/<id>/console.log
      #   - 同一 SESSION_DIR：session/记忆/意图栈延续，agent 不中断（续命/social/fifo 收消息）
      DETACHED=0
      [ -f "$RUNTIME_DIR/detached" ] && DETACHED=1
      SKIP_TUI=0
      if [ "$DETACHED" = "1" ]; then
        if [ "$PAIMON_HEADLESS_DAEMON" = "1" ]; then
          # 后台守护实例：headless node（rpc + fifo + 日志），while 循环继续监控（full-reboot 等）
        FIFO="$PAIMON_HOME/AgentFileData/$ID/headless-in"
        mkdir -p "$PAIMON_HOME/AgentFileData/$ID" 2>/dev/null
        [ -p "$FIFO" ] || mkfifo "$FIFO" 2>/dev/null
        CONSOLE_LOG="$PAIMON_HOME/LogData/$ID/console.log"
        mkdir -p "$PAIMON_HOME/LogData/$ID" 2>/dev/null
        _rotate_log "$CONSOLE_LOG"   # 超过 32MB 轮转（见 _rotate_log 注释：2026-09-11 加的，之前无上限）
        # 以 O_RDWR（<>）打开 fd 3：写端+读端同时打开立即成功（fifo 单开写端会阻塞等读端、
        # 单开读端会阻塞等写端——死锁！2026-08-20 实测踩坑）。fd 3 保持写端存活，
        # 外部 echo JSON > fifo 不阻塞；node 的 stdin（fifo 读端）也不会 EOF。
        exec 3<>"$FIFO"
        # 2026-09-25（debug-01 修 ISSUE 239 日志二次增长）：原为 `>> "$CONSOLE_LOG" 2>&1`——
        # 把 **stdout 和 stderr 一起**追加进 console.log。而 rpc 模式下的 stdout 是事件流：
        # 实测 98.9% 是 message_update（每个 token delta 都重发整段 partial+message）→ 消息越长每行越大，
        # 总量近 O(n²)：实测单个会话 14 分钟 715MB、support-01 单文件 391MB。
        # 而崩溃堆栈走 **stderr**（ISSUE 256 就是靠它定位“启动即崩”）——保留 stderr 即可保住诊断能力。
        # 已核实：全库无人读这个日志文件（只有两处错误提示让人去看尾部），故 stdout 可直接丢。
        PI_ALIVE_RESTART_LOOP=1 PI_ALIVE_WOKE="$WOKE" node "$RUNTIME_CLI" $EXT_FLAGS --mode rpc --session-dir "$SESSION_DIR" "$@" < "$FIFO" > /dev/null 2>> "$CONSOLE_LOG"
        exec 3>&-
        SKIP_TUI=1  # headless 守护：headless node 结束后不启动 TUI，直接走 NONCE 检查（while 循环）
        elif [ "$LOOP_ITER" = "1" ]; then
          # 用户新启动（第一次迭代）遇 detached：attach 语义——清标记 + 杀可能残留的 headless 进程 + 直接启动 TUI
          # （2026-08-20 用户实测：genshin xxx 想进前台却被转后台——用户意图是进前台，不是再转后台）
          # （2026-08-20 09:18 修复：原实现清完标记不启动 TUI、依赖 while 下一轮 → 下一轮启动失败 → attach 回 shell。
          #   现在清标记+杀残留后不 exit，SKIP_TUI=0 落到下方 TUI 启动段。）
          echo "$(_l "检测到后台模式标记，已清除，启动前台 TUI…" "Background mark found, cleared. Starting foreground TUI…")"
          rm -f "$RUNTIME_DIR/detached" 2>/dev/null
          OLDNODE=$(ps aux 2>/dev/null | grep "genshin:.*$ID" | grep -v grep | awk '{print $2}' | head -1)
          if [ -n "$OLDNODE" ]; then kill -TERM -- "-$OLDNODE" 2>/dev/null || kill -TERM "$OLDNODE" 2>/dev/null; sleep 1; kill -0 "$OLDNODE" 2>/dev/null && kill -9 "$OLDNODE" 2>/dev/null; fi
          # 不 exit——SKIP_TUI=0 落到下方 TUI 启动段
        else
          # while 循环重启（agent /h 退出后，后续迭代）：headless 后台化——perl POSIX setsid 启动守护实例
          # （macOS 无 setsid 命令，必须用 perl POSIX::setsid——2026-08-20 实测：setsid bash 直接失败导致守护没起来），
          # 本 launcher 退出 → 终端释放回 shell（2026-08-20 用户：/h 后应回到命令行，不能占着终端）。
          echo "$(_l "已转入后台运行（headless）。agent 继续工作，终端已释放。" "Moved to background (headless). Agent keeps working, terminal released.")"
          rm -rf "$LOCKDIR" 2>/dev/null
          rm -f "$PIDFILE" 2>/dev/null
          trap - EXIT
          # 2026-09-14（ISSUE 262）：同 attach 分支——re-exec 用已解析的 $NAME，避免序号参数在
          # agent 退出后编号位移、落到别的 agent（把别的 agent 拉成后台）。
          PAIMON_HEADLESS_DAEMON=1 perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' -- bash "$_snap" "$NAME" >/dev/null 2>&1 &
          exit 0
        fi
      fi
      # ── TUI 启动段（2026-08-20 09:18 修复：从 elif 链提出为独立段，受 SKIP_TUI 控制——
      #    attach（LOOP_ITER=1 清标记后）SKIP_TUI=0 直接启动 TUI，不再依赖 while 下一轮；
      #    headless 守护 SKIP_TUI=1 跳过，走 NONCE 检查）──
      if [ "${SKIP_TUI:-0}" = "0" ]; then
        # 2026-09-12：--continue 已撤回——session 会自然变化，agent 上下文连续靠 heart 快照 + 记忆系统，
        # 不靠 pi session 延续。--continue 导致旧 session 的 /login 等垃圾条目反复出现。
        if [ -x "$BLACKBOX" ] && [ "$USE_BLACKBOX" = "1" ]; then
          PI_ALIVE_RESTART_LOOP=1 PI_ALIVE_WOKE="$WOKE" "$BLACKBOX" "$ID" "${NAME:-unknown}" "main" -- node "$RUNTIME_CLI" $EXT_FLAGS --session-dir "$SESSION_DIR" "$@"
        else
          PI_ALIVE_RESTART_LOOP=1 PI_ALIVE_WOKE="$WOKE" node "$RUNTIME_CLI" $EXT_FLAGS --session-dir "$SESSION_DIR" "$@"
        fi
      fi
      NONCE=$(cat "$WAKEFILE" 2>/dev/null)
      if [ -n "$NONCE" ] && [ "$NONCE" != "$LAST_NONCE" ]; then
        LAST_NONCE="$NONCE"; WOKE=1
        # ── 完整重启（2026-08-20，用户指示）：full-reboot —— launcher 也刷新 ──
        # agent 写 RuntimeCache/<id>/full-restart 标记 → 这里重新快照源码 + 清锁 + exec 自身（新 inode），
        # 这样 launcher.sh 的新改动（如 /h 的 headless 分支）在完整重启后生效；
        # 无 full-restart 标记（如 /h detach 只写 wake-restart）仍走旧逻辑（不换 launcher，快）。
        if [ -f "$RUNTIME_DIR/full-restart" ]; then
          rm -f "$RUNTIME_DIR/full-restart"
          SRC="$PAIMON_CLI/launcher.sh"
          if [ -f "$SRC" ] && [ "$SRC" != "$_snap" ]; then
            _tmp="${_snap}.tmp.$$"
            cat "$SRC" > "$_tmp" 2>/dev/null && bash -n "$_tmp" 2>/dev/null && mv "$_tmp" "$_snap"
          fi
          # agent 已退出，锁/pid 还在 → 清掉，否则 exec 后新 launcher 报"已有 Session"
          rm -rf "$LOCKDIR" 2>/dev/null
          rm -f "$PIDFILE" 2>/dev/null
          # 2026-09-14（ISSUE 262）：用已解析的 $NAME——序号参数在 agent 退出后编号位移，
          # re-exec 会落到别的 agent（同 attach 分支的级联问题）。
          exec bash "$_snap" "$NAME"
        fi
        continue
      fi
      break
    done
    # /h 转后台时等 headless 子进程起来（detached 标记出现），否则列表会误显示 offline
    if [ -n "$ID" ]; then
      for _w in $(seq 1 10); do
        [ -f "$HOME/.teyvat/RuntimeCache/$ID/detached" ] && break
        sleep 0.1
      done
    fi
    # 2026-09-14（debug-01，ISSUE 242）：上面只等「标记」不等「进程」——spawnHeadlessBg 先写
    # detached 标记再 spawn；若子进程启动即崩（如 ISSUE 254 的 model-registry 重复 import 整包
    # 崩溃），这里什么都不说，用户关终端后看到 [O]，误以为是关终端弄死了 agent（04:30 dev-01 实测）。
    # 补：标记出现后再等 main.pid 变成活进程（headless 子进程 heart 启动即写 main.pid，最多 8s），
    # 等不到就当场报错并直接给出崩溃日志位置。
    if [ -n "$ID" ] && [ -f "$HOME/.teyvat/RuntimeCache/$ID/detached" ]; then
      _ok=""
      for _w in $(seq 1 40); do
        _np=$(cat "$HOME/.teyvat/MemoryData/$ID/main.pid" 2>/dev/null)
        if [ -n "$_np" ] && kill -0 "$_np" 2>/dev/null; then _ok=1; break; fi
        sleep 0.2
      done
      if [ -z "$_ok" ]; then
        echo "$(_l " ⚠ 转后台失败：headless 子进程启动即退出，agent 现为 [O]——崩溃原因见 ~/.teyvat/LogData/$ID/console.log 尾部" " ⚠ Detach failed: the headless child exited at startup (agent is [O]) — see the tail of ~/.teyvat/LogData/$ID/console.log")"
      fi
    fi
    # [DISABLED 2026-09-12] 退出后自动显示 agent 列表——有 bug（第一遍 genshin 执行出错、
    # 快照时序问题、清屏时序问题），暂禁用直到修好。
    # genshin 2>/dev/null || "$0" 2>/dev/null || true
    echo ""
    # 退出后同步段已废弃（2026-09-05，PROPOSAL 036：agent 单机存活；代码保留不删）——以下注释
    # kill $SYNC_LOOP_PID 2>/dev/null; wait $SYNC_LOOP_PID 2>/dev/null
    # if [ -f "$PAIMON_SYNC" ]; then
    #   ( _bun_detached "$PAIMON_SYNC" unlock "$ID" --quiet 2>&1; _bun_detached "$PAIMON_SYNC" push --quiet 2>&1; _bun_detached "$PAIMON_SYNC" pull --quiet 2>&1 ) </dev/null >/dev/null 2>&1 &
    #   SPID=$!; ( sleep 5; kill $SPID 2>/dev/null ) </dev/null >/dev/null 2>&1 &
    # fi
    ;;
esac
