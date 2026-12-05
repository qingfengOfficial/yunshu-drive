#!/usr/bin/env bash
# 云枢网盘 · E44 双版本一键部署
# 默认：生成/复用管理员令牌，写入两份配置，启动账户版 + 公共投递版，等待健康检查并打印登录信息。
# 用法：
#   bash 一键部署.sh
#   bash 一键部署.sh --account-port 8088 --public-port 8089
#   bash 一键部署.sh --systemd       # root + systemd 时安装为开机自启
#   bash 一键部署.sh --no-systemd     # 强制 nohup 后台运行
#   bash 一键部署.sh --no-start       # 只写配置，不启动
#   bash 一键部署.sh stop | status | restart | token | help
set -euo pipefail
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ACCOUNT="$ROOT/账户空间版"
PUBLIC="$ROOT/公共投递版"
RUN="$ROOT/run"
LOGS="$ROOT/logs"
INFO="$ROOT/运行信息.txt"
ACCOUNT_PORT="${ACCOUNT_PORT:-8088}"
PUBLIC_PORT="${PUBLIC_PORT:-8089}"
ACCOUNT_PORT_SET=0
PUBLIC_PORT_SET=0
TOKEN=""
START=1
USE_SYSTEMD="auto"
CMD="up"

die(){ echo "× $*" >&2; exit 1; }
need_files(){
  [[ -f "$ACCOUNT/server.js" && -f "$ACCOUNT/index.html" && -f "$ACCOUNT/config.json" ]] || die "账户空间版目录不完整"
  [[ -f "$PUBLIC/server.js" && -f "$PUBLIC/index.html" && -f "$PUBLIC/config.json" ]] || die "公共投递版目录不完整"
  command -v node >/dev/null 2>&1 || die "未找到 Node.js，请先安装 Node ≥ 18：https://nodejs.org"
  local major
  major="$(node -p "process.versions.node.split('.')[0]")"
  [[ "$major" -ge 18 ]] || die "Node 版本过低（$(node -v)），需要 ≥ 18"
}

health_ok(){
  local port="$1"
  if command -v curl >/dev/null 2>&1; then
    curl -fsS --max-time 2 "http://127.0.0.1:${port}/health" >/dev/null 2>&1
  elif command -v wget >/dev/null 2>&1; then
    wget -q -T 2 -O /dev/null "http://127.0.0.1:${port}/health"
  else
    node -e "fetch('http://127.0.0.1:'+process.argv[1]+'/health',{signal:AbortSignal.timeout(2000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" "$port"
  fi
}
port_busy(){
  if command -v ss >/dev/null 2>&1; then
    ss -ltn 2>/dev/null | awk '{print $4}' | grep -Eq "[:.]${1}$"
  elif command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1
  else
    health_ok "$1"
  fi
}
make_token(){
  node -e "process.stdout.write(require('crypto').randomBytes(24).toString('hex'))"
}
read_token(){
  node -e "try{process.stdout.write(String(require(process.argv[1]).token||''))}catch(e){}" "$ACCOUNT/config.json"
}
config_port(){
  node -e "try{process.stdout.write(String(require(process.argv[1]).port||''))}catch(e){}" "$1"
}
write_config(){
  local file="$1" port="$2" mode="$3"
  node - "$file" "$port" "$mode" "$TOKEN" <<'NODE'
const fs=require('fs');
const [file,port,mode,token]=process.argv.slice(2);
const c=JSON.parse(fs.readFileSync(file,'utf8'));
c.port=Number(port);
c.host='0.0.0.0';
c.token=token;
c.accessMode=mode;
c.serveStatic=true;
c.injectToken=false;
if(mode==='account') c.dataDir='./data';
if(mode==='public') c.dataDir='./data-public';
fs.writeFileSync(file,JSON.stringify(c,null,2)+'\n',{mode:0o600});
NODE
  chmod 600 "$file"
}
pid_alive(){
  local file="$1"
  [[ -f "$file" ]] || return 1
  local pid; pid="$(cat "$file" 2>/dev/null || true)"
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  # 只把 cwd 属于本包对应目录的进程当成本脚本启动的进程，避免 PID 复用误杀。
  local cwd; cwd="$(readlink -f "/proc/$pid/cwd" 2>/dev/null || true)"
  [[ "$cwd" == "$2" || "$cwd" == "$(readlink -f "$2")" ]]
}
stop_nohup(){
  local file="$1" dir="$2" pid
  if pid_alive "$file" "$dir"; then
    pid="$(cat "$file")"
    kill "$pid" 2>/dev/null || true
    for _ in $(seq 1 30); do kill -0 "$pid" 2>/dev/null || break; sleep .1; done
    kill -9 "$pid" 2>/dev/null || true
  fi
  rm -f "$file"
}
systemd_available(){
  [[ "$(id -u)" -eq 0 ]] && command -v systemctl >/dev/null 2>&1 && systemctl show-environment >/dev/null 2>&1
}
install_systemd_unit(){
  local name="$1" dir="$2" port="$3" desc="$4"
  local unit="/etc/systemd/system/${name}.service"
  cat > "$unit" <<EOF
[Unit]
Description=${desc}
After=network.target

[Service]
Type=simple
WorkingDirectory=${dir}
ExecStart=$(command -v node) server.js
Restart=on-failure
RestartSec=3
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable --now "${name}.service"
}
stop_systemd(){
  command -v systemctl >/dev/null 2>&1 || return 0
  local a="/etc/systemd/system/yunshu-account.service" p="/etc/systemd/system/yunshu-public.service"
  # 只处理确实指向本安装目录的 unit，避免误停另一套部署。
  if [[ -f "$a" ]] && grep -Fq "WorkingDirectory=${ACCOUNT}" "$a"; then systemctl stop yunshu-account.service 2>/dev/null || true; systemctl disable yunshu-account.service 2>/dev/null || true; rm -f "$a"; fi
  if [[ -f "$p" ]] && grep -Fq "WorkingDirectory=${PUBLIC}" "$p"; then systemctl stop yunshu-public.service 2>/dev/null || true; systemctl disable yunshu-public.service 2>/dev/null || true; rm -f "$p"; fi
  systemctl daemon-reload 2>/dev/null || true
}
print_info(){
  local token="$1"
  cat > "$INFO" <<EOF
云枢网盘 v1.0.0 双版本部署信息
生成时间：$(date '+%Y-%m-%d %H:%M:%S %z')
账户空间版：http://127.0.0.1:${ACCOUNT_PORT}/
公共投递版：http://127.0.0.1:${PUBLIC_PORT}/
管理员账号：admin
管理员令牌：${token}
账户版数据：${ACCOUNT}/data
公共版数据：${PUBLIC}/data-public
停止：bash "$ROOT/一键部署.sh" stop
状态：bash "$ROOT/一键部署.sh" status
EOF
  chmod 600 "$INFO"
  echo
  echo "云枢网盘 v1.0.0 · 已就绪"
  echo "账户空间版：http://127.0.0.1:${ACCOUNT_PORT}/"
  echo "公共投递版：http://127.0.0.1:${PUBLIC_PORT}/"
  echo "管理员账号：admin"
  echo "管理员令牌：${token}"
  echo "----------------------------------------------"
  echo "令牌和停止命令已写入：运行信息.txt"
  echo "公网使用请放在 HTTPS 反向代理之后。"
}
start_nohup(){
  mkdir -p "$RUN" "$LOGS"
  stop_nohup "$RUN/account.pid" "$ACCOUNT"
  stop_nohup "$RUN/public.pid" "$PUBLIC"
  ( cd "$ACCOUNT"; nohup bash start.sh >> "$LOGS/account.log" 2>&1 & echo $! > "$RUN/account.pid" )
  ( cd "$PUBLIC";  nohup bash start.sh >> "$LOGS/public.log"  2>&1 & echo $! > "$RUN/public.pid" )
  local ok=0
  for _ in $(seq 1 80); do
    if health_ok "$ACCOUNT_PORT" && health_ok "$PUBLIC_PORT"; then ok=1; break; fi
    sleep .2
  done
  if [[ "$ok" != 1 ]]; then
    echo "× 启动后健康检查失败，最近日志：" >&2
    tail -n 30 "$LOGS/account.log" 2>/dev/null >&2 || true
    tail -n 30 "$LOGS/public.log" 2>/dev/null >&2 || true
    stop_nohup "$RUN/account.pid" "$ACCOUNT"
    stop_nohup "$RUN/public.pid" "$PUBLIC"
    exit 1
  fi
}
start_systemd(){
  install_systemd_unit yunshu-account "$ACCOUNT" "$ACCOUNT_PORT" "云枢网盘账户空间版"
  install_systemd_unit yunshu-public "$PUBLIC" "$PUBLIC_PORT" "云枢网盘公共投递版"
  local ok=0
  for _ in $(seq 1 80); do
    if health_ok "$ACCOUNT_PORT" && health_ok "$PUBLIC_PORT"; then ok=1; break; fi
    sleep .2
  done
  [[ "$ok" == 1 ]] || { echo "× systemd 启动后健康检查失败" >&2; systemctl status yunshu-account.service yunshu-public.service --no-pager >&2 || true; exit 1; }
}
cmd_up(){
  need_files
  # 重跑时优先复用已写入配置的端口；显式 --account-port/--public-port 覆盖。
  if [[ "$ACCOUNT_PORT_SET" == 0 ]]; then local _ap; _ap="$(config_port "$ACCOUNT/config.json")"; [[ -n "$_ap" ]] && ACCOUNT_PORT="$_ap"; fi
  if [[ "$PUBLIC_PORT_SET" == 0 ]]; then local _pp; _pp="$(config_port "$PUBLIC/config.json")"; [[ -n "$_pp" ]] && PUBLIC_PORT="$_pp"; fi
  [[ "$ACCOUNT_PORT" =~ ^[0-9]+$ && "$PUBLIC_PORT" =~ ^[0-9]+$ ]] || die "端口必须是数字"
  [[ "$ACCOUNT_PORT" != "$PUBLIC_PORT" ]] || die "两个端口不能相同"
  [[ "$ACCOUNT_PORT" -ge 1 && "$ACCOUNT_PORT" -le 65535 && "$PUBLIC_PORT" -ge 1 && "$PUBLIC_PORT" -le 65535 ]] || die "端口超出范围"
  for p in "$ACCOUNT_PORT" "$PUBLIC_PORT"; do
    if port_busy "$p"; then die "端口 $p 已被占用；先停止旧服务，或用 --account-port/--public-port 换端口"; fi
  done
  local existing; existing="$(read_token || true)"
  if [[ -n "$TOKEN" ]]; then :; elif [[ -n "$existing" ]]; then TOKEN="$existing"; else TOKEN="$(make_token)"; fi
  [[ "$TOKEN" =~ ^[A-Za-z0-9._~+/=-]{16,256}$ ]] || die "管理员令牌格式不合法"
  write_config "$ACCOUNT/config.json" "$ACCOUNT_PORT" "account"
  write_config "$PUBLIC/config.json"  "$PUBLIC_PORT"  "public"
  if [[ "$START" == 1 ]]; then
    if [[ "$USE_SYSTEMD" == "auto" ]]; then
      if systemd_available; then USE_SYSTEMD=1; else USE_SYSTEMD=0; fi
    fi
    if [[ "$USE_SYSTEMD" == 1 ]]; then
      systemd_available || die "--systemd 需要 root 且 systemd 可用"
      start_systemd
    else
      start_nohup
    fi
  fi
  print_info "$TOKEN"
  [[ "$START" == 1 ]] || echo "已只写入配置，未启动；运行 bash \"$0\" 启动。"
}
cmd_stop(){
  stop_nohup "$RUN/account.pid" "$ACCOUNT"
  stop_nohup "$RUN/public.pid" "$PUBLIC"
  stop_systemd
  echo "已停止云枢双版本服务（数据未删除）。"
}
cmd_status(){
  local ap pp a="停止" b="停止"
  ap="$(config_port "$ACCOUNT/config.json")"; pp="$(config_port "$PUBLIC/config.json")"
  ap="${ap:-$ACCOUNT_PORT}"; pp="${pp:-$PUBLIC_PORT}"
  health_ok "$ap" && a="运行中"
  health_ok "$pp" && b="运行中"
  echo "账户空间版 ${ap}：${a}"
  echo "公共投递版 ${pp}：${b}"
  [[ -f "$INFO" ]] && echo "部署信息：$INFO"
}
cmd_token(){
  local t; t="$(read_token || true)"
  [[ -n "$t" ]] || die "尚未生成令牌，请先运行 bash \"$0\""
  echo "管理员账号：admin"
  echo "管理员令牌：$t"
}
cmd_help(){
  sed -n '2,10p' "$0"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    stop|status|restart|token|help) CMD="$1"; shift ;;
    --account-port) ACCOUNT_PORT="${2:-}"; ACCOUNT_PORT_SET=1; shift 2 ;;
    --public-port) PUBLIC_PORT="${2:-}"; PUBLIC_PORT_SET=1; shift 2 ;;
    --token) TOKEN="${2:-}"; shift 2 ;;
    --no-start) START=0; shift ;;
    --systemd) USE_SYSTEMD=1; shift ;;
    --no-systemd) USE_SYSTEMD=0; shift ;;
    -h|--help) CMD=help; shift ;;
    *) die "未知参数：$1（用 help 查看用法）" ;;
  esac
done

case "$CMD" in
  up) cmd_up ;;
  stop) cmd_stop ;;
  status) cmd_status ;;
  token) cmd_token ;;
  restart)
    _ap="$(config_port "$ACCOUNT/config.json")"; _pp="$(config_port "$PUBLIC/config.json")"
    if [[ -n "$_ap" ]]; then ACCOUNT_PORT="$_ap"; fi
    if [[ -n "$_pp" ]]; then PUBLIC_PORT="$_pp"; fi
    cmd_stop; cmd_up ;;
  help) cmd_help ;;
esac
