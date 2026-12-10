#!/usr/bin/env bash
# =============================================================================
# install-zabbix-proxy.sh
#
# ติดตั้ง Zabbix Proxy (MariaDB + PSK) บน Ubuntu / Debian
# ค่าด้านล่างนี้ fix ไว้แล้ว ไม่ถาม — ที่เหลือ script จะถามตอนรัน
#
# ค่าที่ fix ไว้
#   PROXY_MODE=active   ZBX_SERVER=stargazer.nipa.cloud   TIMEOUT=4
#   ENCRYPTION=psk      DB_ENGINE=mariadb
#   DB: database=zabbix_proxy (utf8mb4 / utf8mb4_bin)  user='zabbix'@'localhost'  password=password
#       admin ที่ใช้สร้าง DB/user = root (เข้าผ่าน unix socket)
#
# ค่าที่ script จะถาม
#   ระบบปฏิบัติการ (Ubuntu/Debian) / Zabbix version / OS release
#   Proxy hostname / PSK Identity / ตำแหน่งไฟล์ PSK / ยืนยันก่อนเริ่มติดตั้ง
#
# วิธีใช้
#   sudo ./install-zabbix-proxy.sh                  # ถามตามด้านบน
#   sudo ZBX_VERSION=7.0 PROXY_HOSTNAME=proxy-01 ./install-zabbix-proxy.sh -y   # ไม่ถาม (ค่าที่ไม่ระบุใช้ default)
#
# env ที่ตั้งล่วงหน้าได้ (ตั้งแล้วจะไม่ถามข้อนั้น; ใช้ override ค่า fix ได้ด้วย)
#   DISTRO  ZBX_VERSION  OS_VERSION  PROXY_HOSTNAME  PSK_IDENTITY  PSK_FILE
#   ZBX_SERVER  PROXY_MODE  TIMEOUT  ENCRYPTION  DB_ENGINE  DB_PASS  DB_ADMIN_PASS (ถ้า root เข้า socket ไม่ได้)
# =============================================================================
set -Eeuo pipefail

SCRIPT_NAME="$(basename -- "$0" 2>/dev/null || echo install-zabbix-proxy.sh)"
REPO_BASE="${ZBX_REPO_BASE:-https://repo.zabbix.com/zabbix}"
ZBX_CONF="/etc/zabbix/zabbix_proxy.conf"

ASSUME_YES=0
HAVE_TTY=0
WORKDIR=""
MYSQL_BIN=""
MYSQL_ADMIN_ARGS=()
TRUST_FN_RESTORE=""       # ค่าเดิมของ log_bin_trust_function_creators ถ้า script เป็นคนเปลี่ยน
GEN_PASS=0                # 1 = DB_PASS ถูกสุ่มโดย script
DET_ID=""
DET_VER=""
PSK_KEY=""
PUBLIC_IP=""            # IP สาธารณะของเครื่องนี้ (จาก ifconfig.me)
NET_CHECK=""            # ผลเช็ก Zabbix Server: ok | fail | skip
NET_TARGET=""           # host:port ที่เช็ก
RELEASE_DEB=""
RELEASE_URL=""
DB_ADMIN_PASS="${DB_ADMIN_PASS:-}"

# ---- ค่าที่ fix ไว้ (ไม่ถาม; override ได้ด้วย env) ----
: "${PROXY_MODE:=active}"
: "${ZBX_SERVER:=stargazer.nipa.cloud}"
: "${TIMEOUT:=4}"
: "${ENCRYPTION:=psk}"
: "${DB_ENGINE:=mariadb}"
: "${DB_HOST:=localhost}"
: "${DB_NAME:=zabbix_proxy}"
: "${DB_USER:=zabbix}"
: "${DB_USER_HOST:=localhost}"
: "${DB_PASS:=password}"
: "${DB_ADMIN_USER:=root}"

# ---------------------------------------------------------------- output helpers
if [[ -t 2 ]]; then
  C_R=$'\e[31m'; C_G=$'\e[32m'; C_Y=$'\e[33m'; C_B=$'\e[36m'; C_0=$'\e[0m'
else
  C_R=""; C_G=""; C_Y=""; C_B=""; C_0=""
fi
info() { printf '%s[INFO]%s %s\n' "$C_B" "$C_0" "$*" >&2; }
ok()   { printf '%s[ OK ]%s %s\n' "$C_G" "$C_0" "$*" >&2; }
warn() { printf '%s[WARN]%s %s\n' "$C_Y" "$C_0" "$*" >&2; }
err()  { printf '%s[FAIL]%s %s\n' "$C_R" "$C_0" "$*" >&2; }
die()  { err "$*"; exit 1; }

usage() {
  local self="${BASH_SOURCE[0]:-$0}"
  if [[ -r "$self" ]]; then
    sed -n '2,/^# ====.*$/p' "$self" | sed -e '$d' -e 's/^# \{0,1\}//' >&2
  else
    echo "ใช้: sudo bash install-zabbix-proxy.sh [-y]   (ดูตัวแปร env ในหัวไฟล์ script)" >&2
  fi
}

# ---------------------------------------------------------------- cleanup
mysql_admin() { "$MYSQL_BIN" "${MYSQL_ADMIN_ARGS[@]}" "$@"; }

restore_trust_fn() {
  if [[ -n "$TRUST_FN_RESTORE" ]]; then
    if mysql_admin -e "SET GLOBAL log_bin_trust_function_creators = ${TRUST_FN_RESTORE}" >/dev/null 2>&1; then
      info "คืนค่า log_bin_trust_function_creators = ${TRUST_FN_RESTORE} แล้ว"
    else
      warn "คืนค่า log_bin_trust_function_creators ไม่สำเร็จ — ตรวจเองด้วย: SET GLOBAL log_bin_trust_function_creators = ${TRUST_FN_RESTORE};"
    fi
    TRUST_FN_RESTORE=""
  fi
}

cleanup() {
  restore_trust_fn
  if [[ -n "$WORKDIR" && -d "$WORKDIR" ]]; then rm -rf "$WORKDIR"; fi
}
# shellcheck disable=SC2154
trap 'rc=$?; cleanup; exit "$rc"' EXIT
trap 'err "เกิดข้อผิดพลาดที่บรรทัด $LINENO: $BASH_COMMAND"' ERR

# ---------------------------------------------------------------- input helpers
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

# ask_secret VAR "คำถาม" [optional]  — ไม่ echo; optional = ปล่อยว่างได้
ask_secret() {
  local var="$1" prompt="$2" optional="${3-}" ans
  if [[ -n "${!var-}" ]]; then return 0; fi
  if (( ASSUME_YES )); then
    if [[ -n "$optional" ]]; then printf -v "$var" '%s' ""; return 0; fi
    die "ต้องระบุ $var (ผ่าน env) เมื่อใช้ --yes"
  fi
  while :; do
    read -r -s -u 3 -p "${prompt}: " ans || die "อ่านค่าจาก terminal ไม่ได้"
    printf '\n' >&2
    if [[ -n "$ans" || -n "$optional" ]]; then break; fi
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

gen_password() { openssl rand -base64 18 | tr '+/' 'Aa'; }   # 18 bytes -> 24 ตัวอักษร ไม่มี '='

# ---------------------------------------------------------------- apt helpers
apt_install() { DEBIAN_FRONTEND=noninteractive apt-get install -y -q "$@"; }

pkg_installed() {
  dpkg-query -W -f='${Status}' "$1" 2>/dev/null | grep -q 'install ok installed'
}

find_mysql_bin() {
  command -v mysql 2>/dev/null || command -v mariadb 2>/dev/null || true
}

db_server_running() {
  local s
  for s in mysql mariadb mysqld; do
    if systemctl is-active --quiet "$s" 2>/dev/null; then return 0; fi
  done
  return 1
}

# ---------------------------------------------------------------- Zabbix repo helpers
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

find_proxy_schema() {
  local f
  f="$(dpkg -L zabbix-sql-scripts 2>/dev/null | grep -E '/mysql/proxy\.sql(\.gz)?$' | head -n 1 || true)"
  if [[ -z "$f" ]]; then
    f="$(find /usr/share -type f \( -name 'proxy.sql' -o -name 'proxy.sql.gz' \) -path '*mysql*' 2>/dev/null | head -n 1 || true)"
  fi
  [[ -n "$f" ]] || die "ไม่พบไฟล์ schema proxy.sql ของ MySQL (แพ็กเกจ zabbix-sql-scripts)"
  printf '%s\n' "$f"
}

# ---------------------------------------------------------------- config file editor
# set_conf KEY VALUE [FILE] — แทนที่บรรทัด KEY= (ถ้าไม่มีให้แทรกต่อจาก "# KEY=" หรือต่อท้ายไฟล์)
set_conf() {
  local key="$1" val="$2" file="${3:-$ZBX_CONF}"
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

# escape ค่าสำหรับ option file ของ mysql client (อยู่ใน "...")
cnf_escape() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'; }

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

detect_os() {
  [[ -r /etc/os-release ]] || die "ไม่พบ /etc/os-release"
  DET_ID="$(. /etc/os-release; printf '%s' "${ID:-}")"
  DET_VER="$(. /etc/os-release; printf '%s' "${VERSION_ID:-}")"
  if [[ "$DET_ID" != ubuntu && "$DET_ID" != debian ]]; then
    warn "OS ที่ตรวจพบคือ '$DET_ID' — script นี้รองรับ Ubuntu/Debian เท่านั้น (ยังเลือกเองได้ แต่อาจไม่ทำงาน)"
  fi
}

ensure_prereqs() {
  command -v systemctl >/dev/null 2>&1 || die "ไม่พบ systemctl — script นี้ต้องใช้ systemd"
  command -v apt-get   >/dev/null 2>&1 || die "ไม่พบ apt-get"
  local -a need=()
  command -v curl    >/dev/null 2>&1 || need+=(curl)
  command -v openssl >/dev/null 2>&1 || need+=(openssl)
  command -v awk     >/dev/null 2>&1 || need+=(gawk)
  command -v nc      >/dev/null 2>&1 || need+=(netcat-openbsd)
  [[ -e /etc/ssl/certs/ca-certificates.crt ]] || need+=(ca-certificates)
  if (( ${#need[@]} )); then
    info "ติดตั้งเครื่องมือที่จำเป็น: ${need[*]}"
    apt-get update -q
    apt_install "${need[@]}"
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

  warn "Proxy ต้องเป็น version ที่ Zabbix Server รองรับ (ปกติ major.minor เดียวกับ Server) — เช็กก่อนเลือก"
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

validate_inputs() {
  local re
  re='^[A-Za-z0-9_]+$'
  [[ "$DB_NAME" =~ $re ]] || die "DB_NAME ใช้ได้เฉพาะ A-Z a-z 0-9 _"
  [[ "$DB_USER" =~ $re ]] || die "DB_USER ใช้ได้เฉพาะ A-Z a-z 0-9 _"
  re='^[A-Za-z0-9_.%:-]+$'
  [[ "$DB_USER_HOST" =~ $re ]] || die "DB_USER_HOST มีอักขระที่ไม่รองรับ"
  re='^[A-Za-z0-9._ -]+$'
  [[ "$PROXY_HOSTNAME" =~ $re ]] || die "PROXY_HOSTNAME ใช้ได้เฉพาะ A-Z a-z 0-9 . _ - และเว้นวรรค"
  re='^[][A-Za-z0-9._:,;-]+$'
  [[ "$ZBX_SERVER" =~ $re ]] || die "ZBX_SERVER มีอักขระที่ไม่รองรับ"
  re='^[0-9]+$'
  if ! [[ "$TIMEOUT" =~ $re ]] || (( TIMEOUT < 1 || TIMEOUT > 30 )); then die "TIMEOUT ต้องเป็นเลข 1-30"; fi
  if [[ "$DB_PASS" == *"'"* || "$DB_PASS" == *'\'* || "$DB_PASS" == *$'\n'* ]]; then
    die "DB password ห้ามมีอักขระ ' \\ หรือขึ้นบรรทัดใหม่"
  fi
  if [[ "$ENCRYPTION" == psk ]]; then
    [[ -n "$PSK_IDENTITY" && ${#PSK_IDENTITY} -le 128 && "$PSK_IDENTITY" != *$'\n'* ]] \
      || die "PSK_IDENTITY ต้องไม่ว่าง ยาวไม่เกิน 128 ตัวอักษร"
    [[ "$PSK_FILE" == /* ]] || die "PSK_FILE ต้องเป็น absolute path"
  fi
}

collect_settings() {
  local def_distro="ubuntu" def_engine="mysql" client
  if [[ "$DET_ID" == debian ]]; then def_distro="debian"; def_engine="mariadb"; fi

  choose DISTRO "ระบบปฏิบัติการของเครื่องนี้" "$def_distro" "ubuntu|Ubuntu" "debian|Debian"
  select_zabbix_version
  select_release_package

  choose PROXY_MODE "โหมดของ proxy" "active" \
    "active|Active  — proxy เชื่อมต่อออกไปหา Server (ใช้ outbound 10051)" \
    "passive|Passive — Server เชื่อมต่อเข้ามาหา proxy (ต้องเปิด inbound 10051)"
  ask ZBX_SERVER "Zabbix Server (hostname/IP, ใส่ :port ได้)" "stargazer.nipa.cloud"
  ask PROXY_HOSTNAME "Proxy hostname (ต้องตรงกับชื่อ proxy ที่สร้างบน Zabbix Server)" "$(hostname)"
  ask TIMEOUT "Timeout (วินาที 1-30)" "4"

  choose ENCRYPTION "การเข้ารหัสระหว่าง proxy กับ server" "psk" \
    "psk|PSK (แนะนำ)" "none|ไม่เข้ารหัส"
  if [[ "$ENCRYPTION" == psk ]]; then
    ask PSK_IDENTITY "PSK Identity (ต้องตรงกับที่ตั้งบน Zabbix Server)" "PSK_${PROXY_HOSTNAME// /_}"
    ask PSK_FILE "ตำแหน่งไฟล์ PSK" "/etc/zabbix/zabbix_proxy.psk"
  else
    PSK_IDENTITY="${PSK_IDENTITY:-}"; PSK_FILE="${PSK_FILE:-/etc/zabbix/zabbix_proxy.psk}"
  fi

  client="$(find_mysql_bin)"
  if [[ -n "$client" ]] && db_server_running; then def_engine="existing"; fi
  choose DB_ENGINE "ฐานข้อมูลของ proxy" "$def_engine" \
    "mysql|MySQL Server    — ติดตั้งใหม่ด้วย apt (mysql-server)" \
    "mariadb|MariaDB Server — ติดตั้งใหม่ด้วย apt (mariadb-server)" \
    "existing|ใช้ MySQL/MariaDB ที่มีอยู่แล้ว (ในเครื่องหรือ remote) — ไม่ติดตั้งเพิ่ม"

  if [[ "$DB_ENGINE" == existing ]]; then
    ask DB_HOST "DB host" "localhost"
  else
    DB_HOST="${DB_HOST:-localhost}"
  fi
  ask DB_NAME "ชื่อ database" "zabbix_proxy"
  ask DB_USER "ชื่อ DB user" "zabbix"
  local def_uhost="localhost"
  if ! [[ "$DB_HOST" =~ ^(localhost|127\.0\.0\.1|::1)$ ]]; then def_uhost="%"; fi
  ask DB_USER_HOST "Host ส่วนของ MySQL user (ที่ proxy จะเชื่อมมา)" "$def_uhost"
  ask DB_ADMIN_USER "MySQL admin user (ใช้สร้าง DB/user)" "root"

  if [[ -z "${DB_PASS:-}" ]]; then
    if (( ASSUME_YES )); then
      DB_PASS="$(gen_password)"; GEN_PASS=1
    else
      ask_secret DB_PASS "รหัสผ่านของ DB user '$DB_USER' (Enter = สุ่มให้)" optional
      if [[ -z "$DB_PASS" ]]; then DB_PASS="$(gen_password)"; GEN_PASS=1; fi
    fi
  fi

  validate_inputs
}

confirm_summary() {
  {
    printf '\n%s================ สรุปค่าที่จะติดตั้ง ================%s\n' "$C_B" "$C_0"
    printf '  OS / repo       : %s %s  ->  Zabbix %s\n' "$DISTRO" "$OS_VERSION" "$ZBX_VERSION"
    printf '  repo package    : %s\n' "$RELEASE_URL"
    printf '  Proxy           : mode=%s  hostname=%s  timeout=%s\n' "$PROXY_MODE" "$PROXY_HOSTNAME" "$TIMEOUT"
    printf '  Zabbix Server   : %s\n' "$ZBX_SERVER"
    if [[ "$ENCRYPTION" == psk ]]; then
      printf '  Encryption      : PSK  identity=%s  file=%s\n' "$PSK_IDENTITY" "$PSK_FILE"
    else
      printf '  Encryption      : ไม่เข้ารหัส\n'
    fi
    printf '  Database        : engine=%s  host=%s  db=%s  user=%s@%s' "$DB_ENGINE" "$DB_HOST" "$DB_NAME" "$DB_USER" "$DB_USER_HOST"
    if (( GEN_PASS )); then printf '  (password สุ่ม)'; fi
    printf '\n%s======================================================%s\n\n' "$C_B" "$C_0"
  } >&2
  if [[ "$DISTRO" != "$DET_ID" || "$OS_VERSION" != "$DET_VER" ]]; then
    warn "release ที่เลือก ($DISTRO $OS_VERSION) ไม่ตรงกับเครื่องนี้ ($DET_ID $DET_VER)"
  fi
  confirm "เริ่มติดตั้ง?" y || die "ยกเลิกโดยผู้ใช้"
}

# แยก host/port ตัวแรกจาก ZBX_SERVER (รองรับ host:port, [ipv6]:port, a,b)
parse_server_target() {
  local first="${ZBX_SERVER%%[,;]*}" host port=10051
  first="${first// /}"
  if [[ "$first" =~ ^\[(.+)\](:([0-9]+))?$ ]]; then
    host="${BASH_REMATCH[1]}"; port="${BASH_REMATCH[3]:-10051}"
  elif [[ "$first" =~ ^([^:]+):([0-9]+)$ ]]; then
    host="${BASH_REMATCH[1]}"; port="${BASH_REMATCH[2]}"
  else
    host="$first"
  fi
  printf '%s %s\n' "$host" "$port"
}

# เช็กว่าเครื่องนี้ต่อ Zabbix Server ได้ไหม (nc -zv) และดู IP สาธารณะ (curl ifconfig.me)
check_network() {
  local host port ip
  info "เช็ก IP สาธารณะของเครื่องนี้ (curl ifconfig.me)"
  ip="$(curl -fsS --max-time 8 https://ifconfig.me 2>/dev/null || true)"
  ip="${ip//[[:space:]]/}"
  if [[ "$ip" =~ ^[0-9a-fA-F:.]+$ ]]; then
    PUBLIC_IP="$ip"; ok "Proxy address (IP สาธารณะ): $PUBLIC_IP"
  else
    PUBLIC_IP=""; warn "ดู IP สาธารณะจาก ifconfig.me ไม่ได้ (ออก internet ไม่ได้ หรือถูก block)"
  fi

  read -r host port < <(parse_server_target)
  NET_TARGET="$host:$port"
  if [[ "$PROXY_MODE" == passive ]]; then
    NET_CHECK="skip"
    info "โหมด Passive: Server จะเชื่อมเข้ามาที่เครื่องนี้ — ต้องเปิด inbound TCP 10051 จาก $host (ไม่เช็ก outbound)"
    return 0
  fi
  info "เช็กการเชื่อมต่อไป Zabbix Server: nc -zv $host $port"
  local rc=1
  if command -v nc >/dev/null 2>&1; then
    if nc -zv -w 5 "$host" "$port"; then rc=0; fi
  elif timeout 5 bash -c 'exec 3<>/dev/tcp/"$0"/"$1"' "$host" "$port" 2>/dev/null; then
    rc=0
  fi
  if (( rc == 0 )); then
    NET_CHECK="ok";   ok "ต่อ $host:$port ได้"
  else
    NET_CHECK="fail"
    warn "ต่อ $host:$port ไม่ได้ — ตรวจ DNS และ firewall (outbound TCP $port จาก ${PUBLIC_IP:-IP ของเครื่องนี้}) / ฝั่ง Server ต้อง allow IP นี้"
    warn "ติดตั้งต่อได้ แต่ proxy จะยังส่งข้อมูลไป Server ไม่ได้จนกว่าจะต่อได้"
  fi
}

preflight_packages() {
  local other
  for other in zabbix-proxy-pgsql zabbix-proxy-sqlite3; do
    if pkg_installed "$other"; then
      die "พบ $other ติดตั้งอยู่ — ชนกับ zabbix-proxy-mysql กรุณาถอนก่อน (apt remove $other) หรือย้ายข้อมูลเอง"
    fi
  done
  if pkg_installed zabbix-proxy-mysql; then
    local cur
    cur="$(dpkg-query -W -f='${Version}' zabbix-proxy-mysql)"
    warn "พบ zabbix-proxy-mysql ติดตั้งอยู่แล้ว (version $cur) — จะตั้งค่าซ้ำ/อัปเดตตาม version ที่เลือก"
    confirm "ดำเนินการต่อ?" n || die "ยกเลิกโดยผู้ใช้"
  fi
  case "$DB_ENGINE" in
    mysql)   if pkg_installed mariadb-server; then die "พบ mariadb-server ติดตั้งอยู่ — เลือก DB_ENGINE=existing หรือ mariadb"; fi ;;
    mariadb) if pkg_installed mysql-server;   then die "พบ mysql-server ติดตั้งอยู่ — เลือก DB_ENGINE=existing หรือ mysql"; fi ;;
  esac
}

install_zabbix_repo() {
  local deb="$WORKDIR/$RELEASE_DEB"
  info "ดาวน์โหลด $RELEASE_URL"
  curl -fSL --retry 3 --max-time 120 -o "$deb" "$RELEASE_URL" || die "ดาวน์โหลด zabbix-release ไม่สำเร็จ"
  dpkg --force-confnew -i "$deb"
  info "apt-get update"
  apt-get update -q || warn "apt-get update แจ้งปัญหาบางส่วน — ตรวจ repo ถ้าติดตั้งแพ็กเกจไม่ได้"
}

install_db_server() {
  local pkg svc
  case "$DB_ENGINE" in
    mysql)    pkg=mysql-server;   svc=mysql ;;
    mariadb)  pkg=mariadb-server; svc=mariadb ;;
    existing)
      MYSQL_BIN="$(find_mysql_bin)"
      if [[ -z "$MYSQL_BIN" ]]; then
        info "ไม่พบ mysql client — ติดตั้ง client"
        apt_install mysql-client || apt_install mariadb-client
        MYSQL_BIN="$(find_mysql_bin)"
      fi
      [[ -n "$MYSQL_BIN" ]] || die "ติดตั้ง mysql client ไม่สำเร็จ"
      return 0 ;;
  esac
  if pkg_installed "$pkg"; then
    info "$pkg ติดตั้งอยู่แล้ว"
  else
    apt-cache show "$pkg" >/dev/null 2>&1 || die "ไม่พบแพ็กเกจ $pkg ใน apt ของเครื่องนี้ (Debian ไม่มี mysql-server — ใช้ mariadb หรือ existing)"
    info "ติดตั้ง $pkg"
    apt_install "$pkg"
  fi
  systemctl enable --now "$svc"
  MYSQL_BIN="$(find_mysql_bin)"
  [[ -n "$MYSQL_BIN" ]] || die "ไม่พบคำสั่ง mysql/mariadb หลังติดตั้ง"
}

install_zabbix_packages() {
  local v_proxy v_sql
  local -a pkgs=()
  v_proxy="$(pick_pkg_version zabbix-proxy-mysql)"
  v_sql="$(pick_pkg_version zabbix-sql-scripts)"
  [[ -n "$v_proxy" ]] || die "ไม่พบ zabbix-proxy-mysql จาก repo.zabbix.com (Zabbix $ZBX_VERSION / $DISTRO $OS_VERSION) — ตรวจผล: apt-cache policy zabbix-proxy-mysql"
  pkgs+=("zabbix-proxy-mysql=$v_proxy")
  if [[ -n "$v_sql" ]]; then pkgs+=("zabbix-sql-scripts=$v_sql"); else pkgs+=(zabbix-sql-scripts); fi
  info "ติดตั้ง ${pkgs[*]}"
  apt_install -o Dpkg::Options::=--force-confold "${pkgs[@]}"
  systemctl stop zabbix-proxy >/dev/null 2>&1 || true     # ยังไม่ได้ตั้งค่า DB — หยุดไว้ก่อน
  [[ -f "$ZBX_CONF" ]] || die "ไม่พบ $ZBX_CONF หลังติดตั้ง"
}

# ---------------------------------------------------------------- database
setup_db_admin() {
  local i
  MYSQL_ADMIN_ARGS=()
  if [[ "$DB_HOST" =~ ^(localhost|127\.0\.0\.1|::1)$ ]]; then
    # รอ DB ที่เพิ่งติดตั้งให้พร้อม
    for i in $(seq 1 30); do
      if [[ -S /var/run/mysqld/mysqld.sock || -S /run/mysqld/mysqld.sock ]]; then break; fi
      sleep 1
    done
    if "$MYSQL_BIN" --protocol=socket "-u$DB_ADMIN_USER" -e 'SELECT 1' >/dev/null 2>&1; then
      MYSQL_ADMIN_ARGS=(--protocol=socket "-u$DB_ADMIN_USER")
      ok "เข้า MySQL ด้วย $DB_ADMIN_USER ผ่าน unix socket"
      return 0
    fi
  fi
  ask_secret DB_ADMIN_PASS "รหัสผ่านของ MySQL admin '$DB_ADMIN_USER'@'$DB_HOST'"
  ( umask 077
    printf '[client]\nuser=%s\npassword="%s"\nhost=%s\n' \
      "$DB_ADMIN_USER" "$(cnf_escape "$DB_ADMIN_PASS")" "$DB_HOST" > "$WORKDIR/admin.cnf" )
  MYSQL_ADMIN_ARGS=(--defaults-extra-file="$WORKDIR/admin.cnf")
  mysql_admin -e 'SELECT 1' >/dev/null 2>&1 || die "เข้า MySQL ด้วย admin user '$DB_ADMIN_USER'@'$DB_HOST' ไม่ได้ (ตรวจ user/password/host)"
  ok "เข้า MySQL ด้วย $DB_ADMIN_USER@$DB_HOST สำเร็จ"
}

mysql_zbx() { "$MYSQL_BIN" --defaults-extra-file="$WORKDIR/zbx.cnf" --default-character-set=utf8mb4 "$@" "$DB_NAME"; }

write_zbx_cnf() {
  ( umask 077
    printf '[client]\nuser=%s\npassword="%s"\nhost=%s\n' \
      "$DB_USER" "$(cnf_escape "$DB_PASS")" "$DB_HOST" > "$WORKDIR/zbx.cnf" )
}

setup_database() {
  local exists reset=0 tables cur schema
  info "ตั้งค่าฐานข้อมูล '$DB_NAME'"
  setup_db_admin

  mysql_admin <<SQL
CREATE DATABASE IF NOT EXISTS \`${DB_NAME}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
SQL

  exists="$(mysql_admin -N -B -e "SELECT COUNT(*) FROM mysql.user WHERE User='${DB_USER}' AND Host='${DB_USER_HOST}'")"
  if [[ "$exists" != "0" ]]; then
    warn "MySQL user '${DB_USER}'@'${DB_USER_HOST}' มีอยู่แล้ว"
    if confirm "reset password ของ user นี้เป็นค่าที่กำหนดใหม่? (ตอบ n = ใช้ password เดิมที่มีอยู่)" n; then
      reset=1
    elif (( GEN_PASS )); then
      (( ! ASSUME_YES )) || die "user มีอยู่แล้ว — ระบุ DB_PASS เดิมผ่าน env หรือเปลี่ยน DB_USER"
      DB_PASS=""
      ask_secret DB_PASS "รหัสผ่านปัจจุบันของ '${DB_USER}'@'${DB_USER_HOST}'"
      validate_inputs
    fi
  fi

  mysql_admin <<SQL
CREATE USER IF NOT EXISTS '${DB_USER}'@'${DB_USER_HOST}' IDENTIFIED BY '${DB_PASS}';
GRANT ALL PRIVILEGES ON \`${DB_NAME}\`.* TO '${DB_USER}'@'${DB_USER_HOST}';
FLUSH PRIVILEGES;
SQL
  if (( reset )); then
    mysql_admin <<SQL
ALTER USER '${DB_USER}'@'${DB_USER_HOST}' IDENTIFIED BY '${DB_PASS}';
FLUSH PRIVILEGES;
SQL
  fi

  write_zbx_cnf
  mysql_zbx -e 'SELECT 1' >/dev/null 2>&1 \
    || die "login ด้วย '${DB_USER}'@'${DB_HOST}' ไม่ได้ — password ไม่ตรงหรือ host ของ user ไม่ครอบคลุมเครื่องนี้"
  ok "สร้าง/ตรวจสอบ DB และ user สำเร็จ"

  tables="$(mysql_zbx -N -B -e 'SHOW TABLES' | wc -l)"
  if (( tables > 0 )); then
    warn "database '$DB_NAME' มี $tables ตารางอยู่แล้ว"
    confirm "ข้ามการ import schema? (แนะนำ — proxy จะ upgrade schema เองตอน start; ตอบ n เพื่อยกเลิก)" y \
      || die "ยกเลิก — ลบหรือเปลี่ยนชื่อ database '$DB_NAME' เอง แล้วรันใหม่"
    return 0
  fi

  # เปิด log_bin_trust_function_creators ชั่วคราวระหว่าง import (คืนค่าเดิมทีหลัง)
  if cur="$(mysql_admin -N -B -e 'SELECT @@GLOBAL.log_bin_trust_function_creators' 2>/dev/null)" && [[ "$cur" == "0" ]]; then
    if mysql_admin -e 'SET GLOBAL log_bin_trust_function_creators = 1' >/dev/null 2>&1; then
      TRUST_FN_RESTORE=0
    else
      warn "ตั้ง log_bin_trust_function_creators ไม่ได้ (สิทธิ์ไม่พอ) — ถ้า import ล้มเหลวให้ตั้งเอง"
    fi
  fi

  schema="$(find_proxy_schema)"
  info "import schema: $schema"
  if ! { if [[ "$schema" == *.gz ]]; then zcat -- "$schema"; else cat -- "$schema"; fi; } | mysql_zbx; then
    die "import schema ไม่สำเร็จ"
  fi
  restore_trust_fn

  tables="$(mysql_zbx -N -B -e 'SHOW TABLES' | wc -l)"
  (( tables > 0 )) || die "import เสร็จแต่ไม่พบตารางใน '$DB_NAME'"
  ok "import schema สำเร็จ ($tables ตาราง)"
}

# ---------------------------------------------------------------- PSK / config / service
setup_psk() {
  if [[ "$ENCRYPTION" != psk ]]; then return 0; fi
  local regen=1 re='^[0-9a-fA-F]{32,512}$'
  install -d -m 0755 "$(dirname "$PSK_FILE")"
  if [[ -s "$PSK_FILE" ]]; then
    PSK_KEY="$(tr -d '[:space:]' < "$PSK_FILE")"
    if [[ "$PSK_KEY" =~ $re ]]; then
      warn "พบไฟล์ PSK เดิมที่ $PSK_FILE"
      if confirm "ใช้ PSK เดิมต่อ? (ตอบ n = สร้างใหม่ ต้องไปแก้บน Zabbix Server ด้วย)" y; then regen=0; fi
    else
      warn "ไฟล์ $PSK_FILE มีอยู่แต่รูปแบบไม่ใช่ hex 32-512 ตัว — สร้างใหม่"
    fi
  fi
  if (( regen )); then
    ( umask 077; openssl rand -hex 32 > "$PSK_FILE" )
    PSK_KEY="$(tr -d '[:space:]' < "$PSK_FILE")"
    ok "สร้าง PSK ใหม่ (256-bit)"
  fi
  chown zabbix:zabbix "$PSK_FILE"
  chmod 640 "$PSK_FILE"
}

configure_proxy() {
  local backup mode_val=0
  backup="$ZBX_CONF.bak.$(date +%Y%m%d-%H%M%S)"
  cp -a "$ZBX_CONF" "$backup"
  info "backup config -> $backup"
  if [[ "$PROXY_MODE" == passive ]]; then mode_val=1; fi

  set_conf ProxyMode  "$mode_val"
  set_conf Server     "$ZBX_SERVER"
  set_conf Hostname   "$PROXY_HOSTNAME"
  set_conf DBName     "$DB_NAME"
  set_conf DBUser     "$DB_USER"
  set_conf DBPassword "$DB_PASS"
  if ! [[ "$DB_HOST" =~ ^(localhost)$ ]]; then set_conf DBHost "$DB_HOST"; fi
  set_conf Timeout    "$TIMEOUT"

  if [[ "$ENCRYPTION" == psk ]]; then
    set_conf TLSConnect     psk
    set_conf TLSAccept      psk
    set_conf TLSPSKIdentity "$PSK_IDENTITY"
    set_conf TLSPSKFile     "$PSK_FILE"
  else
    set_conf TLSConnect unencrypted
    set_conf TLSAccept  unencrypted
  fi

  chown root:zabbix "$ZBX_CONF"
  chmod 640 "$ZBX_CONF"          # มี DB password อยู่ในไฟล์
  ok "ตั้งค่า $ZBX_CONF แล้ว"
}

start_proxy() {
  local log=/var/log/zabbix/zabbix_proxy.log
  systemctl daemon-reload
  systemctl enable zabbix-proxy >/dev/null 2>&1 || warn "enable zabbix-proxy ไม่สำเร็จ"
  systemctl restart zabbix-proxy
  sleep 5
  if ! systemctl is-active --quiet zabbix-proxy; then
    err "zabbix-proxy ไม่ทำงาน"
    journalctl -u zabbix-proxy -n 30 --no-pager >&2 || true
    if [[ -r "$log" ]]; then tail -n 30 "$log" >&2 || true; fi
    exit 1
  fi
  ok "zabbix-proxy ทำงานอยู่ (active)"
  if [[ -r "$log" ]]; then
    info "log ล่าสุด ($log):"
    tail -n 12 "$log" >&2 || true
    if tail -n 40 "$log" | grep -qiE 'cannot|failed|error|denied'; then
      warn "พบข้อความที่ควรตรวจใน log — ถ้าเป็นเรื่อง 'proxy not found'/'connection' ให้สร้าง proxy บน Zabbix Server ให้เสร็จก่อน แล้วดู log อีกครั้ง"
    fi
  fi
}

print_summary() {
  local ver mode_txt="Active"
  ver="$(zabbix_proxy -V 2>/dev/null | head -n 1 || true)"
  if [[ "$PROXY_MODE" == passive ]]; then mode_txt="Passive"; fi
  {
    printf '\n%s================ ติดตั้งเสร็จ ================%s\n' "$C_G" "$C_0"
    printf '  %s\n' "${ver:-zabbix_proxy (ไม่ทราบ version)}"
    printf '  Config   : %s\n' "$ZBX_CONF"
    printf '  Log      : /var/log/zabbix/zabbix_proxy.log\n'
    printf '  Database : %s @ %s (user %s — password อยู่ใน config)\n\n' "$DB_NAME" "$DB_HOST" "$DB_USER"
    printf '  Proxy address (IP สาธารณะ) : %s\n' "${PUBLIC_IP:-ไม่ทราบ}"
    case "$NET_CHECK" in
      ok)   printf '  ต่อ Zabbix Server %s : ได้ (ตอนก่อนติดตั้ง)\n\n' "$NET_TARGET" ;;
      fail) printf '  ต่อ Zabbix Server %s : ไม่ได้ — ต้องเปิด firewall/allow IP ก่อน proxy จะทำงาน\n\n' "$NET_TARGET" ;;
      *)    printf '\n' ;;
    esac
    printf '  ขั้นตอนถัดไปบน Zabbix Server  (Administration -> Proxies -> Create proxy)\n'
    printf '    Proxy name : %s\n' "$PROXY_HOSTNAME"
    printf '    Mode       : %s\n' "$mode_txt"
    if [[ "$ENCRYPTION" == psk ]]; then
      printf '    Encryption : PSK\n'
      printf '    PSK identity : %s\n' "$PSK_IDENTITY"
      printf '    PSK          : %s\n' "$PSK_KEY"
      printf '    (คีย์เก็บอยู่ที่ %s)\n' "$PSK_FILE"
    fi
    if [[ "$PROXY_MODE" == passive ]]; then
      printf '\n  Firewall : เปิด inbound TCP 10051 จาก Zabbix Server มาที่เครื่องนี้\n'
    else
      printf '\n  Firewall : เครื่องนี้ต้องออก outbound TCP 10051 ไปหา %s ได้\n' "$ZBX_SERVER"
    fi
    printf '\n  ตรวจสอบ : systemctl status zabbix-proxy ;  tail -f /var/log/zabbix/zabbix_proxy.log\n'
    printf '%s==============================================%s\n' "$C_G" "$C_0"
  } >&2
}

main() {
  parse_args "$@"
  [[ $EUID -eq 0 ]] || die "ต้องรันด้วย root:  sudo $SCRIPT_NAME"
  init_tty
  if (( ! HAVE_TTY && ! ASSUME_YES )); then
    die "ไม่มี terminal สำหรับถามค่า — ใช้ -y ร่วมกับ env เช่น ZBX_VERSION=7.0 (ดู --help)"
  fi
  WORKDIR="$(mktemp -d)"; chmod 700 "$WORKDIR"

  detect_os
  ensure_prereqs
  info "เครื่องนี้: ${DET_ID} ${DET_VER}"

  collect_settings
  confirm_summary
  check_network
  preflight_packages

  install_zabbix_repo
  install_db_server
  install_zabbix_packages
  setup_database
  setup_psk
  configure_proxy
  start_proxy
  print_summary
}

# เรียก main เฉพาะตอนรันตรง ๆ (ไม่เรียกตอน source ไปทดสอบ)
if [[ -z "${BASH_SOURCE[0]:-}" || "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
elif [[ "${INSTALL_ZBX_TEST:-}" != 1 ]]; then
  echo "อย่ารัน script นี้ด้วย 'source' — ให้รันเป็นไฟล์: sudo bash ${BASH_SOURCE[0]}" >&2
  return 1 2>/dev/null || exit 1
fi
