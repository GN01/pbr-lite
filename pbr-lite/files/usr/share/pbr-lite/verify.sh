#!/bin/sh
# verify.sh -- pbr-lite 自检：逐项核对「配置 -> 文件 -> 内核 -> 路由 -> 环境」是否首尾一致
#
# 只读，不改任何配置。所有结论来自现场读取，不信任任何缓存。
# 退出码：0 全通过（允许 WARN）  1 有 FAIL
#
# 用法：
#   verify.sh            人读，带颜色，逐项打印
#   verify.sh --json     机器读（LuCI 用），输出 {summary, items}
#   verify.sh --fast     跳过 3 秒兜底差分（界面轮询用）

SHARE_DIR=${SHARE_DIR:-/usr/share/pbr-lite}
. "$SHARE_DIR/lib.sh"

JSON=0; FAST=0
for a in "$@"; do
    case "$a" in
        --json) JSON=1; PL_QUIET=1 ;;
        --fast) FAST=1 ;;
        -h|--help) sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) echo "unknown arg: $a" >&2; exit 2 ;;
    esac
done

"$SHARE_DIR/conf-export.sh" >/dev/null 2>&1
if [ -f "$PL_CONF" ]; then
    . "$PL_CONF"
else
    echo "严重：$PL_CONF 不存在，配置无法读取" >&2
    exit 1
fi
INCLUDE="${INCLUDE:-$PL_INCLUDE}"
BYPASS_DNS="${BYPASS_DNS:-0}"
BYPASS_OFFLOAD="${BYPASS_OFFLOAD:-1}"

PASS=0; WARN=0; FAIL=0
CUR='未分组'
fe=0; kc=0
REC=$(mktemp /tmp/pbr-verify.XXXXXX) || exit 1
trap 'rm -f "$REC"' EXIT INT TERM

_rec() { printf '%s\t%s\t%s\n' "$1" "$2" "$3" >> "$REC"; }
ok()   { PASS=$((PASS+1)); _rec pass "$CUR" "$*"; [ "$JSON" = '1' ] || printf '  \033[32mPASS\033[0m  %s\n' "$*"; }
no()   { FAIL=$((FAIL+1)); _rec fail "$CUR" "$*"; [ "$JSON" = '1' ] || printf '  \033[31mFAIL\033[0m  %s\n' "$*"; }
warn() { WARN=$((WARN+1)); _rec warn "$CUR" "$*"; [ "$JSON" = '1' ] || printf '  \033[33mWARN\033[0m  %s\n' "$*"; }
hdr()  { CUR="$*"; [ "$JSON" = '1' ] || printf '\n[%s]\n' "$*"; }

# ---------------------------------------------------------------- 1. 配置
hdr '1. 配置'
[ -f /etc/config/pbr-lite ] && ok '/etc/config/pbr-lite 存在' || no '/etc/config/pbr-lite 不存在'
[ -f "$PL_CONF" ] && ok "导出配置 $PL_CONF 存在" || no "导出配置 $PL_CONF 不存在（conf-export.sh 失败？）"
for v in SRC_ADDRS DAE_MAC SRC_URL MARK_VALUE MARK_MASK SET_SRC SET_DST NEXT_HOP; do
    eval "_val=\${$v:-}"
    [ -n "$_val" ] && ok "$v=$_val" || no "$v 为空"
done
if [ "${ENABLED:-0}" = '1' ]; then ok '分流已启用'; else warn '分流已关闭（只保留集合，不下发规则）'; fi

# mark 一致性：保留掩码 / 匹配掩码 / 实际 ip rule 三者必须对得上
mv=$(hex2dec "${MARK_VALUE:-0x0}"); mm=$(hex2dec "${MARK_MASK:-0x0}")
mval=$(hex2dec "${MATCH_VALUE:-0x0}"); mmask=$(hex2dec "${MATCH_MASK:-0x0}")
if [ "$mv" = 'ERR' ] || [ "$mm" = 'ERR' ] || [ "$mmask" = 'ERR' ]; then
    no "mark 取值不是合法十六进制"
else
    [ "$(band "$mv" "$mm")" = '0' ] \
        && ok "保留掩码 $MARK_MASK 已清空 $MARK_VALUE 位" \
        || no "保留掩码 $MARK_MASK 会清掉自己置的位，打标永不生效"
    _want=$(awk -v m="$mm" 'BEGIN { printf "%.0f", 4294967295 - m }')
    [ "$(awk -v a="$mmask" -v b="$_want" 'BEGIN{print (a==b)?"1":"0"}')" = '1' ] \
        && ok "匹配掩码 $MATCH_MASK 与保留掩码互补（推导正确）" \
        || no "匹配掩码 $MATCH_MASK 与 $MARK_MASK 不互补"
fi

for f in "$PL_EXCLUDE" "$PL_AWK" "$SHARE_DIR/conf-export.sh"; do
    [ -s "$f" ] && ok "$(basename "$f") 存在" || no "$f 缺失"
done
_xn=$(grep -vcE '^\s*(#|$)' "$PL_EXCLUDE" 2>/dev/null || echo 0)
[ "${_xn:-0}" -ge 10 ] && ok "排除段 $_xn 条（安全边界）" || no "排除段只有 $_xn 条，内网段可能被删"

# ---------------------------------------------------------------- 2. 旧版与 pbr 残留
hdr '2. 旧版与 pbr 残留'
opkg list-installed 2>/dev/null | grep -q '^pbr ' \
    && no 'pbr 包仍装着（会与本模块重复打标）' || ok 'pbr 包已卸载'
_lf=''
for f in /etc/sdwan.conf /usr/sbin/sdwan-list-update /etc/init.d/sdwan-route \
         /etc/hotplug.d/iface/99-sdwan /usr/share/nftables.d/ruleset-post/30-sdwan.nft; do
    [ -e "$f" ] && _lf="$_lf $f"
done
[ -z "$_lf" ] && ok '没有 sdwan 旧版文件残留' || warn "旧版文件还在：$_lf"
[ -f /usr/share/nftables.d/ruleset-post/30-sdwan.nft ] \
    && no '30-sdwan.nft 仍在 ruleset-post（每次 reload 会重复装载旧规则）' \
    || ok '旧 include 已移出 ruleset-post'
_orphan=''
for s in sdwan_src sdwan_notcn pbrlite_notcn; do
    [ "$s" = "$SET_SRC" ] && continue
    [ "$s" = "$SET_DST" ] && continue
    nft list set inet fw4 "$s" >/dev/null 2>&1 && _orphan="$_orphan $s"
done
[ -z "$_orphan" ] && ok '内核里没有旧集合残留' || warn "内核仍残留旧集合：$_orphan（跑一次 pbr-lite-update 或 nft delete set 可清）"

# ---------------------------------------------------------------- 3. 生成的 include
hdr '3. 生成的 include'
if [ -f "$INCLUDE" ]; then
    _lines=$(wc -l < "$INCLUDE" | tr -d ' '); _sz=$(wc -c < "$INCLUDE" | tr -d ' ')
    ok "$(basename "$INCLUDE") 存在（$_lines 行 / $_sz 字节）"
    fe=$(sed -n "/^add element inet fw4 ${SET_DST} {/,/^}/p" "$INCLUDE" 2>/dev/null | grep -o ',' | wc -l | tr -d ' ')
    fe=$(( ${fe:-0} + 1 ))
    [ "$fe" -ge "${MIN_ENTRIES:-1000}" ] && ok "文件里 $fe 条直连 CIDR" || no "文件里只有 $fe 条直连 CIDR（下限 ${MIN_ENTRIES:-1000}）"
    grep -qE '生成于|Generated at|generated_at' "$INCLUDE" \
        && warn '文件里带时间戳，会让 cmp 永远判定「有变化」而每天 reload' \
        || ok '文件里没有时间戳（内容稳定）'
    grep -q "^# 源 sha256: [0-9a-f]\{64\}" "$INCLUDE" \
        && ok '头部带源 sha256（可追溯是哪份列表生成的）' \
        || warn '头部缺源 sha256'
else
    no "$INCLUDE 不存在（分流规则根本没装载）"
fi

# ---------------------------------------------------------------- 4. 内核装载
hdr '4. 内核装载'
mch=$(nft list chain inet fw4 mangle_prerouting 2>/dev/null)
[ -n "$mch" ] && ok 'mangle_prerouting 链存在' || no 'mangle_prerouting 不存在（fw4 没起来）'

pch=$(nft list chain inet fw4 "$PL_CHAIN" 2>/dev/null)
[ -n "$pch" ] && ok "专用子链 $PL_CHAIN 存在" || no "专用子链 $PL_CHAIN 不存在（请重跑 pbr-lite-update）"

# 集合内容只 dump 一次
_sd=$(nft list set inet fw4 "$SET_DST" 2>/dev/null)
[ -n "$_sd" ] && ok "集合 $SET_DST 已装载" || no "集合 $SET_DST 不存在"
_ss=$(nft list set inet fw4 "$SET_SRC" 2>/dev/null)
if [ -n "$_ss" ]; then
    if pl_src_needs_interval "$SRC_ADDRS"; then
        ok "集合 $SET_SRC 已装载（CIDR 区间模式）"
    elif printf '%s' "$_ss" | grep -q 'flags interval'; then
        warn "集合 $SET_SRC 仍为 interval 红黑树（可重跑 pbr-lite-update --force 升级为 O(1) 哈希表）"
    else
        ok "集合 $SET_SRC 已装载（O(1) 哈希模式）"
    fi
else
    no "集合 $SET_SRC 不存在"
fi

kc=$(printf '%s' "$_sd" | grep -o ',' | wc -l | tr -d ' ')
kc=$(( ${kc:-0} + 1 ))
if [ "$kc" -eq "$fe" ] && [ "$kc" -ge "${MIN_ENTRIES:-1000}" ]; then
    ok "内核 $kc 条 == 文件 $fe 条（精确比对通过）"
elif [ "$kc" -ge 1000 ]; then
    no "内核 $kc 条 != 文件 $fe 条（集合没刷新成功，或装载不全）"
else
    no "内核集合只有 $kc 条（应为数千条）"
fi

_jmp=$(printf '%s' "$mch" | grep -c "jump $PL_CHAIN" || true)
_drl=$(printf '%s' "$pch" | grep -c "@$SET_DST" || true)
_mrl=$(printf '%s' "$pch" | grep -c "meta mark set" || true)
if [ "${ENABLED:-0}" = '1' ]; then
    if [ "${_jmp:-0}" -ge 1 ]; then
        if printf '%s' "$mch" | grep -q "meta nfproto ipv4.*jump $PL_CHAIN"; then
            ok "mangle_prerouting 已挂载 jump $PL_CHAIN（iifname $LAN_DEV, ipv4）"
        else
            no "mangle_prerouting 入口缺少 meta nfproto ipv4 限定（IPv6 会穿透打标）"
        fi
    else
        no "mangle_prerouting 未跳转到 $PL_CHAIN（分流未生效）"
    fi
    printf '%s' "$pch" | grep -q "ip saddr != @$SET_SRC return" \
        && ok "源地址限定在 @$SET_SRC（非分流设备 O(1) 返回）" || no "子链缺少源地址限定"
    printf '%s' "$pch" | grep -q "ct mark &" \
        && ok 'ct mark 首包缓存快路径在位' || warn '未看到 ct mark 快路径规则'
    _dm=$(pl_direct_mark "$MARK_VALUE" "$MARK_MASK" 2>/dev/null || true)
    if [ -n "$_dm" ]; then
        printf '%s' "$pch" | grep -qE "ct mark & .*0x0*$(printf '%s' "$_dm" | sed 's/^0x0*//').*return" \
            && ok "直连态 ct mark 快路径在位（$_dm，未卸载国内 UDP 免查直连大集合）" \
            || warn "未看到直连态 ct mark 快路径（可重跑 pbr-lite-update --force 启用）"
    fi
    [ "${_drl:-0}" -ge 1 ] && ok "直连集合 @$SET_DST 放行规则在位" \
        || no "子链未引用 @$SET_DST（直连放行失效）"
    [ "${_mrl:-0}" -ge 2 ] && ok "打标规则在位（快路径 + 首包共 ${_mrl} 条）" \
        || no "打标规则不完整（仅 ${_mrl:-0} 条，期望 2 条）"
    printf '%s' "$pch" | grep -qE "0x0*$(printf '%s' "$MARK_VALUE" | sed 's/^0x0*//')" \
        && ok "打标值 $MARK_VALUE 正确" || warn "没在规则里看到 $MARK_VALUE"

    if [ "$BYPASS_OFFLOAD" = '1' ]; then
        nft list chain inet fw4 forward 2>/dev/null | grep -q 'ct mark .*pbr-lite: bypass flow offload' \
            && ok '策略流跳过 flow offload 规则在位（ct mark 双向拦截，不影响直连与旁路由出站加速）' \
            || warn '已启用 bypass_offload 但 forward 链未见 ct mark 跳过规则'
    fi
    if [ "$BYPASS_DNS" = '1' ]; then
        if nft list chain inet fw4 dstnat 2>/dev/null | grep -q 'jump dstnat_lan'; then
            nft list chain inet fw4 dstnat_lan 2>/dev/null | grep -q 'pbr-lite: bypass dns redirect' \
                && ok '分流设备绕过主路由 DNS 劫持规则在位（dstnat 已挂载 dstnat_lan）' \
                || warn '已启用 bypass_dns_redirect 但 dstnat_lan 未见绕过规则'
        else
            ok 'dstnat 未挂载 dstnat_lan（系统未开 LAN 端口/DNS 劫持，绕过规则已安全待机）'
        fi
    fi
else
    [ "${_jmp:-0}" -eq 0 ] && [ "${_mrl:-0}" -eq 0 ] && ok '已关闭分流：内核里没有挂载打标规则' \
        || no "声明关闭，但内核仍有跳转(${_jmp})或打标规则(${_mrl})"
fi

# 兜底规则
if [ "${ENABLED:-0}" = '1' ] && [ "${GUARD:-0}" = '1' ]; then
    _gl=$(printf '%s\n' "$pch" | grep -c 'ether saddr .* drop' || true)
    if [ "${_gl:-0}" -ge 2 ]; then
        ok "循环兜底 drop 规则在位（快路径 + 首包共 ${_gl} 条）"
        _mac=$(printf '%s\n' "$pch" | grep 'ether saddr' | grep 'drop' | head -1 | grep -oE 'ether saddr [0-9a-f:]+' | awk '{print $3}')
        _real=$(ip neigh show "$NEXT_HOP" 2>/dev/null | grep -o 'lladdr [0-9a-f:]*' | awk '{print $2}')
        if [ -n "$_real" ] && [ "$_mac" != "$_real" ]; then
            no "兜底 MAC $_mac 与 $NEXT_HOP 实际 $_real 不一致（换过网卡？改 dae.mac）"
        elif [ -n "$_real" ]; then
            ok "兜底 MAC 与实际一致（$_mac）"
        else
            warn "$NEXT_HOP 的 neigh 表项不存在，无法核对兜底 MAC"
        fi
        if [ "$FAST" = '0' ]; then
            _sum_guard() {
                nft list chain inet fw4 "$PL_CHAIN" 2>/dev/null | awk '
                    /ether saddr/ && /drop/ {
                        for (i = 1; i <= NF; i++) if ($i == "packets") s += $(i+1)
                    }
                    END { printf "%d\n", s + 0 }'
            }
            _p1=$(_sum_guard)
            sleep 3
            _p2=$(_sum_guard)
            _d=$(( ${_p2:-0} - ${_p1:-0} ))
            if [ "$_d" -gt 5 ] 2>/dev/null; then
                no "3 秒内兜底丢了 $_d 个包（累计 ${_p2}）→ 旁路由在把包原样转回来"
            elif [ "${_p2:-0}" -gt 0 ] 2>/dev/null; then
                ok "兜底累计 ${_p2}，3 秒新增 $_d（静态属历史残留）"
            else
                ok '兜底零命中'
            fi
        fi
    else
        no "循环兜底规则不完整（仅 ${_gl:-0} 条，期望 2 条）"
    fi
fi

# direct-set.txt 镜像与 include 一致性
if [ -f "$PL_DIRECT_SET" ] && [ -f "$INCLUDE" ]; then
    _ma=$(md5sum < "$PL_DIRECT_SET" | awk '{print $1}')
    _mb=$(sed -n "/^add element inet fw4 ${SET_DST} {/,/^}/p" "$INCLUDE" 2>/dev/null \
          | sed '1d;$d' | tr -d ' ' | tr ',' '\n' | sed '/^$/d' | md5sum | awk '{print $1}')
    if [ "$_ma" = "$_mb" ]; then
        ok '镜像 direct-set.txt 与 include 元素块一致'
    else
        _mbn=$(sed -n "/^add element inet fw4 ${SET_DST} {/,/^}/p" "$INCLUDE" | sed '1d;$d' \
               | tr -d ' ' | tr ',' '\n' | sed '/^$/d' | wc -l | tr -d ' ')
        no "镜像 direct-set.txt 与 include 不一致（$(wc -l < "$PL_DIRECT_SET" | tr -d ' ') 条 vs $_mbn 条）—— 跑一次 pbr-lite-update 自动纠正"
    fi
fi

# ---------------------------------------------------------------- 5. ip rule 与路由表
hdr '5. ip rule 与路由表'
_r=$(ip -4 rule | awk -v p="$PREF" '$1==p":"')
if [ -n "$_r" ]; then
    ok "pref $PREF: $_r"
    _rm=$(printf '%s' "$_r" | grep -o 'fwmark [^ ]*' | awk '{print $2}')
    if [ -z "$_rm" ]; then
        no "pref $PREF 上没有 fwmark 条件"
    elif [ "$(hex2dec "${_rm%%/*}")" = "$(hex2dec "$MATCH_VALUE")" ] && \
         [ "$(hex2dec "${_rm##*/}")" = "$(hex2dec "$MATCH_MASK")" ]; then
        ok "fwmark 数值与匹配掩码对齐（实际 $_rm，期望 $MATCH_VALUE/$MATCH_MASK）"
    else
        no "fwmark 不符：期望 $MATCH_VALUE/$MATCH_MASK，实际 $_rm"
    fi
    printf '%s' "$_r" | grep -qE "lookup ($TABLE_ID|$TABLE_NAME)" \
        && ok "查表 $TABLE_ID（$TABLE_NAME）" || no "pref $PREF 未指向表 $TABLE_ID"
else
    no "缺少 pref $PREF（/etc/init.d/pbr-lite start）"
fi
_t=$(ip -4 route show table "$TABLE_ID" 2>/dev/null)
printf '%s' "$_t" | grep -q "default via $NEXT_HOP dev $LAN_DEV" \
    && ok "表 $TABLE_ID default via $NEXT_HOP dev $LAN_DEV" \
    || no "表 $TABLE_ID 缺 default via $NEXT_HOP dev $LAN_DEV"
printf '%s' "$_t" | grep -qE 'scope link' \
    && ok 'LAN 直连路由已复制进表' || warn '表里没看到直连路由（L2 路径可能缺失）'

# ---------------------------------------------------------------- 6. 选路实测
hdr '6. 选路实测'
_g1=$(ip -4 route get 8.8.8.8 mark "$MATCH_VALUE" 2>/dev/null | head -1)
printf '%s' "$_g1" | grep -q "$NEXT_HOP" \
    && ok "打标去 8.8.8.8 -> $(printf '%s' "$_g1" | awk '{print $3, $5}')" \
    || no "打标去 8.8.8.8 没走 $NEXT_HOP：$_g1"
_g2=$(ip -4 route get 223.5.5.5 2>/dev/null | head -1)
if [ -z "$_g2" ]; then
    no '未打标去 223.5.5.5 无可用路由（WAN 未连通？）'
elif printf '%s' "$_g2" | grep -q "via $NEXT_HOP"; then
    no "未打标去 223.5.5.5 竟然走了旁路由 $NEXT_HOP（主表默认路由异常）"
else
    ok "未打标去 223.5.5.5 -> $(printf '%s' "$_g2" | awk '{for(i=1;i<=NF;i++) if($i=="via"||$i=="dev") printf "%s %s ", $i, $(i+1)}')"
fi

# ---------------------------------------------------------------- 7. 地址表抽查
hdr '7. 地址表抽查'
ELEM="$PL_DIRECT_SET"
_cleanup_elem=0
if [ ! -s "$ELEM" ] && [ -f "$INCLUDE" ]; then
    ELEM=$(mktemp /tmp/pbr-elem.XXXXXX); _cleanup_elem=1
    sed -n "/^add element inet fw4 ${SET_DST} {/,/^}/p" "$INCLUDE" \
        | grep -oE '[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+/[0-9]+' > "$ELEM"
fi
if [ -s "$ELEM" ]; then
    _cn=$(wc -l < "$ELEM" | tr -d ' ')
    # 正向直连集合抽查：
    #   _cn_ips / _res_ips / _dir 必须全部在集合内（直连）
    #   _overseas 必须全部不在集合内（走旁路由）
    _cn_ips='223.5.5.5 114.114.114.114 36.110.228.204'
    _res_ips='192.168.0.1 10.0.0.1'
    _overseas=''
    for _ip in 8.8.8.8 1.1.1.1 104.16.0.1; do
        if in_cidr_file "$_ip" "$PL_DIRECT" 2>/dev/null || in_cidr_file "$_ip" "$PL_EXCLUDE" 2>/dev/null; then
            continue
        fi
        _overseas="$_overseas $_ip"
    done
    _dir=''
    for _d in ${DIRECT_DST:-}; do _dir="$_dir ${_d%%/*}"; done
    _chk=$(mktemp /tmp/pbr-chk.XXXXXX)

    _ckey=$(md5sum "$ELEM" 2>/dev/null | cut -d' ' -f1)-$(printf '%s' "${DIRECT_DST:-}" | md5sum | cut -d' ' -f1)
    _ccache="${PL_RUNDIR:-/var/run/pbr-lite}/chk2.$_ckey"
    _chk_cached=0

    if [ -s "$_ccache" ]; then
        cp -f "$_ccache" "$_chk"
        _chk_cached=1
    else
        in_cidr_multi "$ELEM" $_cn_ips $_res_ips $_overseas $_dir > "$_chk" 2>/dev/null
        mkdir -p "${PL_RUNDIR:-/var/run/pbr-lite}" 2>/dev/null
        if [ -s "$_chk" ] && cp -f "$_chk" "$_ccache" 2>/dev/null; then
            for _f in "${PL_RUNDIR:-/var/run/pbr-lite}"/chk*.*; do
                [ -e "$_f" ] && [ "$_f" != "$_ccache" ] && rm -f "$_f"
            done
        fi
    fi
    if [ "$_chk_cached" = '1' ]; then
        ok "直连集合样本 $_cn 条（成员抽查命中缓存，跳过全表重扫）"
    else
        ok "直连集合样本 $_cn 条"
    fi

    _bad_dir=0; _bad_res=0
    while read -r ip f; do
        [ -n "$ip" ] || continue
        case " $_cn_ips " in
            *" $ip "*) [ "$f" = '1' ] && ok "$ip 已收录（CN 直连）" || no "$ip 未收录进直连集合（CN 站点会被送去旁路由）"; continue ;;
        esac
        case " $_res_ips " in
            *" $ip "*) [ "$f" = '1' ] || _bad_res=$((_bad_res + 1)); continue ;;
        esac
        case " $_overseas " in
            *" $ip "*) [ "$f" = '1' ] && no "$ip 是境外地址却被收进直连集合（该走代理的站点会直连）" || ok "$ip 未在直连集合（走旁路由）"; continue ;;
        esac
        [ "$f" = '1' ] || _bad_dir=$((_bad_dir + 1))
    done < "$_chk"
    rm -f "$_chk"
    [ "$_bad_res" -eq 0 ] && ok '内网保留段（192.168.x / 10.x）已包含在直连集合中' || no '内网保留段缺失（内网互访会被打标来回弹）'
    if [ -n "${DIRECT_DST:-}" ]; then
        [ "$_bad_dir" -eq 0 ] && ok '直连白名单的地址都已合并进直连集合' || no "$_bad_dir 条直连白名单未合并进集合"
    fi
fi
[ "$_cleanup_elem" = '1' ] && rm -f "$ELEM"

# ---------------------------------------------------------------- 8. 状态文件
hdr '8. 状态文件'
if [ -f "$PL_STATE" ]; then
    if command -v jq >/dev/null 2>&1; then
        if jq -e . "$PL_STATE" >/dev/null 2>&1; then
            ok 'state.json 是合法 JSON'
            _se=$(jq -r '.last_run.result // "?"' "$PL_STATE" 2>/dev/null)
            _sn=$(jq -r '.dst_entries // 0' "$PL_STATE" 2>/dev/null)
            ok "最近一次结果：$_se，记录条目数 $_sn"
            [ "$_sn" = "$fe" ] && ok 'state.json 的条目数与文件一致' || warn "state.json 记 $_sn 条，文件 $fe 条（可能刚手工改过）"
        else
            no 'state.json 不是合法 JSON'
        fi
    else
        ok 'state.json 存在（无 jq，跳过校验）'
    fi
else
    warn 'state.json 不存在（还没成功跑过一次更新？）'
fi

# ---------------------------------------------------------------- 9. 环境
hdr '9. 环境'
ping -c1 -W1 "$NEXT_HOP" >/dev/null 2>&1 \
    && ok "$NEXT_HOP 可达" || no "$NEXT_HOP 不可达（旁路由关机或 IP 变了）"
_cr=$(crontab -l 2>/dev/null | grep -c 'pbr-lite-update')
[ "$_cr" -ge 1 ] && ok 'cron 已登记 pbr-lite-update' || warn 'cron 里没有 pbr-lite-update（列表会停在当前版本）'

_sr=$(cat "/proc/sys/net/ipv4/conf/${LAN_DEV}/send_redirects" 2>/dev/null || echo '?')
if [ "${SEND_REDIRECTS:-0}" = '1' ]; then
    _rn=$(cat /proc/sys/net/ipv4/route/redirect_number 2>/dev/null || echo '?')
    _rl=$(cat /proc/sys/net/ipv4/route/redirect_load 2>/dev/null || echo '?')
    _rs=$(cat /proc/sys/net/ipv4/route/redirect_silence 2>/dev/null || echo '?')
    if [ "$_sr" = '1' ] && [ "$_rn" = "${REDIRECT_NUMBER:-10000}" ] \
       && [ "$_rl" = "${REDIRECT_LOAD:-0}" ] && [ "$_rs" = "${REDIRECT_SILENCE:-1}" ]; then
        ok "${LAN_DEV} send_redirects=1（已按配置开启单臂 Redirect：number=${_rn} load=${_rl} silence=${_rs}，须确保旁路由关闭 send_redirects 且已做 SNAT）"
    else
        warn "${LAN_DEV} send_redirects 内核参数（sr=${_sr} num=${_rn} load=${_rl} sil=${_rs}）与配置不一致，跑 /etc/init.d/pbr-lite restart 同步"
    fi
else
    if [ "$_sr" = '0' ]; then
        ok "${LAN_DEV} send_redirects=0（已关闭单臂 ICMP 重定向）"
    elif [ "$_sr" = '1' ]; then
        warn "${LAN_DEV} send_redirects=1：同 LAN 策略路由会向客户端发 ICMP Redirect（跑 /etc/init.d/pbr-lite restart 自动关闭）"
    fi
fi

pl_detect_offload
if [ "$PL_OFFLOAD" = 'hw' ]; then
    if [ "$BYPASS_OFFLOAD" = '1' ]; then
        ok "硬件加速已开启（${PL_OFFLOAD_DETAIL}），且已开启策略流跳过 offload（直连与旁路由出站仍满血硬件加速）"
    else
        warn "硬件加速已开启（${PL_OFFLOAD_DETAIL}）且未跳过策略流卸载：同 LAN 下一跳在部分版本可能有缓存错误 MAC 的风险"
    fi
elif [ "$PL_OFFLOAD" = 'sw' ]; then
    ok "软件加速已开启（${PL_OFFLOAD_DETAIL}）"
else
    ok '未检测到流量卸载引擎'
fi

# ---------------------------------------------------------------- 输出
TOTAL=$((PASS + WARN + FAIL))
if [ "$JSON" = '1' ]; then
    printf '{"summary":{"pass":%s,"warn":%s,"fail":%s,"total":%s,"ok":%s},"items":[' \
        "$PASS" "$WARN" "$FAIL" "$TOTAL" "$([ "$FAIL" -eq 0 ] && echo true || echo false)"
    awk -F '\t' '
    function esc(s,  i, c, o, n) {
        o = ""; n = length(s)
        for (i = 1; i <= n; i++) {
            c = substr(s, i, 1)
            if (c == "\\")      o = o "\\\\"
            else if (c == "\"") o = o "\\\""
            else if (c >= "\001" && c <= "\037") o = o " "
            else o = o c
        }
        return o
    }
    {
        if (NR > 1) printf ","
        printf "\n  {\"status\":\"%s\",\"group\":\"%s\",\"msg\":\"%s\"}", $1, esc($2), esc($3)
    }
    END { printf "\n]}\n" }
    ' "$REC"
else
    printf '\n========== 总结：PASS=%s  WARN=%s  FAIL=%s ==========\n' "$PASS" "$WARN" "$FAIL"
    if [ "$FAIL" -eq 0 ]; then
        printf '路由器侧就绪。端到端验证请在有分流的机器上：\n'
        printf '  curl -s https://api.ipify.org   # 应为代理出口，不是宽带 IP\n'
        printf '  curl -s https://myip.ipip.net   # 访问 CN 站点应为国内 IP\n'
    fi
fi

[ "$FAIL" -eq 0 ] && exit 0 || exit 1
