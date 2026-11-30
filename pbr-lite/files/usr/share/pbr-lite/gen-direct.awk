# gen-direct.awk -- 把「中国 IPv4 列表 + 内网保留段 + 直连白名单」合并为无重叠直连 CIDR
#
# 调用方式（两趟，中间过一次 sort）：
#   awk -v pass=1 -v excludefile=E -v directfile=D -f gen-direct.awk /tmp/all_cn.txt \
#     | sort \
#     | awk -v pass=2 -f gen-direct.awk > direct-set.txt
#
#   pass=1: 把三类「直连」地址（CN 列表、内网保留段、用户直连白名单）规范化为
#           "start end canonical_cidr"（起止左补零到 10 位，普通字典序即数值序，
#           不依赖 busybox sort 对大整数 -n 的精度）。
#   pass=2: 对已排序区间做单趟合并：
#           - 绝大多数互不重叠的原始 CIDR 直接原样输出（零拆解开销）
#           - 只有发生重叠/相邻合并的区间才拆回最简不重叠 CIDR
#
# 为什么不用 nft 的 auto-merge 而是在这里做合并：
#   1. 开启 auto-merge 后内核会合并元素，导致「内核元素数 != 文件元素数」，
#      破坏精确校验；不开 auto-merge 则遇到重叠 CIDR 会让 nft 装载报错。
#   2. 在这里合并后，文件条目数 == 内核条目数 100% 精确一致，且兼容所有版本 nftables。
#   3. 相比旧版「算 0.0.0.0/0 补集（~1.1 万条）」，正向直连集合仅 ~4400 条，
#      且几乎不需要拆块，在低端 ARM CPU 上耗时从 ~4s 降至 < 0.5s。

BEGIN {
	MAXV4 = 4294967295;

	# 兜底列表：必须与 exclude.txt 逐条一致
	NEX = split("0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 " \
	            "172.16.0.0/12 192.0.0.0/24 192.0.2.0/24 192.168.0.0/16 " \
	            "198.18.0.0/15 198.51.100.0/24 203.0.113.0/24 " \
	            "224.0.0.0/4 240.0.0.0/4", EX, " ");

	if (pass == 1) {
		got = 0
		if (excludefile != "") {
			while ((getline ln < excludefile) > 0) {
				sub(/#.*/, "", ln); gsub(/[ \t\r]/, "", ln)
				if (ln == "") continue
				emit_range(ln); got++
			}
			close(excludefile)
		}
		if (got == 0) {
			print "[gen-direct] WARN: 读不到 " excludefile "，退回内置排除列表" > "/dev/stderr"
			for (i = 1; i <= NEX; i++) emit_range(EX[i])
		}

		if (directfile != "") {
			while ((getline ln < directfile) > 0) {
				sub(/#.*/, "", ln); gsub(/[ \t\r]/, "", ln)
				if (ln == "") continue
				if (index(ln, "/") == 0) ln = ln "/32"
				emit_range(ln)
			}
			close(directfile)
		}
	} else if (pass == 2) {
		has_cur = 0; cur_s = 0; cur_e = 0; cur_cidr = ""; merged = 0;
	}
}

# ---------- pass 1 ----------
pass == 1 {
	line = $0;
	sub(/#.*/, "", line);
	gsub(/^[ \t\r]+/, "", line);
	gsub(/[ \t\r]+$/, "", line);
	if (line == "") next;
	if (index(line, "/") == 0) line = line "/32";
	if (line !~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+\/[0-9]+$/) next;
	emit_range(line);
}

# ---------- pass 2 ----------
pass == 2 {
	s = $1 + 0;
	e = $2 + 0;
	cidr = $3;
	if (!has_cur) {
		cur_s = s; cur_e = e; cur_cidr = cidr; merged = 0; has_cur = 1;
		next;
	}
	if (s <= cur_e + 1) {
		if (!merged && s >= cur_s && e <= cur_e) {
			# 完全被当前单条 CIDR 覆盖，保持原样无需拆块
			next;
		}
		if (!merged && s == cur_s && e > cur_e) {
			# 同起点且更大 CIDR 完全覆盖当前条，直接替换无需拆块
			cur_e = e; cur_cidr = cidr;
			next;
		}
		if (e > cur_e) cur_e = e;
		merged = 1;
	} else {
		flush_cur();
		cur_s = s; cur_e = e; cur_cidr = cidr; merged = 0;
	}
}

END {
	if (pass == 2 && has_cur) flush_cur();
}

# ---------- 函数 ----------
function flush_cur() {
	if (!merged) {
		print cur_cidr;
	} else {
		block(cur_s, cur_e);
	}
}

function toint(s,   o, n, i, r) {
	n = split(s, o, ".");
	if (n != 4) return -1;
	r = 0;
	for (i = 1; i <= n; i++) {
		if (o[i] !~ /^[0-9]+$/ || o[i] + 0 > 255) return -1;
		r = r * 256 + o[i];
	}
	return r;
}

function emit_range(cidr,   a, raw, net, len, size) {
	if (split(cidr, a, "/") != 2) return;
	raw = toint(a[1]);
	len = a[2] + 0;
	if (raw < 0 || len < 0 || len > 32) return;
	size = 2 ^ (32 - len);
	# 强制对齐到网络边界（如用户填 1.2.3.4/24 -> 1.2.3.0/24）
	net = int(raw / size) * size;
	printf "%010.0f %010.0f %s/%d\n", net, net + size - 1, ipstr(net), len;
}

function ipstr(n) {
	return sprintf("%d.%d.%d.%d", int(n / 16777216) % 256, int(n / 65536) % 256,
	               int(n / 256) % 256, n % 256);
}

# 把 [s,e] 拆成最简 CIDR：每次取「在 s 处对齐且不超出 e」的最大 2 的幂
function block(s, e,   size, k) {
	while (s <= e) {
		size = 1; k = 0;
		while (k < 32 && s % (size * 2) == 0 && s + size * 2 - 1 <= e) {
			size *= 2; k++;
		}
		printf "%s/%d\n", ipstr(s), 32 - k;
		s += size;
	}
}
