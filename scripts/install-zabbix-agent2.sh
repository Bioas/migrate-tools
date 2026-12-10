#!/usr/bin/env bash
# =============================================================================
# install-zabbix-agent2.sh
#
# ติดตั้ง Zabbix Agent 2 + plugins (MongoDB / MSSQL / PostgreSQL) บน Ubuntu / Debian
#
# ค่าที่ fix ไว้ (ไม่ถาม)
#   HostnameItem=system.hostname
#   plugins: zabbix-agent2-plugin-mongodb / -mssql / -postgresql
#
# ค่าที่ script จะถาม
#   ระบบปฏิบัติการ (Ubuntu/Debian) / Zabbix version / OS release
#   Server (IP ของ Zabbix Server/Proxy ที่อนุญาตให้ดึงข้อมูล) / ServerActive (ที่ agent ส่งข้อมูลไปหา)
#
# ขั้นตอน: เพิ่ม repo -> ติดตั้ง zabbix-agent2 + plugins -> แก้ config -> เปิด port 10050-10051
#          (เฉพาะ ufw/firewalld ที่เปิดใช้อยู่) -> restart + ตรวจสถานะ
#
# วิธีใช้
#   sudo ./install-zabbix-agent2.sh
#   sudo ZBX_VERSION=7.0 ZBX_SERVER=10.0.0.5 ./install-zabbix-agent2.sh -y     # ไม่ถาม
#
# env ที่ตั้งล่วงหน้าได้ (ตั้งแล้วจะไม่ถามข้อนั้น)
#   DISTRO  ZBX_VERSION  OS_VERSION  ZBX_SERVER  ZBX_SERVER_ACTIVE (default = ZBX_SERVER)
#   FIREWALL=auto|skip   (default auto: ถ้า ufw/firewalld เปิดใช้อยู่จะเพิ่ม rule ให้)
# =============================================================================
set -Eeuo pipefail

SCRIPT_NAME="$(basename -- "$0" 2>/dev/null || echo install-zabbix-agent2.sh)"
REPO_BASE="${ZBX_REPO_BASE:-https://repo.zabbix.com/zabbix}"
AGENT_CONF="/etc/zabbix/zabbix_agent2.conf"
HOSTNAME_ITEM="system.hostname"                       # fix ไว้ตามที่กำหนด
AGENT_PLUGINS=(zabbix-agent2-plugin-mongodb zabbix-agent2-plugin-mssql zabbix-agent2-plugin-postgresql)
FIREWALL="${FIREWALL:-auto}"

ASSUME_YES=0
HAVE_TTY=0
WORKDIR=""
DET_ID=""
DET_VER=""
RELEASE_DEB=""
RELEASE_URL=""
NET_CHECK=""
NET_TARGET=""
INSTALLED_PLUGINS=()
SKIPPED_PLUGINS=()
FW_RESULT=""

if [[ -t 2 ]]; then
  C_R=$'\e[31m'; C_G=$'\e[32m'; C_Y=$'\e[33m'; C_B=$'\e[36m'; C_0=$'\e[0m'
else
  C_R=""; C_G=""; C_Y=""; C_B=""; C_0=""
fi

# ---------------------------------------------------------------- helpers (ใช้ร่วมกับ script ของ proxy)
info() { printf '%s[INFO]%s %s\n' "$C_B" "$C_0" "$*" >&2; }

ok()   { printf '%s[ OK ]%s %s\n' "$C_G" "$C_0" "$*" >&2; }

warn() { printf '%s[WARN]%s %s\n' "$C_Y" "$C_0" "$*" >&2; }

err()  { printf '%s[FAIL]%s %s\n' "$C_R" "$C_0" "$*" >&2; }

die()  { err "$*"; exit 1; }

init_tty() {
  if [[ -t 0 ]]; then
    exec 3<&0; HAVE_TTY=1
  elif ( : </dev/tty ) 2>/dev/null; then
    exec 3</dev/tty; HAVE_TTY=1
  fi
}

# ask VAR "คำถาม" [default]   — ข้ามถ้า VAR ถูกตั้งมาแล้ว (env)
ask() {
  local var="$1" prompt="$2" def="${3-}" ans
  if [[ -n "${!var-}" ]]; then return 0; fi
  if (( ASSUME_YES )); then
    [[ -n "$def" ]] || die "ต้องระบุ $var (ผ่าน env) เมื่อใช้ --yes"
    printf -v "$var" '%s' "$def"; return 0
  fi
  while :; do
    read -r -u 3 -p "${prompt}${def:+ [$def]}: " ans || die "อ่านค่าจาก terminal ไม่ได้"
    ans="${ans:-$def}"
    if [[ -n "$ans" ]]; then break; fi
    warn "ต้องกรอกค่า"
  done
  printf -v "$var" '%s' "$ans"
}

# confirm "คำถาม" y|n  — คืน 0 = yes
confirm() {
  local q="$1" def="${2:-n}" ans hint="[y/N]"
  if [[ "$def" == y ]]; then hint="[Y/n]"; fi
  if (( ASSUME_YES )); then [[ "$def" == y ]]; return; fi
  while :; do
    read -r -u 3 -p "$q $hint " ans || die "อ่านค่าจาก terminal ไม่ได้"
    ans="${ans:-$def}"
    case "${ans,,}" in
      y|yes) return 0 ;;
      n|no)  return 1 ;;
    esac
  done
}

# choose VAR "หัวข้อ" default_value "value|label" ...
choose() {
  local var="$1" title="$2" def="$3"; shift 3
  local -a vals=() labels=()
  local o i defidx=1 ans mark
  for o in "$@"; do vals+=("${o%%|*}"); labels+=("${o#*|}"); done

  if [[ -n "${!var-}" ]]; then
    for o in "${vals[@]}"; do
      if [[ "$o" == "${!var}" ]]; then return 0; fi
    done
    die "$var='${!var}' ไม่อยู่ในตัวเลือก (${vals[*]})"
  fi

  for i in "${!vals[@]}"; do
    if [[ "${vals[$i]}" == "$def" ]]; then defidx=$((i + 1)); fi
  done
  if (( ASSUME_YES )); then
    printf -v "$var" '%s' "${vals[$((defidx - 1))]}"; return 0
  fi

  printf '\n%s\n' "$title" >&2
  for i in "${!vals[@]}"; do
    mark=""
    if (( i + 1 == defidx )); then mark="  (default)"; fi
    printf '  %d) %s%s\n' $((i + 1)) "${labels[$i]}" "$mark" >&2
  done
  while :; do
    read -r -u 3 -p "เลือก [${defidx}]: " ans || die "อ่านค่าจาก terminal ไม่ได้"
    ans="${ans:-$defidx}"
    if [[ "$ans" =~ ^[0-9]+$ ]] && (( ans >= 1 && ans <= ${#vals[@]} )); then
      printf -v "$var" '%s' "${vals[$((ans - 1))]}"; return 0
    fi
    for o in "${vals[@]}"; do
      if [[ "$o" == "$ans" ]]; then printf -v "$var" '%s' "$o"; return 0; fi
    done
    warn "ตัวเลือกไม่ถูกต้อง"
  done
}

apt_install() { DEBIAN_FRONTEND=noninteractive apt-get install -y -q "$@"; }

pkg_installed() {
  dpkg-query -W -f='${Status}' "$1" 2>/dev/null | grep -q 'install ok installed'
}

http_get() { curl -fsSL --max-time "${2:-30}" --retry 2 "$1"; }

http_ok()  { curl -fsSL --max-time 20 -o /dev/null "$1" 2>/dev/null; }

# รายการ Zabbix version ทั้งหมดใน repo (>= 6.0)
list_zbx_versions() {
  http_get "$REPO_BASE/" 20 \
    | grep -oE 'href="[^"]*"' \
    | grep -oE '[0-9]+\.[0-9]+/"$' \
    | grep -oE '^[0-9]+\.[0-9]+' \
    | sort -V -u \
    | awk -F. '$1 >= 6'
}

# URL ของ pool/zabbix-release ที่มีอยู่จริง (รองรับทั้ง layout เก่า /VER/distro และใหม่ /VER/release/distro)
repo_pool_url() {
  local zv="$1" d="$2" u
  for u in "$REPO_BASE/$zv/release/$d/pool/main/z/zabbix-release/" \
           "$REPO_BASE/$zv/$d/pool/main/z/zabbix-release/"; do
    if http_ok "$u"; then printf '%s\n' "$u"; return 0; fi
  done
  return 1
}

# ชื่อไฟล์ *_all.deb ใน directory index (decode %2B -> +)
list_release_debs() {
  http_get "$1" 30 \
    | grep -oE 'href="[^"]*_all\.deb"' \
    | sed -E 's/^href="//; s/"$//; s#.*/##; s/%2[Bb]/+/g' \
    | sort -u
}

# stdin = รายชื่อไฟล์, $1 = distro -> รายการ OS version ที่มี
os_versions_from_debs() {
  sed -nE "s/.*\\+${1}([0-9]+(\\.[0-9]+)?)_all\\.deb\$/\\1/p" | sort -V -u
}

# stdin = รายชื่อไฟล์; args: ZV DISTRO OSVER -> ชื่อไฟล์ที่ควรใช้
pick_release_deb() {
  local zv="$1" suffix="+$2$3_all.deb" files f
  files="$(grep -F -- "$suffix" || true)"
  for f in "zabbix-release_latest_${zv}${suffix}" "zabbix-release_latest${suffix}"; do
    if grep -qxF -- "$f" <<<"$files"; then printf '%s\n' "$f"; return 0; fi
  done
  f="$(grep -E '^zabbix-release_[0-9]' <<<"$files" | sort -V | tail -n 1 || true)"
  if [[ -n "$f" ]]; then printf '%s\n' "$f"; return 0; fi
  return 1
}

# version ล่าสุดของ package ที่มาจาก repo.zabbix.com
pick_pkg_version() {
  apt-cache madison "$1" 2>/dev/null \
    | awk -F'|' '/repo\.zabbix\.com/ { gsub(/^ +| +$/, "", $2); print $2 }' \
    | sort -Vr | head -n 1 || true
}

# set_conf KEY VALUE [FILE] — แทนที่บรรทัด KEY= (ถ้าไม่มีให้แทรกต่อจาก "# KEY=" หรือต่อท้ายไฟล์)
set_conf() {
  local key="$1" val="$2" file="${3:-$AGENT_CONF}"
  KEY="$key" VAL="$val" awk '
    BEGIN { k = ENVIRON["KEY"]; v = ENVIRON["VAL"]; done = 0 }
    {
      if ($0 ~ ("^" k "=")) {
        if (!done) { print k "=" v; done = 1 }
        next
      }
      print
      if (!done && $0 ~ ("^#[ ]*" k "=")) { print k "=" v; done = 1 }
    }
    END { if (!done) print k "=" v }
  ' "$file" > "$file.tmp.$$"
  cat "$file.tmp.$$" > "$file"      # คงสิทธิ์/owner เดิมของไฟล์
  rm -f "$file.tmp.$$"
}

detect_os() {
  [[ -r /etc/os-release ]] || die "ไม่พบ /etc/os-release"
  DET_ID="$(. /etc/os-release; printf '%s' "${ID:-}")"
  DET_VER="$(. /etc/os-release; printf '%s' "${VERSION_ID:-}")"
  if [[ "$DET_ID" != ubuntu && "$DET_ID" != debian ]]; then
    warn "OS ที่ตรวจพบคือ '$DET_ID' — script นี้รองรับ Ubuntu/Debian เท่านั้น (ยังเลือกเองได้ แต่อาจไม่ทำงาน)"
  fi
}

select_zabbix_version() {
  if [[ -n "${ZBX_VERSION:-}" ]]; then
    [[ "$ZBX_VERSION" =~ ^[0-9]+\.[0-9]+$ ]] || die "ZBX_VERSION ต้องเป็นรูปแบบ X.Y เช่น 7.0"
    return 0
  fi
  if (( ASSUME_YES )); then die "โหมด --yes ต้องระบุ ZBX_VERSION (เช่น ZBX_VERSION=7.0)"; fi

  info "กำลังดึงรายการ Zabbix version จาก $REPO_BASE ..."
  local all="" v def="" last_lts="" label
  local -a avail=() opts=()
  if all="$(list_zbx_versions 2>/dev/null)" && [[ -n "$all" ]]; then
    mkdir -p "$WORKDIR/probe"
    for v in $all; do
      ( if u="$(repo_pool_url "$v" "$DISTRO")"; then printf '%s' "$u" > "$WORKDIR/probe/$v"; fi ) &
    done
    wait
    for v in $all; do
      if [[ -s "$WORKDIR/probe/$v" ]]; then avail+=("$v"); fi
    done
  fi

  if (( ${#avail[@]} == 0 )); then
    warn "ดึงรายการ version จาก repo ไม่ได้ (หรือไม่มี version ที่รองรับ $DISTRO) — พิมพ์เอง"
    ask ZBX_VERSION "Zabbix version (เช่น 7.0)" "7.0"
    return 0
  fi

  for v in "${avail[@]}"; do
    label="$v"
    if [[ "${v#*.}" == "0" ]]; then label="$v  (LTS)"; last_lts="$v"; fi
    opts+=("$v|$label")
  done
  opts+=("__other__|พิมพ์ version เอง")
  for v in "${avail[@]}"; do if [[ "$v" == "7.0" ]]; then def="7.0"; fi; done
  if [[ -z "$def" ]]; then def="${last_lts:-${avail[-1]}}"; fi

  warn "Agent ควรเป็น version เดียวกับ Zabbix Server หรือเก่ากว่า (Agent ใหม่กว่า Server ไม่รองรับ) — เช็กก่อนเลือก"
  choose ZBX_VERSION "เลือก Zabbix version" "$def" "${opts[@]}"
  if [[ "$ZBX_VERSION" == "__other__" ]]; then
    ZBX_VERSION=""
    ask ZBX_VERSION "Zabbix version (X.Y)"
    [[ "$ZBX_VERSION" =~ ^[0-9]+\.[0-9]+$ ]] || die "รูปแบบ version ไม่ถูกต้อง: $ZBX_VERSION"
  fi
}

select_release_package() {
  local pool files os_list o def=""
  local -a opts=() oslist_arr=()
  pool="$(repo_pool_url "$ZBX_VERSION" "$DISTRO")" \
    || die "ไม่พบ repo ของ Zabbix $ZBX_VERSION สำหรับ $DISTRO ที่ $REPO_BASE (ตรวจ version/เครือข่าย)"
  files="$(list_release_debs "$pool")" || die "อ่านรายการไฟล์จาก $pool ไม่ได้"
  os_list="$(os_versions_from_debs "$DISTRO" <<<"$files" || true)"
  [[ -n "$os_list" ]] || die "ไม่พบ zabbix-release สำหรับ $DISTRO ใน $pool"

  while read -r o; do
    if [[ -n "$o" ]]; then opts+=("$o|$DISTRO $o"); oslist_arr+=("$o"); fi
  done <<<"$os_list"

  if [[ "$DISTRO" == "$DET_ID" ]]; then
    for o in "${oslist_arr[@]}"; do if [[ "$o" == "$DET_VER" ]]; then def="$o"; fi; done
  fi
  if [[ -z "$def" ]]; then
    def="${oslist_arr[-1]}"
    if [[ "$DISTRO" == "$DET_ID" ]]; then
      warn "Zabbix $ZBX_VERSION ไม่มี package สำหรับ $DISTRO $DET_VER (เครื่องนี้) — ลอง release อื่นที่ใกล้เคียงได้ แต่ไม่รับประกัน"
    fi
  fi
  choose OS_VERSION "เลือก $DISTRO release ที่จะใช้หา Zabbix repository (ควรตรงกับเครื่องนี้: ${DET_ID} ${DET_VER})" "$def" "${opts[@]}"

  RELEASE_DEB="$(pick_release_deb "$ZBX_VERSION" "$DISTRO" "$OS_VERSION" <<<"$files")" \
    || die "ไม่พบไฟล์ zabbix-release สำหรับ $DISTRO $OS_VERSION (Zabbix $ZBX_VERSION)"
  RELEASE_URL="${pool}${RELEASE_DEB}"
}

install_zabbix_repo() {
  local deb="$WORKDIR/$RELEASE_DEB"
  info "ดาวน์โหลด $RELEASE_URL"
  curl -fSL --retry 3 --max-time 120 -o "$deb" "$RELEASE_URL" || die "ดาวน์โหลด zabbix-release ไม่สำเร็จ"
  dpkg --force-confnew -i "$deb"
  info "apt-get update"
  apt-get update -q || warn "apt-get update แจ้งปัญหาบางส่วน — ตรวจ repo ถ้าติดตั้งแพ็กเกจไม่ได้"
}

usage() {
  local self="${BASH_SOURCE[0]:-$0}"
  if [[ -r "$self" ]]; then
    sed -n '2,/^# ====.*$/p' "$self" | sed -e '$d' -e 's/^# \{0,1\}//' >&2
  else
    echo "ใช้: sudo bash install-zabbix-agent2.sh [-y]   (ดูตัวแปร env ในหัวไฟล์ script)" >&2
  fi
}

cleanup() {
  if [[ -n "$WORKDIR" && -d "$WORKDIR" ]]; then rm -rf "$WORKDIR"; fi
}
# shellcheck disable=SC2154
trap 'rc=$?; cleanup; exit "$rc"' EXIT
trap 'err "เกิดข้อผิดพลาดที่บรรทัด $LINENO: $BASH_COMMAND"' ERR

# ================================================================= steps
parse_args() {
  while (( $# )); do
    case "$1" in
      -y|--yes)  ASSUME_YES=1 ;;
      -h|--help) usage; exit 0 ;;
      *) die "ไม่รู้จัก option: $1  (ดู --help)" ;;
    esac
    shift
  done
}

ensure_prereqs() {
  command -v systemctl >/dev/null 2>&1 || die "ไม่พบ systemctl — script นี้ต้องใช้ systemd"
  command -v apt-get   >/dev/null 2>&1 || die "ไม่พบ apt-get"
  local -a need=()
  command -v curl >/dev/null 2>&1 || need+=(curl)
  command -v awk  >/dev/null 2>&1 || need+=(gawk)
  command -v nc   >/dev/null 2>&1 || need+=(netcat-openbsd)
  [[ -e /etc/ssl/certs/ca-certificates.crt ]] || need+=(ca-certificates)
  if (( ${#need[@]} )); then
    info "ติดตั้งเครื่องมือที่จำเป็น: ${need[*]}"
    apt-get update -q
    apt_install "${need[@]}"
  fi
}

# host/port ตัวแรกของรายการ (รองรับ host:port, [ipv6]:port, a,b ; default port ตาม $2)
first_host_port() {
  local first="${1%%[,;]*}" host port="${2:-10051}"
  first="${first// /}"
  if [[ "$first" =~ ^\[(.+)\](:([0-9]+))?$ ]]; then
    host="${BASH_REMATCH[1]}"; port="${BASH_REMATCH[3]:-$port}"
  elif [[ "$first" =~ ^([^:]+):([0-9]+)$ ]]; then
    host="${BASH_REMATCH[1]}"; port="${BASH_REMATCH[2]}"
  else
    host="$first"
  fi
  printf '%s %s\n' "$host" "$port"
}

validate_inputs() {
  local re
  re='^[][A-Za-z0-9._:,;/-]+$'
  [[ "$ZBX_SERVER" =~ $re ]] || die "Server มีอักขระที่ไม่รองรับ (ใช้ได้: ตัวอักษร ตัวเลข . : , ; / -)"
  re='^[][A-Za-z0-9._:,;-]+$'
  [[ "$ZBX_SERVER_ACTIVE" =~ $re ]] || die "ServerActive มีอักขระที่ไม่รองรับ (ห้ามมี / และเว้นวรรค)"
}

collect_settings() {
  local def_distro="ubuntu"
  if [[ "$DET_ID" == debian ]]; then def_distro="debian"; fi

  choose DISTRO "ระบบปฏิบัติการของเครื่องนี้" "$def_distro" "ubuntu|Ubuntu" "debian|Debian"
  select_zabbix_version
  select_release_package

  ask ZBX_SERVER "Server — IP/hostname ของ Zabbix Server (หรือ Proxy) ที่อนุญาตให้ดึงข้อมูล (คั่นหลายตัวด้วย ,)"
  ZBX_SERVER="${ZBX_SERVER// /}"
  ask ZBX_SERVER_ACTIVE "ServerActive — IP/hostname[:port] ที่ agent ส่งข้อมูลไปหา" "${ZBX_SERVER}"
  ZBX_SERVER_ACTIVE="${ZBX_SERVER_ACTIVE// /}"
  validate_inputs
}

confirm_summary() {
  {
    printf '\n%s================ สรุปค่าที่จะติดตั้ง ================%s\n' "$C_B" "$C_0"
    printf '  OS / repo      : %s %s  ->  Zabbix %s\n' "$DISTRO" "$OS_VERSION" "$ZBX_VERSION"
    printf '  repo package   : %s\n' "$RELEASE_URL"
    printf '  Packages       : zabbix-agent2 + %s\n' "${AGENT_PLUGINS[*]#zabbix-agent2-}"
    printf '  Server         : %s\n' "$ZBX_SERVER"
    printf '  ServerActive   : %s\n' "$ZBX_SERVER_ACTIVE"
    printf '  HostnameItem   : %s  (fix)\n' "$HOSTNAME_ITEM"
    printf '  Firewall       : %s (เปิด TCP 10050-10051)\n' "$FIREWALL"
    printf '%s======================================================%s\n\n' "$C_B" "$C_0"
  } >&2
  if [[ "$DISTRO" != "$DET_ID" || "$OS_VERSION" != "$DET_VER" ]]; then
    warn "release ที่เลือก ($DISTRO $OS_VERSION) ไม่ตรงกับเครื่องนี้ ($DET_ID $DET_VER)"
  fi
  confirm "เริ่มติดตั้ง?" y || die "ยกเลิกโดยผู้ใช้"
}

preflight_packages() {
  if pkg_installed zabbix-agent && systemctl is-active --quiet zabbix-agent 2>/dev/null; then
    warn "พบ zabbix-agent (v1) ทำงานอยู่ — ใช้ port 10050 ชนกับ zabbix-agent2"
    die "หยุดและปิด zabbix-agent ก่อน (systemctl disable --now zabbix-agent) แล้วรันใหม่"
  fi
  if pkg_installed zabbix-agent2; then
    local cur
    cur="$(dpkg-query -W -f='${Version}' zabbix-agent2)"
    warn "พบ zabbix-agent2 ติดตั้งอยู่แล้ว (version $cur) — จะอัปเดต/ตั้งค่าซ้ำตาม version ที่เลือก"
    confirm "ดำเนินการต่อ?" y || die "ยกเลิกโดยผู้ใช้"
  fi
}

install_agent_packages() {
  local v p
  v="$(pick_pkg_version zabbix-agent2)"
  [[ -n "$v" ]] || die "ไม่พบ zabbix-agent2 จาก repo.zabbix.com (Zabbix $ZBX_VERSION / $DISTRO $OS_VERSION) — ตรวจผล: apt-cache policy zabbix-agent2"
  info "ติดตั้ง zabbix-agent2=$v"
  apt_install -o Dpkg::Options::=--force-confold "zabbix-agent2=$v"
  [[ -f "$AGENT_CONF" ]] || die "ไม่พบ $AGENT_CONF หลังติดตั้ง"

  for p in "${AGENT_PLUGINS[@]}"; do
    v="$(pick_pkg_version "$p")"
    if [[ -z "$v" ]]; then
      warn "ไม่พบ $p ใน repo (Zabbix $ZBX_VERSION / $DISTRO $OS_VERSION) — ข้าม"
      SKIPPED_PLUGINS+=("$p"); continue
    fi
    info "ติดตั้ง $p=$v"
    if apt_install -o Dpkg::Options::=--force-confold "$p=$v" \
       || apt_install -o Dpkg::Options::=--force-confold "$p"; then
      INSTALLED_PLUGINS+=("$p")
    else
      warn "ติดตั้ง $p ไม่สำเร็จ — ข้าม"; SKIPPED_PLUGINS+=("$p")
    fi
  done
}

configure_agent() {
  local backup
  backup="$AGENT_CONF.bak.$(date +%Y%m%d-%H%M%S)"
  cp -a "$AGENT_CONF" "$backup"
  info "backup config -> $backup"

  set_conf Server       "$ZBX_SERVER"
  set_conf ServerActive "$ZBX_SERVER_ACTIVE"
  set_conf HostnameItem "$HOSTNAME_ITEM"
  # ถ้ามี Hostname= เปิดอยู่ (ค่ามาตรฐานคือ "Zabbix server") agent จะ "ไม่ใช้" HostnameItem -> ต้องปิดบรรทัดนี้
  if grep -qE '^Hostname=' "$AGENT_CONF"; then
    sed -i -E 's/^(Hostname=.*)$/# \1/' "$AGENT_CONF"
    info "ปิดบรรทัด Hostname= เดิม เพื่อให้ HostnameItem=$HOSTNAME_ITEM มีผล"
  fi
  ok "ตั้งค่า $AGENT_CONF แล้ว (Server / ServerActive / HostnameItem)"
}

# IPv4/CIDR ที่ได้จาก Server (แปลง hostname เป็น IP ด้วย getent) — ถ้าแปลงไม่ได้คืนค่า 1
server_sources() {
  local item ips ip
  local -a items=() out=()
  IFS=',;' read -r -a items <<<"$ZBX_SERVER"
  for item in "${items[@]}"; do
    if [[ -z "$item" ]]; then continue; fi
    if [[ "$item" =~ ^[0-9]+(\.[0-9]+){3}(/[0-9]+)?$ ]]; then
      out+=("$item")
    elif ips="$(getent ahostsv4 "$item" 2>/dev/null | awk '{print $1}' | sort -u)" && [[ -n "$ips" ]]; then
      while read -r ip; do out+=("$ip"); done <<<"$ips"
    else
      return 1
    fi
  done
  if (( ${#out[@]} == 0 )); then return 1; fi
  printf '%s\n' "${out[@]}"
}

open_firewall() {
  if [[ "$FIREWALL" == skip ]]; then FW_RESULT="ข้าม (FIREWALL=skip)"; info "$FW_RESULT"; return 0; fi
  local s srcs_out="" mode
  local -a srcs=()
  if srcs_out="$(server_sources)"; then
    mapfile -t srcs <<<"$srcs_out"; mode="จำกัดเฉพาะ ${srcs[*]}"
  else
    mode="ทุก source (แปลง Server เป็น IP ไม่ได้)"
    warn "แปลง Server '$ZBX_SERVER' เป็น IPv4 ไม่ได้ — จะเปิด 10050-10051 ให้ทุก source"
  fi

  if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q '^Status: active'; then
    if (( ${#srcs[@]} )); then
      for s in "${srcs[@]}"; do ufw allow proto tcp from "$s" to any port 10050:10051 comment 'zabbix-agent2' >/dev/null; done
    else
      ufw allow 10050:10051/tcp comment 'zabbix-agent2' >/dev/null
    fi
    FW_RESULT="ufw: เปิด TCP 10050-10051 — $mode"; ok "$FW_RESULT"
  elif command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then
    if (( ${#srcs[@]} )); then
      for s in "${srcs[@]}"; do
        firewall-cmd --permanent --add-rich-rule="rule family=\"ipv4\" source address=\"$s\" port port=\"10050-10051\" protocol=\"tcp\" accept" >/dev/null
      done
    else
      firewall-cmd --permanent --add-port=10050-10051/tcp >/dev/null
    fi
    firewall-cmd --reload >/dev/null
    FW_RESULT="firewalld: เปิด TCP 10050-10051 — $mode"; ok "$FW_RESULT"
  else
    FW_RESULT="ไม่พบ ufw/firewalld ที่เปิดใช้อยู่ — ไม่ได้แก้ firewall ในเครื่อง"
    info "$FW_RESULT"
    warn "ถ้ามี firewall อื่นหรือ Security Group ของ cloud ต้องเปิด TCP 10050 (Server -> agent) และ 10051 เอง"
  fi
}

start_agent() {
  local log=/var/log/zabbix/zabbix_agent2.log host port
  systemctl daemon-reload
  systemctl enable zabbix-agent2 >/dev/null 2>&1 || warn "enable zabbix-agent2 ไม่สำเร็จ"
  systemctl restart zabbix-agent2
  sleep 3
  if ! systemctl is-active --quiet zabbix-agent2; then
    err "zabbix-agent2 ไม่ทำงาน"
    systemctl status zabbix-agent2 --no-pager -l >&2 || true
    if [[ -r "$log" ]]; then tail -n 30 "$log" >&2 || true; fi
    exit 1
  fi
  ok "zabbix-agent2 ทำงานอยู่ (active)"
  systemctl status zabbix-agent2 --no-pager -n 0 2>&1 | sed -n '1,4p' >&2 || true
  if ss -ltn 2>/dev/null | grep -qE '[:.]10050[[:space:]]'; then
    ok "agent listen ที่ TCP 10050"
  else
    warn "ไม่พบ listen ที่ TCP 10050 (ListenPort ถูกเปลี่ยน หรือ agent ยังไม่พร้อม)"
  fi

  # ServerActive: เช็กว่าต่อ port 10051 ได้ไหม
  read -r host port < <(first_host_port "$ZBX_SERVER_ACTIVE" 10051)
  NET_TARGET="$host:$port"
  info "เช็กการเชื่อมต่อไป ServerActive: nc -zv $host $port"
  if nc -zv -w 5 "$host" "$port"; then
    NET_CHECK="ok"; ok "ต่อ $host:$port ได้"
  else
    NET_CHECK="fail"; warn "ต่อ $host:$port ไม่ได้ — ตรวจ DNS/firewall (outbound TCP $port) และฝั่ง Server ต้อง allow IP ของเครื่องนี้"
  fi

  if [[ -r "$log" ]]; then
    info "log ล่าสุด ($log):"
    tail -n 8 "$log" >&2 || true
  fi
}

print_summary() {
  local ver agent_host plugin_txt="-" skipped_txt=""
  ver="$(zabbix_agent2 -V 2>/dev/null | head -n 1 || true)"
  agent_host="$(hostname)"
  if (( ${#INSTALLED_PLUGINS[@]} )); then plugin_txt="${INSTALLED_PLUGINS[*]#zabbix-agent2-plugin-}"; fi
  if (( ${#SKIPPED_PLUGINS[@]} )); then skipped_txt="${SKIPPED_PLUGINS[*]#zabbix-agent2-plugin-}"; fi
  {
    printf '\n%s================ ติดตั้งเสร็จ ================%s\n' "$C_G" "$C_0"
    printf '  %s\n' "${ver:-zabbix_agent2 (ไม่ทราบ version)}"
    printf '  Config        : %s\n' "$AGENT_CONF"
    printf '  Log           : /var/log/zabbix/zabbix_agent2.log\n'
    printf '  Server        : %s\n' "$ZBX_SERVER"
    printf '  ServerActive  : %s\n' "$ZBX_SERVER_ACTIVE"
    printf '  Plugins       : %s\n' "$plugin_txt"
    if [[ -n "$skipped_txt" ]]; then printf '  Plugins (ข้าม) : %s\n' "$skipped_txt"; fi
    printf '  Firewall      : %s\n' "${FW_RESULT:-ไม่ได้ทำ}"
    case "$NET_CHECK" in
      ok)   printf '  ต่อ ServerActive %s : ได้\n' "$NET_TARGET" ;;
      fail) printf '  ต่อ ServerActive %s : ไม่ได้ — ต้องเปิด firewall/allow IP ก่อนข้อมูลจะเข้า\n' "$NET_TARGET" ;;
    esac
    printf '\n  ขั้นตอนถัดไปบน Zabbix Server (Data collection -> Hosts -> Create host)\n'
    printf '    Host name : %s   <- ต้องตรงทุกตัวอักษร (agent หาชื่อจาก HostnameItem=%s)\n' "$agent_host" "$HOSTNAME_ITEM"
    printf '    Interface : Agent  IP เครื่องนี้  port 10050\n'
    printf '\n  ตรวจสอบ : systemctl status zabbix-agent2 ;  tail -f /var/log/zabbix/zabbix_agent2.log\n'
    printf '%s==============================================%s\n' "$C_G" "$C_0"
  } >&2
}

main() {
  parse_args "$@"
  [[ $EUID -eq 0 ]] || die "ต้องรันด้วย root:  sudo $SCRIPT_NAME"
  init_tty
  if (( ! HAVE_TTY && ! ASSUME_YES )); then
    die "ไม่มี terminal สำหรับถามค่า — ใช้ -y ร่วมกับ env เช่น ZBX_VERSION=7.0 ZBX_SERVER=10.0.0.5 (ดู --help)"
  fi
  WORKDIR="$(mktemp -d)"; chmod 700 "$WORKDIR"

  detect_os
  ensure_prereqs
  info "เครื่องนี้: ${DET_ID} ${DET_VER}"

  collect_settings
  confirm_summary
  preflight_packages

  install_zabbix_repo
  install_agent_packages
  configure_agent
  open_firewall
  start_agent
  print_summary
}

# เรียก main เฉพาะตอนรันตรง ๆ หรือผ่าน pipe (ไม่เรียกตอน source ไปทดสอบ)
if [[ -z "${BASH_SOURCE[0]:-}" || "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
elif [[ "${INSTALL_ZBX_TEST:-}" != 1 ]]; then
  echo "อย่ารัน script นี้ด้วย 'source' — ให้รันเป็นไฟล์: sudo bash ${BASH_SOURCE[0]}" >&2
  return 1 2>/dev/null || exit 1
fi
