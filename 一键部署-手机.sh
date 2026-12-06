#!/usr/bin/env bash
# 云枢网盘 · Android / Termux 部署脚本
# 用法：
#   bash 一键部署-手机.sh
#   bash 一键部署-手机.sh --account-port 8088 --public-port 8089
#   bash 一键部署-手机.sh status | restart | stop | token
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ACCOUNT="$ROOT/账户空间版"
PUBLIC="$ROOT/公共投递版"
RUN="$ROOT/run"
LOGS="$ROOT/logs"
INFO="$ROOT/运行信息-手机.txt"
ACCOUNT_PORT=""
PUBLIC_PORT=""
TOKEN="${TOKEN:-}"
START=1
CMD=""

die(){ echo "× $*" >&2; exit 1; }
say(){ echo "$*"; }

config_port(){
  node -e "try{process.stdout.write(String(require(process.argv[1]).port||''))}catch(e){}" "$1"
}
config_token(){
  node -e "try{process.stdout.write(String(require(process.argv[1]).token||''))}catch(e){}" "$ACCOUNT/config.json"
}
load_ports(){
  [[ -n "$ACCOUNT_PORT" ]] || ACCOUNT_PORT="$(config_port "$ACCOUNT/config.json")"
  [[ -n "$PUBLIC_PORT" ]] || PUBLIC_PORT="$(config_port "$PUBLIC/config.json")"
  ACCOUNT_PORT="${ACCOUNT_PORT:-8088}"
  PUBLIC_PORT="${PUBLIC_PORT:-8089}"
}
load_token(){
  [[ -n "$TOKEN" ]] || TOKEN="$(config_token)"
}

need_node(){
  command -v node >/dev/null 2>&1 || die "未找到 Node.js。Termux 先执行：pkg install nodejs-lts"
  local major; major="$(node -p "process.versions.node.split('.')[0]")"
  [[ "$major" -ge 18 ]] || die "Node 版本过低（$(node -v)），需要 ≥ 18"
}

gen_token(){
  node -e "process.stdout.write(require('crypto').randomBytes(24).toString('hex'))"
}

port_free(){
  node -e "const net=require('net');const s=net.createServer();s.once('error',()=>process.exit(1));s.once('listening',()=>s.close(()=>process.exit(0)));s.listen(Number(process.argv[1]),'0.0.0.0')" "$1" >/dev/null 2>&1
}

write_config(){
  local file="$1" port="$2" mode="$3" token="$4"
  node - "$file" "$port" "$mode" "$token" <<'NODE'
const fs=require('fs');
const [file,port,mode,token]=process.argv.slice(2);
let c={};
try{ c=JSON.parse(fs.readFileSync(file,'utf8')); }catch(e){}
c.port=Number(port);
c.host='0.0.0.0';
c.token=token;
c.accessMode=mode;
c.dataDir = mode==='public' ? './data-public' : './data';
c.publicName = mode==='public' ? '云枢 · 公共投递（手机）' : '云枢 · 账户空间（手机）';
fs.writeFileSync(file, JSON.stringify(c,null,2)+'\n', {mode:0o600});
NODE
}

pid_alive(){
  local f="$1" pid
  [[ -f "$f" ]] || return 1
  pid="$(cat "$f" 2>/dev/null || true)"
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  kill -0 "$pid" 2>/dev/null
}

stop_one(){
  local f="$1" pid
  if pid_alive "$f"; then
    pid="$(cat "$f")"
    kill "$pid" 2>/dev/null || true
    for _ in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep .1; done
    kill -9 "$pid" 2>/dev/null || true
  fi
  rm -f "$f"
}

stop_all(){ stop_one "$RUN/account.pid"; stop_one "$RUN/public.pid"; }

start_one(){
  local dir="$1" log="$2" pidfile="$3"
  ( cd "$dir"; nohup bash start.sh >> "$log" 2>&1 & echo $! > "$pidfile" )
}

health(){
  local port="$1"
  node -e "fetch('http://127.0.0.1:'+process.argv[1]+'/health',{signal:AbortSignal.timeout(2500)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" "$port" >/dev/null 2>&1
}

start_all(){
  mkdir -p "$RUN" "$LOGS"
  load_ports
  load_token
  [[ -n "$TOKEN" ]] || TOKEN="$(gen_token)"
  [[ "$TOKEN" =~ ^[0-9a-fA-F]{32,}$ ]] || die "令牌至少 32 位十六进制字符"

  stop_all
  port_free "$ACCOUNT_PORT" || die "账户端口 ${ACCOUNT_PORT} 已被占用，换一个端口：--account-port 8098"
  port_free "$PUBLIC_PORT" || die "公共端口 ${PUBLIC_PORT} 已被占用，换一个端口：--public-port 8099"

  write_config "$ACCOUNT/config.json" "$ACCOUNT_PORT" account "$TOKEN"
  write_config "$PUBLIC/config.json" "$PUBLIC_PORT" public "$TOKEN"

  start_one "$ACCOUNT" "$LOGS/account.log" "$RUN/account.pid"
  start_one "$PUBLIC" "$LOGS/public.log" "$RUN/public.pid"

  local ok=0
  for _ in $(seq 1 40); do
    if health "$ACCOUNT_PORT" && health "$PUBLIC_PORT"; then ok=1; break; fi
    sleep .5
  done
  [[ "$ok" == 1 ]] || { stop_all; die "启动后健康检查失败，查看 logs/account.log"; }

  command -v termux-wake-lock >/dev/null 2>&1 && termux-wake-lock || true
  cat > "$INFO" <<INFO
云枢网盘 v1.0.1 · Android / Termux 部署信息
账户空间版：http://127.0.0.1:${ACCOUNT_PORT}/
公共投递版：http://127.0.0.1:${PUBLIC_PORT}/
管理员账号：admin
管理员令牌：${TOKEN}
停止：bash 一键部署-手机.sh stop
状态：bash 一键部署-手机.sh status
说明：手机作为服务端时，其他设备用手机局域网 IP 访问；不要用 127.0.0.1。
INFO
  chmod 600 "$INFO"

  say "云枢网盘 v1.0.1 · 手机端已就绪"
  say "账户空间版：http://127.0.0.1:${ACCOUNT_PORT}/"
  say "公共投递版：http://127.0.0.1:${PUBLIC_PORT}/"
  say "管理员账号：admin"
  say "管理员令牌：${TOKEN}"
  say "其他设备请访问：http://手机局域网IP:${ACCOUNT_PORT}/"
  say "令牌和停止命令已写入：运行信息-手机.txt"
}

cmd_status(){
  load_ports
  pid_alive "$RUN/account.pid" && say "账户空间版 ${ACCOUNT_PORT}：运行中" || say "账户空间版 ${ACCOUNT_PORT}：未运行"
  pid_alive "$RUN/public.pid" && say "公共投递版 ${PUBLIC_PORT}：运行中" || say "公共投递版 ${PUBLIC_PORT}：未运行"
  [[ -f "$INFO" ]] && say "部署信息：$INFO" || true
}

cmd_token(){
  load_token
  [[ -n "$TOKEN" ]] || die "尚未生成令牌，请先启动一次"
  echo "$TOKEN"
}

cmd_restart(){ load_ports; load_token; stop_all; start_all; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --account-port) ACCOUNT_PORT="${2:-}"; shift 2 ;;
    --public-port) PUBLIC_PORT="${2:-}"; shift 2 ;;
    --token) TOKEN="${2:-}"; shift 2 ;;
    --no-start) START=0; shift ;;
    status|restart|stop|token|help) CMD="$1"; shift ;;
    *) die "未知参数：$1（用 help 查看）" ;;
  esac
done

case "$CMD" in
  help)
    sed -n '1,12p' "$0";;
  status) need_node; cmd_status;;
  stop) stop_all; say "已停止云枢手机端服务（数据未删除）。";;
  restart) need_node; cmd_restart;;
  token) need_node; cmd_token;;
  *)
    need_node
    load_ports
    if [[ "$START" == 1 ]]; then start_all; else
      load_token
      [[ -n "$TOKEN" ]] || TOKEN="$(gen_token)"
      write_config "$ACCOUNT/config.json" "$ACCOUNT_PORT" account "$TOKEN"
      write_config "$PUBLIC/config.json" "$PUBLIC_PORT" public "$TOKEN"
      say "已写入配置，未启动。运行 bash 一键部署-手机.sh 启动。"
    fi
    ;;
esac
