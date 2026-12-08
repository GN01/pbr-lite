#!/bin/sh
# status.sh -- 只读状态汇总（LuCI 概览页与 CLI 共用的唯一数据源）
#
# 只读四类东西，不改任何东西，任何时候都能跑：
#   1. 导出配置 /var/run/pbr-lite.conf
#   2. 生成的 include 文件（条目数、字节数）
#   3. 内核里的集合、专用子链 pbrlite_prerouting 与命中计数（含 ct mark 快路径统计）
#   4. ip rule / 路由表 / 邻居表 / 多平台硬件加速引擎 / crontab / 备份目录
#
# 用法：
#   status.sh           人类可读
#   status.sh --json    机器可读
set -u

SHARE_DIR=${SHARE_DIR:-/usr/share/pbr-lite}
. "$SHARE_DIR/lib.sh"

JSON=0
for _a in "$@"; do
    case "$_a" in
        --json) JSON=1 ;;
        -h|--help) sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) echo "unknown arg: $_a" >&2; exit 2 ;;
    esac
done

if [ ! -f "$PL_CONF" ]; then
    if [ "$JSON" = '1' ]; then
        printf '{"ok":false,"error":"%s 不存在，先跑 /usr/share/pbr-lite/conf-export.sh"}\n' "$PL_CONF"
    else
        echo "配置未导出：$PL_CONF 不存在，先跑 conf-export.sh" >&2
    fi
    exit 1
fi
# shellcheck disable=SC1090
. "$PL_CONF"
BYPASS_DNS="${BYPASS_DNS:-0}"
BYPASS_OFFLOAD="${BYPASS_OFFLOAD:-1}"
SEND_REDIRECTS="${SEND_REDIRECTS:-0}"
REDIRECT_NUMBER="${REDIRECT_NUMBER:-10000}"
REDIRECT_LOAD="${REDIRECT_LOAD:-0}"
REDIRECT_SILENCE="${REDIRECT_SILENCE:-1}"

# ---------------------------------------------------------------- include 文件
fe=0; ib=0; il=0
if [ -f "$INCLUDE" ]; then
    ib=$(wc -c < "$INCLUDE" | tr -d ' ')
    il=$(wc -l < "$INCLUDE" | tr -d ' ')
fi
if [ -f "$PL_DIRECT_SET" ]; then
    fe=$(wc -l < "$PL_DIRECT_SET" | tr -d ' ')
elif [ -f "$INCLUDE" ]; then
    _blk=$(sed -n "/^add element inet fw4 ${SET_DST} {/,/^}/p" "$INCLUDE" 2>/dev/null)
    [ -n "$_blk" ] && fe=$(( $(printf '%s' "$_blk" | grep -o ',' | wc -l | tr -d ' ') + 1 ))
fi

# ---------------------------------------------------------------- 内核集合
kc=0; kset_ok=0
_sout=$(nft list set inet fw4 "$SET_DST" 2>/dev/null)
if [ -n "$_sout" ]; then
    kset_ok=1
    if printf '%s' "$_sout" | grep -q 'elements = {'; then
        kc=$(printf '%s' "$_sout" | grep -o ',' | wc -l | tr -d ' ')
        kc=$(( ${kc:-0} + 1 ))
    fi
fi

# ---------------------------------------------------------------- 规则与计数
_mch=$(nft list chain inet fw4 mangle_prerouting 2>/dev/null)
_pch=$(nft list chain inet fw4 "$PL_CHAIN" 2>/dev/null)
_jmp=0
[ -n "$_mch" ] && _jmp=$(printf '%s' "$_mch" | grep -c "jump $PL_CHAIN" 2>/dev/null || true)
_jmp=${_jmp:-0}

rl=0
if [ "$_jmp" -ge 1 ] && [ -n "$_pch" ]; then
    # 统计子链内核心动作规则数（打标 + 兜底；启用且开兜底时为 4，关兜底时为 2）
    rl=$(printf '%s' "$_pch" | grep -cE 'meta mark set|ether saddr .* drop' 2>/dev/null || true)
fi
rl=${rl:-0}

# 命中计数：汇总子链内代理打标（含 ct mark 快路径 + 首包）、直连态 ct mark 快路径、兜底 drop
set -- $(printf '%s' "$_pch" | awk '
    /meta mark set/ || (/ether saddr/ && /drop/) || (/ct mark &/ && /return/ && !/meta mark set/ && !/ether saddr/) {
        p = 0; b = 0
        for (i = 1; i <= NF; i++) {
            if ($i == "packets") p = $(i + 1) + 0
            if ($i == "bytes")   b = $(i + 1) + 0
        }
        if (/ether saddr/ && /drop/) {
            gp += p; gb += b
        } else if (/meta mark set/) {
            mp += p; mb += b
            if (/ct mark &/ && !/ct mark set/) { fp += p; fb += b }
        } else if (/ct mark &/ && /return/) {
            dp += p; db += b
        }
    }
    END { printf "%d %d %d %d %d %d %d %d\n", mp + 0, mb + 0, fp + 0, fb + 0, dp + 0, db + 0, gp + 0, gb + 0 }')
mark_pk=${1:-0}; mark_by=${2:-0}
fast_pk=${3:-0}; fast_by=${4:-0}
dfast_pk=${5:-0}; dfast_by=${6:-0}
guard_pk=${7:-0}; guard_by=${8:-0}

_ssrc=$(nft list set inet fw4 "$SET_SRC" 2>/dev/null)
src_hash=0
[ -n "$_ssrc" ] && ! printf '%s' "$_ssrc" | grep -q 'flags interval' && src_hash=1

# ---------------------------------------------------------------- 路由层
_rule=$(ip -4 rule show 2>/dev/null | awk -v p="$PREF" '$1 == p":"')
_rdef=$(ip -4 route show table "$TABLE_ID" 2>/dev/null | awk '/^default/ { print; exit }')
route_ok=0
[ -n "$_rdef" ] && route_ok=1
rule_ok=0
[ -n "$_rule" ] && rule_ok=1

# ---------------------------------------------------------------- 邻居（旁路由）
_neigh=$(ip -4 neigh show "$NEXT_HOP" 2>/dev/null | head -1)
n_mac=$(printf '%s' "$_neigh" | awk '{ for (i = 1; i < NF; i++) if ($i == "lladdr") { print $(i + 1); exit } }')
n_state=$(printf '%s' "$_neigh" | awk '{ if (NF) print $NF }')
n_match=0
[ -n "$n_mac" ] && [ "$n_mac" = "$DAE_MAC" ] && n_match=1

# ---------------------------------------------------------------- cron / 服务
_cron=$(crontab -l 2>/dev/null | grep 'pbr-lite-update' | grep -v '^#' | head -1)
svc_enabled=0
[ -f /etc/rc.d/S99pbr-lite ] && svc_enabled=1
dcount=0
[ -f "$PL_DIRECT" ] && dcount=$(grep -c . "$PL_DIRECT" 2>/dev/null || true)
dcount=${dcount:-0}

# ---------------------------------------------------------------- 备份槽
_baks=''
if [ -d "$PL_BAKDIR" ]; then
    for _f in $(ls -1t "$PL_BAKDIR"/30-pbr-lite.nft.* 2>/dev/null); do
        _n=$(basename "$_f" | sed 's/^30-pbr-lite\.nft\.//')
        _sz=$(wc -c < "$_f" | tr -d ' ')
        _mt=$(stat -c %Y "$_f" 2>/dev/null || echo 0)
        [ -n "$_baks" ] && _baks="$_baks,"
        _baks="$_baks{\"slot\":\"$_n\",\"bytes\":$_sz,\"mtime\":$_mt}"
    done
fi

consistent=0
[ "$fe" -gt 0 ] && [ "$kc" -eq "$fe" ] && consistent=1

# 多平台硬件加速引擎状态探测
pl_detect_offload
offload="$PL_OFFLOAD"
offload_detail="$PL_OFFLOAD_DETAIL"

# ICMP Redirect 累计发出数
out_redirects=$(awk '/^Icmp:/{if(NR==p+1){for(i=1;i<=NF;i++) if(h[i]=="OutRedirects") print $i+0} else {p=NR; split($0,h)}}' /proc/net/snmp 2>/dev/null)
out_redirects=${out_redirects:-0}

# ---------------------------------------------------------------- 输出
if [ "$JSON" = '1' ]; then
    printf '{"ok":true,"ts":%s,"version":"%s",' "$(pl_now)" "$PL_VERSION"
    printf '"config":{"enabled":%s,"guard":%s,"src_addrs":"%s","bypass_dns_redirect":%s,"dae_mac":"%s","next_hop":"%s","lan_dev":"%s",' \
        "${ENABLED:-0}" "${GUARD:-0}" "$(pl_jesc "$SRC_ADDRS")" "${BYPASS_DNS:-0}" "$(pl_jesc "${DAE_MAC:-}")" \
        "$(pl_jesc "$NEXT_HOP")" "$(pl_jesc "$LAN_DEV")"
    printf '"mark_value":"%s","mark_keep_mask":"%s","mark_match_mask":"%s",' \
        "$MARK_VALUE" "$MARK_MASK" "$MATCH_MASK"
    printf '"table_id":"%s","table_name":"%s","pref":"%s","bypass_offload":%s,"send_redirects":%s,"redirect_number":%s,"redirect_load":%s,"redirect_silence":%s,' \
        "$TABLE_ID" "$TABLE_NAME" "$PREF" "${BYPASS_OFFLOAD:-1}" "${SEND_REDIRECTS:-0}" "${REDIRECT_NUMBER:-10000}" "${REDIRECT_LOAD:-0}" "${REDIRECT_SILENCE:-1}"
    printf '"src_url":"%s","min_entries":%s,"max_drift":%s,"direct_entries":%s,' \
        "$(pl_jesc "$SRC_URL")" "${MIN_ENTRIES:-0}" "${MAX_DRIFT:-0}" "$dcount"
    printf '"set_src":"%s","set_dst":"%s"},' "$SET_SRC" "$SET_DST"
    printf '"runtime":{"include_exists":%s,"include_bytes":%s,"include_lines":%s,"file_entries":%s,' \
        "$([ -f "$INCLUDE" ] && echo 1 || echo 0)" "$ib" "$il" "$fe"
    printf '"set_loaded":%s,"kernel_entries":%s,"consistent":%s,"rules":%s,"jump_ok":%s,"src_hash":%s,' \
        "$kset_ok" "$kc" "$consistent" "$rl" "$([ "$_jmp" -ge 1 ] && echo 1 || echo 0)" "$src_hash"
    printf '"rule_ok":%s,"route_ok":%s,"offload":"%s","offload_detail":"%s","out_redirects":%s},' \
        "$rule_ok" "$route_ok" "$(pl_jesc "$offload")" "$(pl_jesc "$offload_detail")" "$out_redirects"
    printf '"counters":{"mark_packets":%s,"mark_bytes":%s,"fast_packets":%s,"fast_bytes":%s,"direct_fast_packets":%s,"direct_fast_bytes":%s,"guard_packets":%s,"guard_bytes":%s},' \
        "$mark_pk" "$mark_by" "$fast_pk" "$fast_by" "$dfast_pk" "$dfast_by" "$guard_pk" "$guard_by"
    printf '"route":{"rule":"%s","default":"%s"},' \
        "$(pl_jesc "$_rule")" "$(pl_jesc "$_rdef")"
    printf '"neigh":{"mac":"%s","state":"%s","match":%s},' \
        "$(pl_jesc "$n_mac")" "$(pl_jesc "$n_state")" "$n_match"
    printf '"cron":{"installed":%s,"line":"%s","service_enabled":%s},' \
        "$([ -n "$_cron" ] && echo 1 || echo 0)" "$(pl_jesc "$_cron")" "$svc_enabled"
    printf '"backups":[%s]}\n' "$_baks"
    exit 0
fi

# 人类可读
echo "pbr-lite $PL_VERSION"
echo "  开关        : enabled=$ENABLED guard=$GUARD bypass_offload=$BYPASS_OFFLOAD bypass_dns=$BYPASS_DNS send_redirects=$SEND_REDIRECTS  开机自启=$svc_enabled"
echo "  源地址      : $SRC_ADDRS"
echo "  旁路由      : $NEXT_HOP ($DAE_MAC) via $LAN_DEV"
echo "  数据一致性  : 直连集合 文件 $fe 条 / 内核 $kc 条 $([ "$consistent" = '1' ] && echo '✅' || echo '❌')"
echo "  include     : ${ib} 字节 / ${il} 行"
echo "  规则        : 入口跳转 ${_jmp} 条，子链核心规则 ${rl} 条，ip rule $PREF $([ "$rule_ok" = '1' ] && echo 在位 || echo 缺失)"
echo "  选路        : ${_rdef:-表 $TABLE_ID 无 default 路由}"
echo "  加速引擎    : ${offload_detail:-未开启}"
echo "  计数        : 代理打标 ${mark_pk} 包（快路径 ${fast_pk} 包）/ 直连态快路径 ${dfast_pk} 包 / 兜底 ${guard_pk} 包（本次重载以来）"
echo "  旁路由邻居  : ${n_mac:-无表项} ${n_state} $([ "$n_match" = '1' ] && echo '✅ 与配置一致' || echo '⚠️ 与配置不一致')"
echo "  直连白名单  : ${dcount} 条"
echo "  定时更新    : ${_cron:-未安装}"
echo "  备份槽      : $(ls -1 "$PL_BAKDIR" 2>/dev/null | wc -l | tr -d ' ') 份"
[ -f "$PL_STATE" ] && { echo; echo '--- state.json ---'; cat "$PL_STATE"; }
exit 0
