'use strict';
'require view';
'require poll';
'require rpc';
'require ui';
'require pbr-lite.common as pb';

/*
 * PBR Lite 概览（控制台风格）
 *
 * 约束（来自设计稿 C1）：界面里只出现「计数」，绝不渲染数千条 CIDR。
 * 需要看单条归属时走 lookup_ip，一次一个 IP。
 *
 * 所有数据来自 ubus 对象 pbr-lite，不在这里拼任何 shell 命令。
 */

var callStatus = rpc.declare({
	object: 'pbr-lite',
	method: 'status',
	expect: { }
});

var callVerify = rpc.declare({
	object: 'pbr-lite',
	method: 'verify',
	params: { fast: 1 },
	nobatch: true,
	expect: { }
});

var callDetect = rpc.declare({
	object: 'pbr-lite',
	method: 'detect_peer',
	params: [ 'ip' ],
	expect: { }
});

var callLookup = rpc.declare({
	object: 'pbr-lite',
	method: 'lookup_ip',
	params: [ 'ip' ],
	expect: { }
});

var callUpdate = rpc.declare({
	object: 'pbr-lite',
	method: 'update',
	params: [ 'no_fetch' ],
	expect: { }
});

var COLORS = {
	ok:     'var(--pb-c-ok)',
	accent: 'var(--pb-c-accent)',
	warn:   'var(--pb-c-warn)',
	err:    'var(--pb-c-err)',
	idle:   'var(--pb-c-idle)'
};

function badge(text, kind) {
	return pb.tag(text, kind || 'idle');
}

function fmtNum(n) {
	n = +n || 0;
	return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function fmtBytes(n) {
	n = +n || 0;
	if (n >= 1073741824)
		return '%.2f GiB'.format(n / 1073741824);
	if (n >= 1048576)
		return '%.1f MiB'.format(n / 1048576);
	if (n >= 1024)
		return '%.1f KiB'.format(n / 1024);
	return '%d B'.format(n);
}

function fmtTime(ts) {
	if (!ts)
		return '-';

	var d = new Date(ts * 1000);

	return '%04d-%02d-%02d %02d:%02d:%02d'.format(
		d.getFullYear(), d.getMonth() + 1, d.getDate(),
		d.getHours(), d.getMinutes(), d.getSeconds());
}

function sinceText(ts) {
	if (!ts)
		return '-';

	var s = Math.max(0, Math.floor(Date.now() / 1000) - ts);

	if (s < 60)
		return _('%d 秒前').format(s);
	if (s < 3600)
		return _('%d 分钟前').format(Math.floor(s / 60));
	if (s < 86400)
		return _('%d 小时前').format(Math.floor(s / 3600));

	return _('%d 天前').format(Math.floor(s / 86400));
}

function row(label, value) {
	return E('tr', { 'class': 'tr' }, [
		E('td', { 'class': 'td pb-k' }, label),
		E('td', { 'class': 'td pb-v' }, value)
	]);
}

function table(rows) {
	return E('table', { 'class': 'table pb-kv' }, [
		E('tbody', {}, rows)
	]);
}

function card(title, body) {
	return pb.card(title, body);
}

function kpiBox(color, labelNode, valNode, subNode, extraNode) {
	var kids = [
		E('div', { 'class': 'pb-kpi-label' }, labelNode),
		valNode,
		subNode
	];

	if (extraNode)
		kids.push(extraNode);

	return E('div', {
		'class': 'pb-kpi',
		'style': '--pb-c:' + color
	}, kids);
}

return view.extend({
	load: function() {
		// 首屏只等 status（约 0.5s），自检异步补齐，避免阻塞打开
		return callStatus();
	},

	/* ------------------------------------------------------------ 渲染 */
	render: function(st) {
		var self = this;

		st = st || {};
		var cfg = st.config || {};
		var rt = st.runtime || {};
		var ctr = st.counters || {};
		var nb = st.neigh || {};
		var cron = st.cron || {};
		var last = (st.state && st.state.last_run) || {};

		this.status = st;
		this.refs = {};
		this.panel = pb.jobPanel();

		if (st.ok === false) {
			return E('div', { 'class': 'cbi-map pbrlite' }, [
				E('h2', {}, _('PBR Lite')),
				E('div', { 'class': 'alert-message error' }, [
					E('p', {}, _('无法读取状态：%s').format(st.error || _('未知错误')))
				])
			]);
		}

		/* ---- 1. 顶部 Hero 状态控制栏 ---- */
		this.refs.heroPulse = E('span', { 'class': 'pb-pulse' });
		this.refs.heroTitle = E('span', {}, _('PBR Lite'));
		this.refs.heroTags  = E('span', { 'class': 'pb-actions', 'style': 'gap:6px' });
		this.refs.heroSub   = E('div', { 'class': 'pb-hero-sub' });

		var btnQuickRebuild = E('button', {
			'type': 'button',
			'class': 'btn cbi-button cbi-button-action pb-mini-btn',
			'click': ui.createHandlerFn(this, 'handleQuickRebuild')
		}, _('重建规则'));

		var btnRefresh = E('button', {
			'type': 'button',
			'class': 'btn cbi-button pb-ghost',
			'click': ui.createHandlerFn(this, 'handleRefresh')
		}, _('刷新状态'));

		this.refs.hero = E('div', { 'class': 'pb-hero' }, [
			E('div', { 'class': 'pb-hero-main' }, [
				this.refs.heroPulse,
				E('div', { 'class': 'pb-hero-info' }, [
					E('div', { 'class': 'pb-hero-title' }, [
						this.refs.heroTitle,
						this.refs.heroTags
					]),
					this.refs.heroSub
				])
			]),
			E('div', { 'class': 'pb-hero-ops' }, [
				btnQuickRebuild,
				btnRefresh
			])
		]);

		/* ---- 2. 4 联 KPI 仪表盘 ---- */
		this.refs.kpiRouteBadge = E('span');
		this.refs.kpiRouteVal   = E('div', { 'class': 'pb-kpi-val' }, '-');
		this.refs.kpiRouteSub   = E('div', { 'class': 'pb-kpi-sub' }, '-');
		this.refs.kpiRouteCard  = kpiBox(COLORS.ok,
			[ E('span', {}, _('策略路由状态')), this.refs.kpiRouteBadge ],
			this.refs.kpiRouteVal, this.refs.kpiRouteSub);

		this.refs.kpiSetBadge = E('span');
		this.refs.kpiSetVal   = E('div', { 'class': 'pb-kpi-val' }, '-');
		this.refs.kpiSetSub   = E('div', { 'class': 'pb-kpi-sub' }, '-');
		this.refs.kpiSetCard  = kpiBox(COLORS.accent,
			[ E('span', {}, _('直连集合一致性')), this.refs.kpiSetBadge ],
			this.refs.kpiSetVal, this.refs.kpiSetSub);

		this.refs.kpiFastBadge = E('span');
		this.refs.kpiFastVal   = E('div', { 'class': 'pb-kpi-val' }, '-');
		this.refs.kpiFastSub   = E('div', { 'class': 'pb-kpi-sub' }, '-');
		this.refs.kpiFastBar   = E('div', { 'class': 'pb-bar-fill' });
		this.refs.kpiFastCard  = kpiBox(COLORS.accent,
			[ E('span', {}, _('双态快路径命中')), this.refs.kpiFastBadge ],
			this.refs.kpiFastVal, this.refs.kpiFastSub,
			E('div', { 'class': 'pb-bar' }, [ this.refs.kpiFastBar ]));

		this.refs.kpiHwBadge = E('span');
		this.refs.kpiHwVal   = E('div', { 'class': 'pb-kpi-val', 'style': 'font-size:17px' }, '-');
		this.refs.kpiHwSub   = E('div', { 'class': 'pb-kpi-sub' }, '-');
		this.refs.kpiHwCard  = kpiBox(COLORS.ok,
			[ E('span', {}, _('加速引擎与兜底')), this.refs.kpiHwBadge ],
			this.refs.kpiHwVal, this.refs.kpiHwSub);

		var kpiGrid = E('div', { 'class': 'pb-kpi-grid' }, [
			this.refs.kpiRouteCard,
			this.refs.kpiSetCard,
			this.refs.kpiFastCard,
			this.refs.kpiHwCard
		]);

		/* ---- 3. ssrplus 风格「连通与选路快检」 ---- */
		this.refs.chkPeerRes   = E('div', { 'class': 'pb-check-res' }, _('点击右侧按钮现场检测旁路由 ARP'));
		this.refs.chkProxyRes  = E('div', { 'class': 'pb-check-res' }, _('检测 8.8.8.8 是否命中代理路由'));
		this.refs.chkDirectRes = E('div', { 'class': 'pb-check-res' }, _('检测 114.114.114.114 是否直连'));

		var checkCard = card(_('连通与选路快检'), [
			E('button', {
				'type': 'button',
				'class': 'btn cbi-button pb-ghost pb-card-tool',
				'click': ui.createHandlerFn(this, 'handleCheckAll')
			}, _('一键全部检测')),
			E('div', { 'class': 'pb-check-grid' }, [
				E('div', { 'class': 'pb-check-item' }, [
					E('div', { 'class': 'pb-check-info' }, [
						E('div', { 'class': 'pb-check-name' }, _('旁路由 ARP (%s)').format(cfg.next_hop || '-')),
						this.refs.chkPeerRes
					]),
					E('button', {
						'type': 'button',
						'class': 'btn cbi-button pb-mini-btn',
						'click': ui.createHandlerFn(this, 'handleCheckPeer')
					}, _('检测'))
				]),
				E('div', { 'class': 'pb-check-item' }, [
					E('div', { 'class': 'pb-check-info' }, [
						E('div', { 'class': 'pb-check-name' }, _('境外选路 (8.8.8.8)')),
						this.refs.chkProxyRes
					]),
					E('button', {
						'type': 'button',
						'class': 'btn cbi-button pb-mini-btn',
						'click': ui.createHandlerFn(this, function() {
							return self.runLookupCheck('8.8.8.8', self.refs.chkProxyRes, 'proxy');
						})
					}, _('检测'))
				]),
				E('div', { 'class': 'pb-check-item' }, [
					E('div', { 'class': 'pb-check-info' }, [
						E('div', { 'class': 'pb-check-name' }, _('国内直连 (114.114.114.114)')),
						this.refs.chkDirectRes
					]),
					E('button', {
						'type': 'button',
						'class': 'btn cbi-button pb-mini-btn',
						'click': ui.createHandlerFn(this, function() {
							return self.runLookupCheck('114.114.114.114', self.refs.chkDirectRes, 'direct_cn');
						})
					}, _('检测'))
				])
			])
		]);

		/* ---- 4. 双列紧凑详情卡 ---- */
		var updateCell = E('span');
		this.refs.updateCell = updateCell;
		this._applyLastRun(updateCell, last);

		var leftCard = card(_('运行配置与规则源'), table([
			row(_('功能开关'), E('div', { 'class': 'pb-actions', 'style': 'gap:5px' }, [
				cfg.enabled == 1 ? badge(_('分流：开'), 'ok') : badge(_('分流：关'), 'idle'),
				cfg.guard == 1 ? badge(_('循环兜底：开'), 'ok') : badge(_('循环兜底：关'), 'idle'),
				cfg.bypass_offload == 1 ? badge(_('跳过 offload：开'), 'accent') : badge(_('跳过 offload：关'), 'warn'),
				cfg.bypass_dns_redirect == 1 ? badge(_('绕过 DNS 劫持：开'), 'accent') : badge(_('绕过 DNS 劫持：关'), 'idle'),
				cfg.send_redirects == 1
					? badge(_('ICMP Redirect：开 (%s)').format(fmtNum(rt.out_redirects || 0)), 'warn')
					: badge(_('ICMP Redirect：关'), 'idle')
			])),
			row(_('走代理的源地址'), pb.chips(cfg.src_addrs)),
			row(_('旁路由'), [
				E('code', {}, cfg.next_hop || '-'),
				E('span', { 'class': 'pb-muted' }, ' / '),
				E('code', {}, cfg.dae_mac || '-'),
				E('span', { 'class': 'pb-muted' }, ' via ' + (cfg.lan_dev || '-'))
			]),
			row(_('直连集合'), [
				E('code', {}, cfg.set_dst || '-'),
				' ',
				rt.set_loaded == 1 ? badge(_('已装载'), 'ok') : badge(_('未装载'), 'err'),
				' ',
				rt.src_hash == 1 ? badge(_('源集合 O(1) 哈希'), 'accent') : badge(_('源集合区间模式'), 'idle')
			]),
			row(_('规则源'), E('code', { 'style': 'word-break:break-all' }, cfg.src_url || '-')),
			row(_('上次更新'), updateCell),
			row(_('定时与自启'), [
				cron.installed == 1 ? E('code', {}, cron.line) : badge(_('定时未装'), 'warn'),
				' ',
				cron.service_enabled == 1 ? badge(_('开机自启'), 'ok') : badge(_('未自启'), 'warn')
			])
		]));

		this.refs.consistIcon = E('span');
		this.refs.guardHint   = E('span');

		var expectRules = (cfg.enabled != 1) ? 0 : (cfg.guard == 1 ? 4 : 2);
		var rulesOk = (cfg.enabled != 1) || (rt.jump_ok == 1 && rt.rules >= expectRules);

		var rightBody = [ table([
			row(_('文件 vs 内核'), [
				this.refs.consistIcon,
				E('span', { 'style': 'margin-left:6px' }, _('文件 ')),
				E('strong', { 'id': 'pl-fe' }, fmtNum(rt.file_entries)),
				E('span', {}, _(' / 内核 ')),
				E('strong', { 'id': 'pl-kc' }, fmtNum(rt.kernel_entries)),
				E('span', { 'class': 'pb-muted' }, ' (%s)'.format(fmtBytes(rt.include_bytes)))
			]),
			row(_('子链规则'), [
				E('strong', { 'id': 'pl-rules' }, fmtNum(rt.rules)),
				E('span', { 'class': 'pb-muted' },
					_(' 条 · jump=%s').format(rt.jump_ok == 1 ? _('正常') : _('缺失'))),
				' ',
				rulesOk ? badge(_('正常'), 'ok') : badge(_('异常'), 'err')
			]),
			row(_('代理打标命中'), [
				E('strong', { 'id': 'pl-mpk' }, fmtNum(ctr.mark_packets)),
				E('span', { 'class': 'pb-muted', 'id': 'pl-mbytes' }, ' ' + _('包 / %s').format(fmtBytes(ctr.mark_bytes))),
				E('div', { 'class': 'pb-muted', 'id': 'pl-fpk', 'style': 'font-size:11.5px' },
					_('其中 ct mark 快路径 %s 包').format(fmtNum(ctr.fast_packets)))
			]),
			row(_('直连态快路径'), [
				E('strong', { 'id': 'pl-dpk' }, fmtNum(ctr.direct_fast_packets)),
				E('span', { 'class': 'pb-muted', 'id': 'pl-dbytes' }, ' ' + _('包 / %s').format(fmtBytes(ctr.direct_fast_bytes))),
				E('div', { 'class': 'pb-muted', 'style': 'font-size:11.5px' },
					_('未卸载国内 UDP/游戏/语音免查 4,400 条红黑树'))
			]),
			row(_('循环兜底丢弃'), [
				E('strong', { 'id': 'pl-gpk' }, fmtNum(ctr.guard_packets)),
				E('span', { 'class': 'pb-muted' }, ' ' + _('包')),
				this.refs.guardHint
			]),
			row(_('旁路由邻居'), [
				E('code', {}, nb.mac || _('无 ARP 表项')),
				E('span', { 'class': 'pb-muted' }, ' ' + (nb.state || '')),
				' ',
				nb.match == 1 ? badge(_('一致'), 'ok') : badge(_('不一致'), 'warn')
			]),
			row(_('路由层'), [
				E('code', { 'style': 'word-break:break-all' },
					(rt.rule_ok == 1) ? ((st.route && st.route.rule) || '-') : _('ip rule 缺失（pref %s）').format(cfg.pref)),
				E('div', { 'style': 'margin-top:3px' }, [
					E('span', { 'class': 'pb-muted' }, _('表 %s：').format(cfg.table_id)),
					E('code', { 'style': 'word-break:break-all' }, (st.route && st.route['default']) || '-')
				])
			])
		]) ];

		if (rt.offload) {
			var eng = rt.offload_detail || (rt.offload == 'hw' ? _('硬件加速') : _('软件加速'));
			var offloadNote = (cfg.bypass_offload == 1)
				? _('加速引擎 %s 运行中：已对策略流双向跳过 flowtable，计数精准且避免单臂卡死；国内直连与旁路由 WAN 出站隧道仍满血硬件加速。').format(eng)
				: _('加速引擎 %s 运行中：被卸载连接绕过 nft 计数器；同 LAN 单臂拓扑建议在高级设置开启「策略流跳过 flow offload」。').format(eng);

			rightBody.push(E('div', {
				'class': 'pb-muted',
				'style': 'margin-top:10px;padding-top:8px;border-top:1px solid rgba(127,127,127,.08);font-size:11.5px;line-height:1.55'
			}, offloadNote));
		}

		var rightCard = card(_('流量计数与路由健康'), rightBody);

		var detailGrid = E('div', { 'class': 'pb-grid-2' }, [
			leftCard,
			rightCard
		]);

		/* ---- 5. 自检面板 ---- */
		this.refs.verifyBox = E('div', {}, E('em', { 'class': 'pb-muted' },
			_('正在执行 9 组只读自检…')));

		var verifyCard = card(_('系统自检（9 组只读检查）'), [
			E('button', {
				'type': 'button',
				'class': 'btn cbi-button pb-ghost pb-card-tool',
				'click': L.bind(this.handleVerify, this)
			}, _('重新自检')),
			this.refs.verifyBox
		]);

		/* ---- 6. 底部说明 ---- */
		var footer = E('div', { 'class': 'pb-muted', 'style': 'font-size:11.5px;margin-top:6px' }, [
			_('分流逻辑全部由 '),
			E('code', {}, '/usr/share/pbr-lite/'),
			_(' 独立驱动，脱离 LuCI 照常工作；数据每 15 秒无感局部刷新。')
		]);

		this.applyStatus(st);

		if (st.job && st.job.active)
			this.panel.render(st.job);

		poll.add(L.bind(function() {
			return callStatus().then(L.bind(this.applyStatus, this))
				.catch(function() { /* fw4 reload 期间容忍单次失败 */ });
		}, this), 15);

		setTimeout(L.bind(function() {
			this.handleVerify(null).catch(function() { });
		}, this), 0);

		return E('div', { 'class': 'cbi-map pbrlite' }, [
			this.refs.hero,
			this.panel.node,
			kpiGrid,
			checkCard,
			detailGrid,
			verifyCard,
			footer
		]);
	},

	/* ------------------------------------------------------------ 快捷操作与快检 */
	handleRefresh: function() {
		return callStatus().then(L.bind(this.applyStatus, this));
	},

	handleQuickRebuild: function() {
		var self = this;

		return callUpdate(1).then(function(res) {
			if (!res || res.ok !== true) {
				pb.showError(_('启动重建失败'), (res && res.error) || _('未知错误'));
				return;
			}

			self.panel.render(res.job || {});

			return pb.watchJob(function(job) {
				self.panel.render(job);
			}, function(job) {
				if (job.active)
					return;

				return callStatus().then(L.bind(self.applyStatus, self));
			});
		});
	},

	handleCheckPeer: function() {
		var box = this.refs.chkPeerRes;
		var cfg = (this.status && this.status.config) || {};
		var ip = cfg.next_hop || '';

		if (!ip) {
			box.className = 'pb-check-res pb-err';
			box.textContent = _('未配置旁路由地址');
			return Promise.resolve();
		}

		box.className = 'pb-check-res pb-muted';
		box.textContent = _('探测中…');

		return callDetect(ip).then(function(r) {
			if (!r || r.ok !== true) {
				box.className = 'pb-check-res pb-err';
				box.textContent = _('失败：%s').format((r && r.error) || _('未知错误'));
				return;
			}
			if (!r.mac) {
				box.className = 'pb-check-res pb-err';
				box.textContent = _('不可达（无 ARP 响应）');
				return;
			}
			if (r.on_lan === 0) {
				box.className = 'pb-check-res pb-warn';
				box.textContent = _('不在 LAN 接口上 (%s)').format(r.dev || '?');
				return;
			}

			var match = cfg.dae_mac && r.mac.toLowerCase() === cfg.dae_mac.toLowerCase();

			box.className = 'pb-check-res ' + (match ? 'pb-ok' : 'pb-warn');
			box.textContent = _('%s · %s (%s)').format(
				match ? _('可达且 MAC 一致') : _('可达但 MAC 不一致'),
				r.mac, r.state || 'OK');
		}).catch(function(e) {
			box.className = 'pb-check-res pb-err';
			box.textContent = _('异常：%s').format(e && e.message ? e.message : e);
		});
	},

	runLookupCheck: function(ip, box, expectVerdict) {
		box.className = 'pb-check-res pb-muted';
		box.textContent = _('查询中…');

		return callLookup(ip).then(function(r) {
			if (!r || r.ok === false) {
				box.className = 'pb-check-res pb-err';
				box.textContent = _('失败：%s').format((r && r.error) || _('未知错误'));
				return;
			}

			var ok = (r.verdict === expectVerdict);
			var via = (r.route || '').replace(/\s+src\s+\S+.*/, '').replace(/^\S+\s+/, '').trim();
			var label = (r.verdict === 'proxy') ? _('走旁路由') :
			            (r.verdict === 'direct_cn') ? _('中国直连') :
			            (r.verdict === 'direct_whitelist') ? _('白名单直连') :
			            (r.verdict === 'direct_reserved') ? _('保留段直连') : r.verdict;

			box.className = 'pb-check-res ' + (ok ? 'pb-ok' : 'pb-warn');
			box.textContent = via ? _('%s → %s').format(label, via) : label;
		}).catch(function(e) {
			box.className = 'pb-check-res pb-err';
			box.textContent = _('异常：%s').format(e && e.message ? e.message : e);
		});
	},

	handleCheckAll: function() {
		return Promise.all([
			this.handleCheckPeer(),
			this.runLookupCheck('8.8.8.8', this.refs.chkProxyRes, 'proxy'),
			this.runLookupCheck('114.114.114.114', this.refs.chkDirectRes, 'direct_cn')
		]);
	},

	/* ------------------------------------------------------------ 局部刷新 */
	_applyLastRun: function(node, last) {
		node.textContent = '';

		if (!last || !last.ts) {
			node.appendChild(badge(_('从未运行'), 'idle'));
			return;
		}

		var kind = (last.result == 'ok' || last.result == 'nochange') ? 'ok' :
		           (last.result == 'rolled_back') ? 'warn' : 'err';

		node.appendChild(badge(pb.resultText(last.result), kind));
		node.appendChild(E('span', { 'class': 'pb-muted', 'style': 'margin-left:6px' },
			'%s（%s，%ss）'.format(fmtTime(last.ts), sinceText(last.ts), last.duration_s || 0)));

		if (last.message)
			node.appendChild(E('div', { 'class': 'pb-muted', 'style': 'font-size:11.5px;margin-top:2px' }, last.message));
	},

	applyStatus: function(st) {
		if (!st || st.ok === false)
			return;

		this.status = st;

		var cfg = st.config || {};
		var rt = st.runtime || {};
		var ctr = st.counters || {};
		var nb = st.neigh || {};
		var expectRules = (cfg.guard == 1) ? 4 : 2;
		var srcCount = String(cfg.src_addrs || '').trim().split(/\s+/).filter(function(x) { return x !== ''; }).length;

		/* ---- Hero 状态 ---- */
		var kind, title, sub;

		if (cfg.enabled != 1) {
			kind = 'idle';
			title = _('PBR Lite 已停用');
			sub = _('分流规则未下发，全部流量按主路由默认表直连。');
		}
		else if (rt.include_exists != 1) {
			kind = 'err';
			title = _('PBR Lite 未生成规则');
			sub = _('生成的 include 不存在，请点击右侧「重建规则」初始化。');
		}
		else if (rt.consistent != 1) {
			kind = 'err';
			title = _('PBR Lite 数据不一致');
			sub = _('内核 %s 条与文件 %s 条不符，请点下方「重新自检」定位。')
				.format(fmtNum(rt.kernel_entries), fmtNum(rt.file_entries));
		}
		else if (rt.jump_ok != 1 || rt.rules < expectRules) {
			kind = 'warn';
			title = _('PBR Lite 规则不完整');
			sub = _('子链规则 %s 条（期望 ≥ %d 条，入口 jump=%s）。')
				.format(rt.rules, expectRules, rt.jump_ok == 1 ? _('正常') : _('缺失'));
		}
		else {
			kind = 'ok';
			title = _('PBR Lite 运行中');
			sub = _('%s 台设备已纳管 · %s 条直连段生效中 · 境外流量送旁路由 %s')
				.format(srcCount, fmtNum(rt.kernel_entries), cfg.next_hop || '-');
		}

		if (this.refs.hero)
			this.refs.hero.style.setProperty('--pb-c', COLORS[kind] || COLORS.idle);

		if (this.refs.heroPulse)
			this.refs.heroPulse.className = 'pb-pulse' + (kind === 'ok' ? ' is-live' : '');

		if (this.refs.heroTitle)
			this.refs.heroTitle.textContent = title;

		if (this.refs.heroSub)
			this.refs.heroSub.textContent = sub;

		if (this.refs.heroTags) {
			this.refs.heroTags.textContent = '';
			if (st.version)
				this.refs.heroTags.appendChild(badge('v' + st.version, 'accent'));
			if (rt.src_hash == 1)
				this.refs.heroTags.appendChild(badge('O(1) Hash', 'accent'));
			if (rt.offload_detail)
				this.refs.heroTags.appendChild(badge(rt.offload_detail, 'ok'));
		}

		/* ---- KPI 1：策略路由状态 ---- */
		var k1Color = (cfg.enabled != 1) ? COLORS.idle : (nb.match == 1 && rt.rule_ok == 1 ? COLORS.ok : COLORS.warn);
		this.refs.kpiRouteCard.style.setProperty('--pb-c', k1Color);
		this.refs.kpiRouteBadge.textContent = '';
		this.refs.kpiRouteBadge.appendChild(
			cfg.enabled == 1 ? badge(_('已启用'), 'ok') : badge(_('已停用'), 'idle'));
		this.refs.kpiRouteVal.textContent = _('%d 台设备').format(srcCount);
		this.refs.kpiRouteSub.textContent = _('旁路由 %s · ARP %s')
			.format(cfg.next_hop || '-', nb.match == 1 ? _('一致') : _('待核对'));

		/* ---- KPI 2：直连集合一致性 ---- */
		var k2Color = (rt.consistent == 1) ? COLORS.accent : COLORS.err;
		this.refs.kpiSetCard.style.setProperty('--pb-c', k2Color);
		this.refs.kpiSetBadge.textContent = '';
		this.refs.kpiSetBadge.appendChild(
			rt.consistent == 1 ? badge(_('精确一致'), 'ok') : badge(_('不一致'), 'err'));
		this.refs.kpiSetVal.textContent = fmtNum(rt.kernel_entries);
		this.refs.kpiSetSub.textContent = _('文件 %s 条 · %s · %s')
			.format(fmtNum(rt.file_entries), fmtBytes(rt.include_bytes),
				rt.src_hash == 1 ? _('O(1) 哈希') : _('区间模式'));

		/* ---- KPI 3：双态快路径命中 ---- */
		var mp = +ctr.mark_packets || 0;
		var fp = +ctr.fast_packets || 0;
		var dp = +ctr.direct_fast_packets || 0;
		var totalTracked = mp + dp;
		var fastTotal = fp + dp;
		var pct = totalTracked > 0 ? Math.min(100, (fastTotal * 100 / totalTracked)) : 0;

		this.refs.kpiFastBadge.textContent = '';
		this.refs.kpiFastBadge.appendChild(badge(_('双态 ct mark'), 'accent'));
		this.refs.kpiFastVal.textContent = totalTracked > 0 ? '%.1f%%'.format(pct) : _('待机');
		this.refs.kpiFastSub.textContent = _('代理 %s 包 · 直连态 %s 包（免查红黑树）')
			.format(fmtNum(fp), fmtNum(dp));
		this.refs.kpiFastBar.style.width = (totalTracked > 0 ? pct.toFixed(1) : '0') + '%';

		/* ---- KPI 4：硬件加速与兜底 ---- */
		var gp = +ctr.guard_packets || 0;
		var k4Color = (gp > 0) ? COLORS.warn : (rt.offload ? COLORS.ok : COLORS.idle);
		this.refs.kpiHwCard.style.setProperty('--pb-c', k4Color);
		this.refs.kpiHwBadge.textContent = '';
		this.refs.kpiHwBadge.appendChild(
			gp > 0 ? badge(_('兜底 %s').format(fmtNum(gp)), 'warn') : badge(_('兜底 0 丢包'), 'ok'));
		this.refs.kpiHwVal.textContent = rt.offload_detail || (rt.offload ? _('已开启') : _('软件路由'));
		this.refs.kpiHwSub.textContent = (cfg.bypass_offload == 1)
			? _('策略流跳过 offload · 直连/出站满血加速')
			: _('未跳过策略流 offload');

		/* ---- 详情表数值刷新 ---- */
		var fe = document.getElementById('pl-fe');
		var kc = document.getElementById('pl-kc');
		var mpk = document.getElementById('pl-mpk');
		var mby = document.getElementById('pl-mbytes');
		var fpk = document.getElementById('pl-fpk');
		var dpk = document.getElementById('pl-dpk');
		var dby = document.getElementById('pl-dbytes');
		var gpk = document.getElementById('pl-gpk');
		var rl  = document.getElementById('pl-rules');

		if (fe)  fe.textContent  = fmtNum(rt.file_entries);
		if (kc)  kc.textContent  = fmtNum(rt.kernel_entries);
		if (mpk) mpk.textContent = fmtNum(mp);
		if (mby) mby.textContent = ' ' + _('包 / %s').format(fmtBytes(ctr.mark_bytes));
		if (fpk) fpk.textContent = _('其中 ct mark 快路径 %s 包').format(fmtNum(fp));
		if (dpk) dpk.textContent = fmtNum(dp);
		if (dby) dby.textContent = ' ' + _('包 / %s').format(fmtBytes(ctr.direct_fast_bytes));
		if (gpk) gpk.textContent = fmtNum(gp);
		if (rl)  rl.textContent  = fmtNum(rt.rules);

		if (this.refs.consistIcon) {
			this.refs.consistIcon.textContent = '';
			this.refs.consistIcon.appendChild(
				rt.consistent == 1 ? badge(_('一致'), 'ok') : badge(_('不一致'), 'err'));
		}

		if (this.refs.guardHint) {
			this.refs.guardHint.textContent = '';

			if (gp > 0)
				this.refs.guardHint.appendChild(E('span', { 'class': 'pb-muted', 'style': 'margin-left:6px' },
					_('（少量 40B 为连接关闭后迟到尾包；持续暴涨需查旁路由规则）')));
		}

		if (this.refs.updateCell && st.state && st.state.last_run)
			this._applyLastRun(this.refs.updateCell, st.state.last_run);
	},

	/* ------------------------------------------------------------ 自检结果 */
	renderVerify: function(vf) {
		var s = vf.summary || {};
		var items = vf.items || [];
		var groups = {};
		var order = [];

		for (var i = 0; i < items.length; i++) {
			var g = items[i].group || _('其他');

			if (!groups[g]) {
				groups[g] = [];
				order.push(g);
			}

			groups[g].push(items[i]);
		}

		var head = E('div', { 'class': 'pb-actions', 'style': 'margin-bottom:10px' }, [
			badge(_('通过 %d').format(s.pass || 0), 'ok'),
			(s.warn > 0) ? badge(_('警告 %d').format(s.warn), 'warn') : '',
			(s.fail > 0) ? badge(_('失败 %d').format(s.fail), 'err') : badge(_('失败 0'), 'ok')
		]);

		if (s.ok === true)
			head.appendChild(E('span', { 'style': 'margin-left:6px;font-size:12.5px;font-weight:600', 'class': 'pb-ok' },
				_('全部检查项健康通过')));

		var problems = items.filter(function(it) {
			return it.status == 'fail' || it.status == 'warn';
		});

		var box = E('div', {}, [ head ]);

		if (problems.length) {
			var list = E('ul', { 'style': 'margin:4px 0 0;padding-left:20px' });

			for (var j = 0; j < problems.length && j < 30; j++) {
				list.appendChild(E('li', {
					'class': problems[j].status == 'fail' ? 'pb-err' : 'pb-warn'
				}, '[%s] %s'.format(problems[j].group || '', problems[j].msg)));
			}

			box.appendChild(E('div', { 'class': 'pb-warnbox' }, [
				E('strong', {}, _('需要关注')), list
			]));
		}

		var grid = E('div', { 'class': 'pb-verify-grid' });

		for (var k = 0; k < order.length; k++) {
			var name = order[k];
			var list2 = groups[name];
			var okCount = list2.filter(function(x) { return x.status == 'pass'; }).length;
			var hasBad = okCount < list2.length;

			var det = E('details', hasBad ? { 'open': 'open' } : {}, [
				E('summary', { 'class': hasBad ? 'pb-warn' : '' },
					'%s（%d/%d）'.format(name, okCount, list2.length)),
				E('ul', {},
					list2.map(function(x) {
						return E('li', {
							'class': x.status == 'pass' ? 'pb-ok' :
							         (x.status == 'warn' ? 'pb-warn' : 'pb-err')
						}, x.msg);
					}))
			]);

			grid.appendChild(det);
		}

		box.appendChild(grid);

		return box;
	},

	handleVerify: function(ev) {
		var box = this.refs.verifyBox;

		box.textContent = '';
		box.appendChild(E('em', { 'class': 'pb-muted' }, _('正在自检…（约 1 秒）')));

		var fail = L.bind(function(err) {
			box.textContent = '';
			box.appendChild(E('div', { 'class': 'alert-message error' }, [
				E('p', {}, _('自检调用失败：%s').format(err && err.message ? err.message : err))
			]));
		}, this);

		return callVerify().then(L.bind(function(vf) {
			var node;

			try {
				node = this.renderVerify(vf || {});
			}
			catch (e) {
				fail(e);
				return;
			}

			box.textContent = '';
			box.appendChild(node);
		}, this)).catch(fail);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
