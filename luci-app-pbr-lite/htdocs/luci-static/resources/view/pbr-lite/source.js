'use strict';
'require view';
'require form';
'require ui';
'require rpc';
'require pbr-lite.common as pb';

// /luci-static/resources/view/pbr-lite/source.js
//
// 规则源页：列表从哪来、什么时候更新、更新出问题时怎么退回去。
//
// 「立即操作」和「回滚」按钮都不是同步请求：它们只起一个后台 job，
// 页面靠轮询 job_status 显示进度（同步等会撞超时）。

var callStatus   = rpc.declare({ object: 'pbr-lite', method: 'status' });
var callUpdate   = rpc.declare({ object: 'pbr-lite', method: 'update', params: [ 'no_fetch' ] });
var callRollback = rpc.declare({ object: 'pbr-lite', method: 'rollback', params: [ 'slot' ] });

function kpiBox(accent, label, badgeNode, valNode, subNode) {
	return E('div', {
		'class': 'pb-kpi',
		'style': '--pb-c:' + accent
	}, [
		E('div', { 'class': 'pb-kpi-label' }, [
			E('span', {}, label),
			badgeNode || ''
		]),
		E('div', { 'class': 'pb-kpi-val' }, valNode),
		E('div', { 'class': 'pb-kpi-sub' }, subNode)
	]);
}

return view.extend({
	load: function() {
		return callStatus();
	},

	render: function(st) {
		var self = this;

		this.status = st || {};
		this.panel = pb.jobPanel();

		var m = new form.Map('pbr-lite', _('规则源'),
			_('正向直连集合（中国 IPv4 + 保留段 + 白名单），命中直连，未命中走旁路由。'));
		this.map = m;

		var s, o;

		s = m.section(form.NamedSection, 'source', 'source', _('列表来源'));
		s.description = _('一行一条 IPv4 CIDR，每日定时更新并做下限 / 漂移 / 抽查校验。');

		o = s.option(form.Value, 'url', _('列表地址'));
		o.default = 'https://ispip.clang.cn/all_cn.txt';
		o.rmempty = false;
		o.placeholder = 'https://ispip.clang.cn/all_cn.txt';
		o.validate = function(section_id, value) {
			return /^https?:\/\/[^\s"'`<>]+$/.test(value) ? true : '必须是 http(s):// 开头的地址';
		};

		o = s.option(form.Value, 'min_entries', _('直连集合条目下限'));
		o.default = '2000';
		o.rmempty = false;
		o.datatype = 'range(100,1000000)';
		o.description = _('少于此条数判失败并保留旧数据。');

		o = s.option(form.Value, 'max_drift', _('漂移阈值（%）'));
		o.default = '40';
		o.rmempty = false;
		o.datatype = 'range(1,100)';
		o.description = _('条目数变化超此比例中止更新（CLI 可用 --force 跳过）。');

		// 顶部 3 联 KPI 摘要宿主
		this.kpiHost = E('div', {});

		// 立即操作卡片（双行动项 + 标题右端刷新按钮）
		var btnRefresh = E('button', {
			'type': 'button',
			'class': 'btn cbi-button pb-ghost pb-card-tool',
			'click': ui.createHandlerFn(this, function() { return self.refresh(); })
		}, _('刷新状态'));

		var btnUpdate = E('button', {
			'type': 'button',
			'class': 'btn cbi-button cbi-button-apply pb-mini-btn',
			'click': ui.createHandlerFn(this, function() { return self.runJob('update'); })
		}, _('立即更新'));

		var btnRebuild = E('button', {
			'type': 'button',
			'class': 'btn cbi-button pb-mini-btn',
			'click': ui.createHandlerFn(this, function() { return self.runJob('rebuild'); })
		}, _('只重建规则'));

		var actionCard = pb.card(_('立即操作'), [
			btnRefresh,
			E('div', { 'class': 'pb-op-list' }, [
				E('div', { 'class': 'pb-op-item' }, [
					E('div', { 'class': 'pb-op-info' }, [
						E('div', { 'class': 'pb-op-title' }, _('拉取上游列表并更新')),
						E('div', { 'class': 'pb-op-desc' }, _('下载最新列表，校验通过后热切换。'))
					]),
					btnUpdate
				]),
				E('div', { 'class': 'pb-op-item' }, [
					E('div', { 'class': 'pb-op-info' }, [
						E('div', { 'class': 'pb-op-title' }, _('仅用本地缓存重建规则')),
						E('div', { 'class': 'pb-op-desc' }, _('不联网，按本地缓存重合并并 reload fw4。'))
					]),
					btnRebuild
				])
			])
		]);

		this.backupBody = E('div', {});
		var backupCard = pb.card(_('备份与回滚'), this.backupBody);

		var lowerGrid = E('div', { 'class': 'pb-grid-2' }, [ actionCard, backupCard ]);

		return m.render().then(function(node) {
			// 底部留白：主题的 cbi-page-actions 是固定条，页面到底时会把保存按钮压在下面
			var wrap = E('div', { 'class': 'pbrlite', 'style': 'padding-bottom:5em' },
				[ self.kpiHost, node, lowerGrid, self.panel.node ]);

			self.renderStatus();
			self.renderBackups();

			if (self.status.job && (self.status.job.state || self.status.job.active))
				self.panel.render(self.status.job);

			return wrap;
		});
	},

	// ---------------------------------------------------------------- 顶部 3 联 KPI
	renderStatus: function() {
		var st   = this.status || {};
		var rt   = st.runtime || {};
		var cfg  = st.config || {};
		var last = (st.state && st.state.last_run) ? st.state.last_run : null;
		var list = st.backups || [];
		var host = this.kpiHost;

		host.textContent = '';

		if (!st || st.ok === false) {
			host.appendChild(pb.banner('err',
				_('读不到状态：%s').format((st && st.error) || _('status.sh 没有返回'))));
			return;
		}

		// KPI 1：直连集合条目与一致性
		var consistent = rt.consistent == 1;
		var fileN = rt.file_entries || 0;
		var kernN = rt.kernel_entries || 0;
		var k1Sub = rt.include_exists
			? _('文件 %s / 内核 %s · %s · %s 行').format(
				fileN.toLocaleString(), kernN.toLocaleString(),
				pb.fmtBytes(rt.include_bytes), (rt.include_lines || 0).toLocaleString())
			: _('include 文件尚未生成');

		var k1 = kpiBox(
			consistent ? 'var(--pb-c-accent)' : 'var(--pb-c-warn)',
			_('直连集合条目'),
			pb.tag(consistent ? _('精确一致') : _('文件与内核不一致'), consistent ? 'ok' : 'warn'),
			fileN.toLocaleString(),
			k1Sub
		);

		// KPI 2：最近一次更新
		var lastRes = last ? last.result : '';
		var lastColor = (lastRes == 'ok' || lastRes == 'nochange') ? 'var(--pb-c-ok)'
			: lastRes ? 'var(--pb-c-err)' : 'var(--pb-c-idle)';
		var cronOn = !!(st.cron && st.cron.installed);
		var k2Sub = last
			? _('%s · 耗时 %ds').format(pb.fmtTime(last.ts), last.duration_s || 0)
			: _('还没有执行过更新任务');

		var k2 = kpiBox(
			lastColor,
			_('最近一次更新'),
			pb.tag(cronOn ? _('定时已装') : _('未装定时'), cronOn ? 'ok' : 'warn'),
			last ? pb.resultText(lastRes) : _('无记录'),
			k2Sub
		);

		// KPI 3：备份与定时计划
		var k3Sub = cronOn
			? [ E('code', {}, st.cron.line) ]
			: _('未安装定时任务，列表不会自动更新');

		var k3 = kpiBox(
			'var(--pb-c-accent)',
			_('回滚槽位与白名单'),
			pb.tag(_('白名单 %d 条').format(cfg.direct_entries || 0), 'accent'),
			_('%d 份备份').format(list.length),
			k3Sub
		);

		host.appendChild(E('div', { 'class': 'pb-kpi-grid is-3' }, [ k1, k2, k3 ]));
	},

	// ---------------------------------------------------------------- 备份卡
	renderBackups: function() {
		var self = this;
		var list = (this.status && this.status.backups) ? this.status.backups : [];
		var body = this.backupBody;

		body.textContent = '';

		if (!list.length) {
			body.appendChild(E('div', { 'class': 'pb-muted', 'style': 'font-size:12.5px;line-height:1.6' },
				_('还没有备份。每次成功重建规则时会把上一版 include 存下来，最多留 5 份。')));
			return;
		}

		body.appendChild(E('p', { 'style': 'margin:0 0 8px;font-size:12px;color:var(--pb-muted)' },
			_('仅替换 include 并 reload fw4，不动 UCI 配置（最多留 5 份）。')));

		var tbody = E('tbody', {});

		list.forEach(function(b, i) {
			var slotNode = (i == 0)
				? [ E('strong', {}, '1'), ' ', pb.tag(_('最新'), 'accent') ]
				: String(i + 1);

			tbody.appendChild(E('tr', {}, [
				E('td', {}, slotNode),
				E('td', {}, pb.fmtTime(b.mtime)),
				E('td', {}, pb.fmtBytes(b.bytes)),
				E('td', { 'class': 'pb-col-act' }, E('button', {
					'type': 'button',
					'class': 'btn cbi-button cbi-button-negative pb-mini-btn',
					'click': ui.createHandlerFn(self, function() {
						return self.runJob('rollback', i + 1);
					})
				}, _('回滚')))
			]));
		});

		var tb = E('table', { 'class': 'pb-table' }, [
			E('thead', {}, E('tr', {}, [
				E('th', {}, _('槽位')),
				E('th', {}, _('备份时间')),
				E('th', {}, _('大小')),
				E('th', { 'class': 'pb-col-act' }, _('操作'))
			])),
			tbody
		]);

		body.appendChild(tb);
	},

	// ---------------------------------------------------------------- 起任务
	runJob: function(kind, slot) {
		var self = this;

		var call = (kind == 'rebuild') ? callUpdate(1)
			: (kind == 'update') ? callUpdate(0)
			: callRollback(slot || 1);

		return call.then(function(res) {
			if (!res || res.ok !== true) {
				pb.showError(_('启动失败'), (res && res.error) || _('未知错误'));
				return;
			}

			self.panel.render(res.job || {});

			return pb.watchJob(function(job) {
				self.panel.render(job);
			}, function(job) {
				if (job.active)
					return;

				// 任务结束（成功或失败）都要重新读一次真实状态：
				// 失败时 include 可能已经被 update 自己回滚了
				return self.refresh();
			});
		});
	},

	refresh: function() {
		var self = this;

		return callStatus().then(function(st) {
			self.status = st || {};
			self.renderStatus();
			self.renderBackups();
		});
	},

	// 配置项（地址/下限/阈值）走和设置页一样的「算半径 → 提交 → 轮询」流程
	handleSave: function() {
		return this.saveSource();
	},

	handleSaveApply: function() {
		return this.saveSource();
	},

	saveSource: function() {
		var self = this;
		var m = this.map;

		return pb.callExport().then(function(e) {
			var live = pb.parseExport((e && e.ok) ? e.text : '');

			return m.parse().then(function() {
				var values = {};

				pb.FIELDS.forEach(function(f) {
					if (f.sect != 'source')
						return;

					var v = m.data.get('pbr-lite', f.sect, f.opt);

					if (Array.isArray(v))
						values[f.key] = v.filter(function(x) { return x != ''; });
					else
						values[f.key] = (v == null) ? '' : String(v);
				});

				return pb.applyFlow({
					values: values,
					live: live,
					panel: self.panel,
					onDone: function(job) {
						if (job.state == 'done' || job.state == 'warn')
							return self.refresh();
					}
				});
			});
		});
	}
});
