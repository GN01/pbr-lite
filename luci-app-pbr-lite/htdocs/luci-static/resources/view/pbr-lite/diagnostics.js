'use strict';
'require view';
'require rpc';
'require ui';
'require pbr-lite.common as pb';

// /luci-static/resources/view/pbr-lite/diagnostics.js
//
// 诊断页：出问题时不 SSH 也能定位。
//
// 三条原则：
//   1. 只读。这里没有任何写操作，随时点随时安全。
//   2. 不灌数据。include 只给头部若干行看结构，集合内容走单点查询。
//   3. 结论要能贴出去。「下载诊断包」生成的是纯文本，直接贴 issue 就行。

var callDiag   = rpc.declare({ object: 'pbr-lite', method: 'diag' });
var callLookup = rpc.declare({ object: 'pbr-lite', method: 'lookup_ip', params: [ 'ip' ] });
var callBundle = rpc.declare({ object: 'pbr-lite', method: 'diag_bundle' });

var VERDICT = {
	proxy:            { text: '走旁路由', color: '#2563eb' },
	direct_whitelist: { text: '直连（直连白名单）', color: '#2e7d32' },
	direct_reserved:  { text: '直连（内网/保留段）', color: '#2e7d32' },
	direct_cn:        { text: '直连（中国 IP）', color: '#2e7d32' },
	cn_unknown:       { text: '直连（中国 IP）', color: '#2e7d32' }
};

var PRESETS = [
	{ ip: '8.8.8.8',         label: 'Google DNS' },
	{ ip: '114.114.114.114', label: '国内直连' },
	{ ip: '1.1.1.1',         label: 'Cloudflare' },
	{ ip: '192.168.0.1',     label: '内网保留' }
];

return view.extend({
	load: function() {
		return callDiag();
	},

	render: function(d) {
		d = d || {};
		this.refs = {};

		var warn = null;

		if (d.ok === false)
			warn = pb.banner('err', _('读不到诊断信息：%s').format(d.error || _('未知错误')));

		var codeGrid = E('div', { 'class': 'pb-grid-2' }, [
			this.cardInclude(d),
			this.cardRules(d)
		]);

		return E('div', { 'class': 'cbi-map pbrlite', 'style': 'padding-bottom:5em' }, [
			this.heroBar(d),
			warn || '',
			this.cardLookup(),
			codeGrid,
			this.cardLog(d)
		]);
	},

	/* ---------------------------------------------------------- 顶部诊断控制栏 */
	heroBar: function(d) {
		var inc = d.include || {};

		this.refs.bundleMsg = E('span', { 'class': 'pb-muted', 'style': 'font-size:12px' });

		var btnRefresh = E('button', {
			'type': 'button',
			'class': 'btn cbi-button pb-ghost',
			'click': ui.createHandlerFn(this, 'handleRefresh')
		}, _('刷新现场'));

		var btnBundle = E('button', {
			'type': 'button',
			'class': 'btn cbi-button cbi-button-action',
			'click': ui.createHandlerFn(this, 'handleBundle')
		}, _('下载诊断包'));

		this.refs.incMetaBadge = pb.tag(
			inc.exists
				? _('include %s 行 / %s').format((inc.lines || 0).toLocaleString(), pb.fmtBytes(inc.bytes || 0))
				: _('include 缺失'),
			inc.exists ? '#5ea69b' : '#c62828'
		);

		return E('div', {
			'class': 'pb-hero',
			'style': '--pb-c:#5ea69b'
		}, [
			E('div', { 'class': 'pb-hero-main' }, [
				E('span', { 'class': 'pb-pulse' }),
				E('div', { 'class': 'pb-hero-info' }, [
					E('div', { 'class': 'pb-hero-title' }, [
						E('span', {}, _('现场诊断')),
						pb.tag(_('只读安全'), '#2e7d32'),
						this.refs.incMetaBadge
					]),
					E('div', { 'class': 'pb-hero-sub' },
						_('纯只读现场采样，不改配置、不触发 reload。'))
				])
			]),
			E('div', { 'class': 'pb-hero-ops' }, [
				this.refs.bundleMsg,
				btnRefresh,
				btnBundle
			])
		]);
	},

	handleRefresh: function() {
		var self = this;

		return callDiag().then(function(d) {
			d = d || {};
			var inc = d.include || {};

			if (self.refs.incBlock)
				self.refs.incBlock.set(inc.head || _('（include 还没生成）'));
			if (self.refs.rulesBlock)
				self.refs.rulesBlock.set(d.rules || _('（内核里没有相关规则）'));
			if (self.refs.logBlock)
				self.refs.logBlock.set(d.logread || _('（最近没有相关日志）'));

			if (self.refs.incMetaBadge) {
				self.refs.incMetaBadge.textContent = inc.exists
					? _('include %s 行 / %s').format((inc.lines || 0).toLocaleString(), pb.fmtBytes(inc.bytes || 0))
					: _('include 缺失');
				self.refs.incMetaBadge.style.setProperty('--pb-c', inc.exists ? '#5ea69b' : '#c62828');
			}
		});
	},

	/* ---------------------------------------------------------- IP 归属查询 */
	cardLookup: function() {
		var self = this;

		var input = E('input', {
			'type': 'text',
			'class': 'cbi-input-text',
			'style': 'width:16em;font-family:var(--font-mono,ui-monospace,Menlo,Consolas,monospace)',
			'placeholder': '8.8.8.8',
			'spellcheck': 'false',
			'keydown': function(ev) {
				if (ev.key === 'Enter') {
					ev.preventDefault();
					self.handleLookup();
				}
			}
		});

		var btn = E('button', {
			'type': 'button',
			'class': 'btn cbi-button cbi-button-action',
			'click': ui.createHandlerFn(this, 'handleLookup')
		}, _('查询归属'));

		var presets = E('div', { 'class': 'pb-presets' }, [
			E('span', { 'class': 'pb-muted', 'style': 'font-size:11.5px' }, _('快捷测试：'))
		].concat(PRESETS.map(function(p) {
			return E('button', {
				'type': 'button',
				'class': 'pb-preset',
				'click': function() {
					input.value = p.ip;
					self.handleLookup();
				}
			}, [
				E('span', { 'class': 'pb-preset-ip' }, p.ip),
				E('span', { 'class': 'pb-preset-lbl' }, p.label)
			]);
		})));

		this.refs.ipInput = input;
		this.refs.lookupBox = E('div', { 'style': 'margin-top:10px' },
			E('div', { 'class': 'pb-muted', 'style': 'font-size:12px' },
				_('输入 IPv4 或点快捷测试，查看分流结论与实际路由。')));

		return pb.card(_('单个地址归属查询'), [
			E('p', { 'style': 'margin:0 0 8px;font-size:12px;color:var(--pb-muted)' },
				_('顺序：白名单 → 保留段 → 中国 IP → 否则走旁路由')),
			E('div', { 'class': 'pb-actions' }, [ input, btn ]),
			presets,
			this.refs.lookupBox
		]);
	},

	handleLookup: function() {
		var box = this.refs.lookupBox;
		var ip = (this.refs.ipInput.value || '').trim();

		if (!/^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$/.test(ip)) {
			box.textContent = '';
			box.appendChild(E('div', { 'class': 'pb-err', 'style': 'font-size:12.5px' }, _('请填一个合法的 IPv4 地址')));
			return;
		}

		box.textContent = '';
		box.appendChild(E('span', { 'class': 'pb-muted', 'style': 'font-size:12px' }, _('正在查询 %s …').format(ip)));

		return callLookup(ip).then(function(r) {
			box.textContent = '';

			if (!r || r.ok === false) {
				box.appendChild(E('div', { 'class': 'pb-err', 'style': 'font-size:12.5px' },
					_('查询失败：%s').format((r && r.error) || _('未知错误'))));
				return;
			}

			var v = VERDICT[r.verdict] || { text: r.verdict || '?', color: '#607d8b' };
			var rows = [];

			rows.push([ _('查询目标'), E('code', {}, ip) ]);
			rows.push([ _('分流结论'), pb.tag(v.text, v.color) ]);
			rows.push([ _('判定依据'), r.reason || '-' ]);

			if (r.cidr)
				rows.push([ _('命中 CIDR'), E('code', {}, r.cidr) ]);

			rows.push([ _('实际路由'), r.route
				? E('code', {}, r.route)
				: E('span', { 'class': 'pb-warn' }, _('取不到（ip rule 或路由表可能未装）')) ]);

			box.appendChild(pb.kv(rows));
			return;
		}).catch(function(e) {
			box.textContent = '';
			box.appendChild(E('div', { 'class': 'pb-err', 'style': 'font-size:12.5px' },
				_('查询失败：%s').format(e && e.message ? e.message : e)));
		});
	},

	/* ---------------------------------------------------------- include 预览 */
	cardInclude: function(d) {
		var inc = d.include || {};
		var title = (inc.path || '/usr/share/nftables.d/ruleset-post/30-pbr-lite.nft') +
			(inc.exists
				? ' · ' + (inc.lines || 0).toLocaleString() + ' 行 / ' + pb.fmtBytes(inc.bytes || 0)
				: ' (缺失)');
		var cb = pb.codeBlock(inc.head || _('（include 还没生成）'), '20em', title);

		this.refs.incBlock = cb;

		return pb.card(_('生成的 include（头部预览）'), cb.node);
	},

	/* ---------------------------------------------------------- 规则原文 */
	cardRules: function(d) {
		var cb = pb.codeBlock(d.rules || _('（内核里没有相关规则）'), '20em', 'nftables · ip rule · offload');
		this.refs.rulesBlock = cb;

		return pb.card(_('内核规则原文'), cb.node);
	},

	/* ---------------------------------------------------------- 日志 */
	cardLog: function(d) {
		var cb = pb.codeBlock(d.logread || _('（最近没有相关日志）'), '20em', 'logread · 最近 60 条 pbr-lite / fw4 / nft');
		this.refs.logBlock = cb;

		return pb.card(_('系统日志'), cb.node);
	},

	/* ---------------------------------------------------------- 下载诊断包 */
	handleBundle: function() {
		var msg = this.refs.bundleMsg;

		// 不要自己管按钮的 disabled / spinning：createHandlerFn 已经接管
		msg.className = 'pb-muted';
		msg.textContent = _('正在打包…');

		return callBundle().then(function(r) {
			if (!r || r.ok !== true) {
				msg.className = 'pb-err';
				msg.textContent = _('失败：%s').format((r && r.error) || _('未知错误'));
				return;
			}

			var blob = new Blob([ r.text ], { type: 'text/plain;charset=utf-8' });
			var url = URL.createObjectURL(blob);
			var a = E('a', { 'href': url, 'download': r.name });
			document.body.appendChild(a);
			a.click();
			document.body.removeChild(a);
			setTimeout(function() { URL.revokeObjectURL(url); }, 10000);

			msg.className = 'pb-ok';
			msg.textContent = _('已下载 %s（%s）').format(r.name, pb.fmtBytes(r.bytes || 0));
		}).catch(function(e) {
			msg.className = 'pb-err';
			msg.textContent = _('失败：%s').format(e && e.message ? e.message : e);
		});
	},

	// 显式置空防止 LuCI 在底栏画出僵尸「保存 / 复位」按钮
	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
